import { Player } from 'shoukaku';
import { QueueManager, QueuedTrack } from './QueueManager';
import { YesubassClient } from '../utils/YesubassClient';
import { logger } from '../utils/logger';
import { TextChannel } from 'discord.js';
import { buildNowPlayingEmbed } from '../utils/embeds';
import { Mutex } from '../utils/Mutex';

export class YesubassPlayer {
    public player: Player;
    public queue: QueueManager;
    public client: YesubassClient;
    public guildId: string;
    public textChannelId: string;
    public voiceChannelId: string;
    public leaveTimeout: NodeJS.Timeout | null = null;
    public processMutex: Mutex = new Mutex();
    public lastPosition: number = 0;
    public needsRecovery: boolean = false;
    private isRecovering: boolean = false;
    public soundboardSavedState: { track: QueuedTrack; position: number } | null = null;
    public isPlayingSoundboard: boolean = false;
    private isHandlingException: boolean = false;
    private failedNodesForTrack: Set<string> = new Set();
    private triedAltSourcesForTrack: boolean = false;

    constructor(client: YesubassClient, player: Player, guildId: string, textChannelId: string, voiceChannelId: string) {
        this.client = client;
        this.player = player;
        this.queue = new QueueManager();
        this.guildId = guildId;
        this.textChannelId = textChannelId;
        this.voiceChannelId = voiceChannelId;

        this.setupEvents();
    }

    private setupEvents() {
        this.player.on('start', () => {
            if (this.queue.current) {
                logger.info(`Started playing in ${this.guildId}`);
                if (!this.isPlayingSoundboard) {
                    this.sendNowPlaying();
                }
                this.client.emit('playerUpdate', this);
            }
        });

        this.player.on('update', (data: any) => {
            if (data?.state?.position) {
                this.lastPosition = data.state.position;
            }
        });

        this.player.on('end', async (_data: any) => {
            // Ignore replaced events or loadFailed while exception failover is running
            if (_data?.reason === 'replaced' || _data?.reason === 'REPLACED' || this.isHandlingException) {
                return;
            }

            // Handle soundboard interrupt resume
            if (this.isPlayingSoundboard) {
                this.isPlayingSoundboard = false;
                if (this.soundboardSavedState) {
                    const saved = this.soundboardSavedState;
                    this.soundboardSavedState = null;
                    this.queue.current = saved.track;
                    this.lastPosition = saved.position;
                    logger.info(`[Soundboard] Resuming previous track at ${saved.position}ms in ${this.guildId}`);
                    try {
                        await this.player.playTrack({ 
                            track: { encoded: saved.track.track.encoded },
                            position: saved.position
                        });
                    } catch (e) {
                        logger.error('[Soundboard] Failed to resume track after soundboard:', e);
                    }
                    this.client.emit('playerUpdate', this);
                    return;
                } else {
                    this.queue.current = null;
                    this.lastPosition = 0;
                    await this.playNext();
                    this.client.emit('playerUpdate', this);
                    return;
                }
            }

            if (this.queue.loopTrack && this.queue.current) {
                this.playTrack(this.queue.current);
                return;
            }

            if (this.queue.current && this.queue.loopQueue) {
                this.queue.add({ track: this.queue.current.track, requester: this.queue.current.requester });
            }

            this.queue.current = null;
            this.lastPosition = 0;
            await this.playNext();
            this.client.emit('playerUpdate', this);
        });

        this.player.on('closed', async (_data: any) => {
            logger.warn(`Player closed event in ${this.guildId}:`, _data);
            
            // Discord Voice Code 4014: Channel move, region handover, or server routing.
            // Do NOT destroy the player because Discord is maintaining/switching the connection!
            if (_data && _data.code === 4014) {
                logger.info(`Voice region / handover event 4014 in ${this.guildId}. Keeping player alive.`);
                return;
            }

            // Discord Voice Code 4017: E2EE / DAVE protocol required by Discord.
            // Try failing over to another healthy DAVE-capable Lavalink node if available.
            if (_data && _data.code === 4017) {
                logger.error(`Discord rejected voice with code 4017 (DAVE E2EE required) on node ${this.player.node.name} in ${this.guildId}.`);
                const altNode = this.client.lavalink.getHealthyNodes().find(n => n.name !== this.player.node.name);
                if (altNode && this.queue.current) {
                    logger.info(`Attempting failover to node ${altNode.name} for ${this.guildId}...`);
                    this.needsRecovery = true;
                    try {
                        await this.player.move(altNode.name);
                        this.needsRecovery = false;
                        return;
                    } catch (moveErr) {
                        logger.error(`Failover move to ${altNode.name} failed:`, moveErr);
                    }
                }
            }

            // Only preserve if it's a confirmed Lavalink issue (abnormal closure)
            const isLavalinkIssue = _data && (_data.code === 1006 || _data.reason === 'Node disconnected');
            
            if (isLavalinkIssue) {
                logger.info(`Lavalink issue detected for ${this.guildId} (Code: ${_data?.code}). Preserving player state for recovery...`);
                this.needsRecovery = true;
                return;
            }

            // Only destroy if the bot is actually no longer in any voice channel in this guild
            const me = this.client.guilds.cache.get(this.guildId)?.members.me;
            if (!me?.voice?.channelId) {
                logger.info(`Bot is confirmed disconnected from voice in ${this.guildId}. Destroying player.`);
                this.destroy();
            } else {
                logger.info(`Bot is still in voice channel ${me.voice.channelId} in ${this.guildId}. Ignoring closed event.`);
            }
        });

        this.player.on('stuck', (data: any) => {
            logger.warn(`Player stuck in ${this.guildId} (thresholdMs: ${data?.thresholdMs})`, data);
            if (this.isPlayingSoundboard) {
                this.player.stopTrack().catch(() => {});
            } else {
                this.playNext();
            }
        });

        this.player.on('exception', (_data) => {
            logger.error(`Player exception in ${this.guildId}`, _data);
            this.isHandlingException = true;
            void this.handleTrackException(_data);
        });
    }

