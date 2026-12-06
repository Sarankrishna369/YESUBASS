import { Connectors, NodeOption, Shoukaku, Node } from 'shoukaku';
import { YesubassClient } from '../utils/YesubassClient';
import { config } from '../config/config';
import { logger } from '../utils/logger';

export class LavalinkManager {
    public shoukaku: Shoukaku;
    private nodeReferences: Map<string, Node> = new Map();
    private nodeCooldowns: Map<string, number> = new Map();

    constructor(client: YesubassClient) {
        const nodes: NodeOption[] = config.lavalink.map((node) => ({
            name: node.name,
            url: node.url,
            auth: node.auth,
            secure: node.secure,
        }));

        this.shoukaku = new Shoukaku(new Connectors.DiscordJS(client), nodes, {
            moveOnDisconnect: true,
            resume: true,
            resumeTimeout: 30,
            resumeByLibrary: true,
            reconnectTries: 15,
            reconnectInterval: 5,
            restTimeout: 15000,
            voiceConnectionTimeout: 20,
            nodeResolver: (nodesMap) => {
                let nodesArray = Array.from(nodesMap.values());
                if (nodesArray.length === 0 && this.nodeReferences.size > 0) {
                    nodesArray = Array.from(this.nodeReferences.values());
                }
                if (nodesArray.length === 0) {
                    logger.warn('nodeResolver: Returning undefined because no nodes are configured in Shoukaku.');
                    return undefined;
                }
                
                // state 1 = CONNECTED
                const availableNodes = nodesArray.filter(node => node.state === 1);
                
                if (availableNodes.length === 0) {
                    const states = nodesArray.map(n => `${n.name} (state: ${n.state})`).join(', ');
                    logger.warn(`nodeResolver: Returning undefined. All nodes are unavailable. Current node states: ${states}`);
                    return undefined;
                }
                
                const sorted = availableNodes.sort((a, b) => this.getNodeScore(a) - this.getNodeScore(b));
                logger.info(`nodeResolver: Selected ${sorted[0].name} (score: ${this.getNodeScore(sorted[0])}, healthy: ${availableNodes.length})`);
                return sorted[0];
            }
        });

        // ROBUST FIX: Shoukaku 4.3.0 deletes the node from shoukaku.nodes on the first disconnect
        // via `node.once("disconnect")`. To prevent race conditions, we proxy the `set` method
        // of `shoukaku.nodes` to instantly capture the actual Node instances as they are created.
        const originalSet = this.shoukaku.nodes.set.bind(this.shoukaku.nodes);
        this.shoukaku.nodes.set = (key: string, node: Node) => {
            if (!this.nodeReferences.has(key)) {
                this.nodeReferences.set(key, node);
                console.log(`[SHOUKAKU NODE REF] Stored node ${key}`);
                console.log(`[SHOUKAKU NODE REF] Current references: ${this.nodeReferences.size}`);
                
                // Attach recovery listener
                node.on('ready', () => {
                    console.log(`[SHOUKAKU RECOVERY] Node ${key} ready`);
                    if (!this.shoukaku.nodes.has(key)) {
                        console.log(`[SHOUKAKU RECOVERY] Node ${key} missing from shoukaku.nodes — restoring`);
                        originalSet(key, node);
                        console.log(`[SHOUKAKU RECOVERY] Node ${key} restored successfully`);
                    } else {
                        console.log(`[SHOUKAKU RECOVERY] Node ${key} already exists in shoukaku.nodes`);
                    }
                });
            }
            return originalSet(key, node);
        };

        for (const [k, n] of this.shoukaku.nodes) {
            if (!this.nodeReferences.has(k)) {
                this.nodeReferences.set(k, n);
            }
        }

        this.shoukaku.on('ready', (name) => {
            logger.success(`Lavalink node ${name} emitted ready event (CONNECTED)!`);
            
            // Recover players that were preserved during a connection drop
            for (const player of client.players.values()) {
                if (player.needsRecovery && player.queue.current) {
                    player.recover();
                }
            }
        });

        this.shoukaku.on('error', (name, error) => {
            console.log(`[LAVALINK ERROR] ${name}: ${error.message || error}`);
            logger.error(`Lavalink node ${name} encountered an error:`, error);
        });

        this.shoukaku.on('close', (name, code, reason) => {
            console.log(`[LAVALINK CLOSE] ${name} code=${code} reason=${reason || 'No reason'}`);
            logger.warn(`Lavalink node ${name} closed websocket with code ${code}. Reason: ${reason || 'No reason'}`);
        });

        this.shoukaku.on('disconnect', (name, count) => {
            console.log(`[LAVALINK DISCONNECT] ${name}`);
            logger.warn(`Lavalink node ${name} triggered disconnect event. Reconnected players moved: ${count}`);
        });

        this.shoukaku.on('debug', (name, info) => {
            console.log(`[LAVALINK DEBUG] ${name}: ${info}`);
            // console.log(`[SHOUKAKU DEBUG] ${name}: ${info}`);
        });

        // Connection Watchdog
        setInterval(() => {
            if (this.nodeReferences.size === 0) return;
            
            let allDisconnected = true;
            for (const node of this.nodeReferences.values()) {
                // state 1 = CONNECTED, state 0 = CONNECTING
                if (node.state === 1 || node.state === 0) {
                    allDisconnected = false;
                    break;
                }
            }

            if (allDisconnected) {
                logger.warn('Watchdog: All Lavalink nodes are completely disconnected. Attempting to trigger manual reconnect...');
                for (const node of this.nodeReferences.values()) {
                    // state 3 = DISCONNECTED, state 2 = DISCONNECTING
                    if (node.state === 3 || node.state === 2) {
                        try {
                            node.connect();
                            logger.info(`Watchdog: Triggered connect() on dead node ${node.name}`);
                        } catch (err) {
                            logger.error(`Watchdog: Failed to trigger connect() on node ${node.name}`, err);
                        }
                    }
                }
            }
        }, 30000);
    }

    /**
     * Temporarily deprioritizes a node after a playback/YouTube block exception.
     */
    public markNodePlaybackFailure(nodeName: string, durationMs: number = 300000) {
        this.nodeCooldowns.set(nodeName, Date.now() + durationMs);
        logger.warn(`Marked node ${nodeName} on cooldown for ${Math.round(durationMs / 1000)}s due to playback failure.`);
    }

    private getNodeScore(node: Node): number {
        const cooldownUntil = this.nodeCooldowns.get(node.name) || 0;
        const cooldownPenalty = cooldownUntil > Date.now() ? 1000000 : 0;
        const playing = node.stats?.playingPlayers ?? 0;
        const cpuLoad = Math.round((node.stats?.cpu?.lavalinkLoad ?? 0) * 100);
        return cooldownPenalty + playing * 10 + cpuLoad;
    }

    /**
     * Returns all connected Lavalink nodes sorted by lowest load & cooldown score.
     */
    public getHealthyNodes(): Node[] {
        const nodesMap = this.shoukaku.nodes.size > 0 ? this.shoukaku.nodes : this.nodeReferences;
        return Array.from(nodesMap.values())
            .filter(node => node.state === 1)
            .sort((a, b) => this.getNodeScore(a) - this.getNodeScore(b));
    }
}