    private cleanSearchTitle(title: string): string {
        return title
            .replace(/\[.*?\]|\(.*?\)/g, ' ')
            .replace(/\|.*$/, '')
            .replace(/\b(official|lyric|lyrics|video|audio|hd|4k|full song)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim() || title;
    }

    private extractFirstTrack(res: any): any | null {
        if (!res || !res.data || res.loadType === 'error' || res.loadType === 'empty') return null;
        if (res.loadType === 'search') return Array.isArray(res.data) ? res.data[0] || null : null;
        if (res.loadType === 'playlist') return res.data.tracks?.[0] || null;
        if (res.loadType === 'track') return res.data;
        return null;
    }

    private async handleTrackException(data: any) {
        try {
            const failedTrack = this.queue.current;
            const currentNodeName = this.player?.node?.name;
            const errMsg = String(data?.exception?.message || '');

            if (currentNodeName) {
                this.failedNodesForTrack.add(currentNodeName);
                if (/All clients failed|Sign in to confirm|requires login|403|bot/i.test(errMsg)) {
                    this.client.lavalink.markNodePlaybackFailure(currentNodeName);
                }
            }

            if (failedTrack) {
                const healthyNodes = this.client.lavalink.getHealthyNodes();
                const nextNode = healthyNodes.find(n => !this.failedNodesForTrack.has(n.name));

                // 1. Try failing over to another healthy node
                if (nextNode && typeof (this.player as any).move === 'function') {
                    logger.info(`[Failover] Moving ${this.guildId} from ${currentNodeName} to ${nextNode.name} for "${failedTrack.track?.info?.title}"`);
                    try {
                        (this.player as any).track = null;
                        const moved = await this.player.move(nextNode.name);
                        if (moved) {
                            const query = failedTrack.track?.info?.uri || `ytsearch:${failedTrack.track?.info?.title}`;
                            const resolved = await nextNode.rest.resolve(query).catch(() => null);
                            const freshTrack = this.extractFirstTrack(resolved) || failedTrack.track;
                            if (freshTrack?.encoded) {
                                this.queue.current = { track: freshTrack, requester: failedTrack.requester };
                                this.lastPosition = 0;
                                await this.player.playTrack({ track: { encoded: freshTrack.encoded } });
                                this.client.emit('playerUpdate', this);
                                return;
                            }
                        }
                    } catch (moveErr) {
                        logger.warn(`[Failover] Node failover to ${nextNode.name} failed:`, moveErr);
                    }
                }

                // 2. Try non-YouTube fallback sources (JioSaavn / SoundCloud) if YouTube failed across nodes
                if (!this.triedAltSourcesForTrack && failedTrack.track?.info?.title) {
                    this.triedAltSourcesForTrack = true;
                    const cleanTitle = this.cleanSearchTitle(failedTrack.track.info.title);
                    const altQueries = this.isPlayingSoundboard
                        ? [`scsearch:${cleanTitle}`]
                        : [`jssearch:${cleanTitle}`, `scsearch:${cleanTitle}`];
                    for (const node of healthyNodes) {
                        for (const altQuery of altQueries) {
                            try {
                                const resolved = await node.rest.resolve(altQuery);
                                const altTrack = this.extractFirstTrack(resolved);
                                if (altTrack?.encoded) {
                                    if (node.name !== this.player?.node?.name && typeof (this.player as any).move === 'function') {
                                        (this.player as any).track = null;
                                        await this.player.move(node.name).catch(() => false);
                                    }
                                    logger.info(`[Fallback] Playing "${altTrack.info?.title}" via ${altQuery.split(':')[0]} on ${this.player?.node?.name}`);
                                    this.queue.current = { track: altTrack, requester: failedTrack.requester };
                                    this.lastPosition = 0;
                                    await this.player.playTrack({ track: { encoded: altTrack.encoded } });
                                    this.client.emit('playerUpdate', this);
                                    return;
                                }
                            } catch {
                                // try next alternative source/node
                            }
                        }
                    }
                }
            }

            this.sendMessage('⚠️ **Error:** An exception occurred while playing the track.');
            if (this.isPlayingSoundboard) {
                this.isPlayingSoundboard = false;
                await this.player.stopTrack().catch(() => {});
            } else {
                await this.playNext();
            }
            this.client.emit('playerUpdate', this);
        } finally {
            this.isHandlingException = false;
        }
    }

    public async playTrack(queuedTrack: QueuedTrack) {
        this.isPlayingSoundboard = false;
        this.soundboardSavedState = null;
        this.failedNodesForTrack.clear();
        this.triedAltSourcesForTrack = false;
        this.queue.current = queuedTrack;
        this.lastPosition = 0;
        await this.player.playTrack({ track: { encoded: queuedTrack.track.encoded } });
        this.client.emit('playerUpdate', this);
    }

    public async playSoundboard(queuedTrack: QueuedTrack) {
        // If currently playing a music track and not already playing soundboard, save state to resume seamlessly
        if (this.queue.current && !this.isPlayingSoundboard) {
            this.soundboardSavedState = {
                track: this.queue.current,
                position: this.lastPosition || this.player.position || 0
            };
        }
        this.isPlayingSoundboard = true;
        this.failedNodesForTrack.clear();
        this.triedAltSourcesForTrack = false;
        this.queue.current = queuedTrack;
        this.lastPosition = 0;
        await this.player.playTrack({ track: { encoded: queuedTrack.track.encoded } });
        this.client.emit('playerUpdate', this);
    }

    public async playNext() {
        const unlock = await this.processMutex.lock();
        try {
            const next = this.queue.tracks.shift();
            if (next) {
                await this.playTrack(next);
            } else {
                this.queue.current = null;
                this.lastPosition = 0;
                await this.player.stopTrack();
                this.sendMessage('Queue ended. Add more songs to keep the party going!');
                this.client.emit('playerUpdate', this);
            }
        } catch (err) {
            logger.error(`Error in playNext for ${this.guildId}`, err);
            this.sendMessage('⚠️ An error occurred while trying to play the next track. Skipping...');
            // Try to recover by playing the next track
            if (this.queue.tracks.length > 0) {
                const recoveryNext = this.queue.tracks.shift();
                if (recoveryNext) await this.playTrack(recoveryNext);
            } else {
                this.queue.current = null;
                this.lastPosition = 0;
                await this.player.stopTrack();
            }
            this.client.emit('playerUpdate', this);
        } finally {
            unlock();
        }
    }

    public async destroy() {
        this.soundboardSavedState = null;
        this.isPlayingSoundboard = false;
        this.queue.clear();
        this.lastPosition = 0;
        await this.client.lavalink.shoukaku.leaveVoiceChannel(this.guildId);
        this.client.players.delete(this.guildId);
        this.client.emit('playerUpdate', this);
    }

    public async recover() {
        if (!this.queue.current) return;
        if (this.isRecovering) {
            logger.warn(`Recover already in progress for ${this.guildId}, skipping duplicate call.`);
            return;
        }
        
        this.isRecovering = true;
        this.needsRecovery = false;
        logger.info(`[RECOVERY START] Attempting to recover player for ${this.guildId}...`);
        try {
            if (this.client.lavalink.shoukaku.connections?.has(this.guildId)) {
                await this.client.lavalink.shoukaku.leaveVoiceChannel(this.guildId).catch(() => {});
            }
            const guild = this.client.guilds.cache.get(this.guildId);
            const shoukakuPlayer = await this.client.lavalink.shoukaku.joinVoiceChannel({
                guildId: this.guildId,
                channelId: this.voiceChannelId,
                shardId: guild?.shardId ?? 0,
                deaf: true
            });
            this.player = shoukakuPlayer;
            this.setupEvents(); // Re-bind events to the new player instance
            
            logger.info(`[RECOVERY SUCCESS] Resuming track for ${this.guildId} at position ${this.lastPosition}ms`);
            await this.player.playTrack({ 
                track: { encoded: this.queue.current.track.encoded }, 
                position: this.lastPosition 
            });
        } catch (err) {
            logger.error(`[RECOVERY FAILURE] Failed to recover player for ${this.guildId}`, err);
        } finally {
            this.isRecovering = false;
        }
    }

    private async sendMessage(content: string) {
        if (!this.textChannelId) return;
        try {
            const channel = await this.client.channels.fetch(this.textChannelId) as TextChannel;
            if (channel) await channel.send(content);
        } catch (err) {
            logger.error(`Could not send message to ${this.textChannelId}`, err);
        }
    }

    private async sendNowPlaying() {
        if (!this.textChannelId) return;
        try {
            const channel = await this.client.channels.fetch(this.textChannelId) as TextChannel;
            if (channel && this.queue.current) {
                const { embeds, components } = buildNowPlayingEmbed(this, this.queue.current);
                await channel.send({ embeds, components });
            }
        } catch (err) {
            logger.error(`Could not send now playing message to ${this.textChannelId}`, err);
        }
    }
}
