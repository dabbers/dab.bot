import { normalizeOutgoing, type Outgoing, type OutgoingMessage } from './blocks';
import type { Endpoint } from './endpoint';
import type { Logger } from './logger';
import type { JsonStore } from './storage';
import type { SentMessage } from './types';

/** One copy of a live message. */
export interface LiveTarget {
    endpointId: string;
    channelId: string;
    messageId: string;
    /** This copy missed the latest content (endpoint offline or edit failed) and needs catching up. */
    stale?: boolean;
}

export interface LiveRecord {
    /** Every place the message is shown; all copies carry the same content. */
    targets: LiveTarget[];
    /** The current content, kept so new mirrors and reconnecting endpoints can catch up. */
    content: OutgoingMessage;
    updatedAt: number;
    /** Seconds between automatic refreshes, when a refresher can regenerate the content. */
    every?: number;
    /** Opaque to core: whatever the refresher needs to regenerate this message. */
    source?: unknown;
}

export interface LivePostOptions {
    every?: number;
    source?: unknown;
}

export type LiveRefresher = (key: string, record: LiveRecord) => Promise<void>;

const STORE_KEY = 'messages';
const MIN_EVERY_SECONDS = 15;
const MIN_REFRESH_GAP_MS = 2000;
const TICK_MS = 5000;

const sameSpot = (t: LiveTarget, endpointId: string, channelId: string): boolean =>
    t.endpointId === endpointId && t.channelId === channelId;

/**
 * Named messages that outlive the event that created them. A key maps to one
 * piece of content shown in any number of places — a Discord channel, a
 * Telegram chat and an IRC channel can all mirror the same message. Anything
 * holding the key (a timer, a webhook, another module, a button on any copy)
 * replaces the content, and every copy is updated together. Locations and
 * content persist across restarts. Where edits don't exist (IRC) an update is
 * a new message.
 */
export class LiveMessages {
    private refresher: LiveRefresher | null = null;
    private timer: NodeJS.Timeout | null = null;
    private readonly queues = new Map<string, Promise<unknown>>();
    private readonly lastRefresh = new Map<string, number>();

    constructor(
        private readonly endpoints: ReadonlyMap<string, Endpoint>,
        private readonly log: Logger,
    ) {}

    private store: JsonStore | null = null;

    /** Attach the backing store; until then there are no live messages and none can be posted. */
    open(store: JsonStore): void {
        this.store = store;
    }

    private all(): Record<string, LiveRecord> {
        return this.store?.get<Record<string, LiveRecord>>(STORE_KEY, {}) ?? {};
    }

    private save(key: string, record: LiveRecord | undefined): void {
        const all = { ...this.all() };
        if (record) all[key] = record;
        else delete all[key];
        if (!this.store) throw new Error('live messages are not available before bot.init()');
        this.store.set(STORE_KEY, all);
    }

    get(key: string): LiveRecord | undefined {
        return this.all()[key];
    }

    keys(): string[] {
        return Object.keys(this.all());
    }

    /** The live message a given platform message is a copy of, if any. */
    keyFor(endpointId: string, channelId: string, messageId: string): string | undefined {
        for (const [key, record] of Object.entries(this.all())) {
            if (record.targets.some((t) => sameSpot(t, endpointId, channelId) && t.messageId === messageId)) return key;
        }
        return undefined;
    }

    /**
     * Show `key` in this channel with this content. Creates the message if the key is new,
     * adds a copy here if the key lives elsewhere, and in every case brings all copies up to date.
     * Resolves to the copy in this channel.
     */
    post(key: string, endpointId: string, channelId: string, content: Outgoing, options: LivePostOptions = {}): Promise<SentMessage> {
        if (!key || key.length > 64) throw new Error('Live message keys must be 1-64 characters.');
        const message = normalizeOutgoing(content);
        return this.enqueue(key, async () => {
            const endpoint = this.endpoint(endpointId);
            const existing = this.get(key);
            const every = options.every !== undefined ? clampEvery(options.every) : existing?.every;
            const source = options.source ?? existing?.source;

            let targets = existing ? await this.pushToAll(existing.targets, message) : [];
            let here = targets.find((t) => sameSpot(t, endpointId, channelId));
            if (!here) {
                const sent = await endpoint.send(channelId, message);
                here = { endpointId, channelId, messageId: sent.id };
                targets = [...targets, here];
            }
            this.save(key, { targets, content: message, updatedAt: Date.now(), every, source });
            return endpoint.messageRef(channelId, here.messageId);
        });
    }

    /**
     * Add a copy of an existing live message in another channel, on any endpoint.
     * Resolves undefined for an unknown key; a channel that already has a copy is left alone.
     */
    mirror(key: string, endpointId: string, channelId: string): Promise<SentMessage | undefined> {
        return this.enqueue(key, async () => {
            const existing = this.get(key);
            if (!existing) return undefined;
            const endpoint = this.endpoint(endpointId);
            const already = existing.targets.find((t) => sameSpot(t, endpointId, channelId));
            if (already) return endpoint.messageRef(channelId, already.messageId);
            const sent = await endpoint.send(channelId, existing.content);
            this.save(key, { ...existing, targets: [...existing.targets, { endpointId, channelId, messageId: sent.id }] });
            return sent;
        });
    }

    /** Drop the copy in one channel. The last copy going away removes the live message. */
    async unmirror(key: string, endpointId: string, channelId: string, options: { deleteMessage?: boolean } = {}): Promise<boolean> {
        return this.enqueue(key, async () => {
            const existing = this.get(key);
            const target = existing?.targets.find((t) => sameSpot(t, endpointId, channelId));
            if (!existing || !target) return false;
            const rest = existing.targets.filter((t) => t !== target);
            this.save(key, rest.length > 0 ? { ...existing, targets: rest } : undefined);
            if (options.deleteMessage) await this.deleteCopy(key, target);
            return true;
        });
    }

    /** Replace the content of every copy. Resolves false for an unknown key. */
    update(key: string, content: Outgoing): Promise<boolean> {
        const message = normalizeOutgoing(content);
        return this.enqueue(key, async () => {
            const existing = this.get(key);
            if (!existing) return false;
            const targets = await this.pushToAll(existing.targets, message);
            this.save(key, { ...existing, targets, content: message, updatedAt: Date.now() });
            return true;
        });
    }

    /** Forget a live message, optionally deleting every copy too. */
    async remove(key: string, options: { deleteMessage?: boolean } = {}): Promise<boolean> {
        const existing = this.get(key);
        if (!existing) return false;
        this.save(key, undefined);
        this.lastRefresh.delete(key);
        if (options.deleteMessage) await Promise.all(existing.targets.map((t) => this.deleteCopy(key, t)));
        return true;
    }

    /** Bring copies on an endpoint that missed updates (it was offline) back in line. Called on connect. */
    async resync(endpointId: string): Promise<void> {
        for (const key of this.keys()) {
            if (!this.get(key)?.targets.some((t) => t.endpointId === endpointId && t.stale)) continue;
            await this.enqueue(key, async () => {
                const record = this.get(key);
                if (!record) return;
                const targets = await Promise.all(
                    record.targets.map((t) => (t.endpointId === endpointId && t.stale ? this.pushToOne(t, record.content) : t)),
                );
                this.save(key, { ...record, targets });
            }).catch((err) => this.log.error(`live resync of '${key}' failed:`, err));
        }
    }

    /** Installed by whoever can regenerate content from `record.source` (the command service). */
    setRefresher(refresher: LiveRefresher | null): void {
        this.refresher = refresher;
    }

    /**
     * Regenerate a message from its source. Returns false when the key is unknown,
     * has no source, nothing can refresh it, or it was refreshed moments ago.
     */
    async refresh(key: string): Promise<boolean> {
        const record = this.get(key);
        if (!record || record.source === undefined || !this.refresher) return false;
        const now = Date.now();
        if (now - (this.lastRefresh.get(key) ?? 0) < MIN_REFRESH_GAP_MS) return false;
        this.lastRefresh.set(key, now);
        await this.refresher(key, record);
        return true;
    }

    /** Start the ticker that refreshes messages posted with `every`. */
    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    private tick(): void {
        const now = Date.now();
        for (const [key, record] of Object.entries(this.all())) {
            if (!record.every || record.source === undefined) continue;
            const last = Math.max(record.updatedAt, this.lastRefresh.get(key) ?? 0);
            if (now - last < record.every * 1000) continue;
            if (!record.targets.some((t) => this.endpoints.get(t.endpointId)?.isConnected)) continue;
            this.refresh(key).catch((err) => this.log.error(`live refresh of '${key}' failed:`, err));
        }
    }

    private endpoint(id: string): Endpoint {
        const endpoint = this.endpoints.get(id);
        if (!endpoint) throw new Error(`Unknown endpoint '${id}'.`);
        return endpoint;
    }

    /** Update every copy at once; one platform being slow or down never holds back the others. */
    private pushToAll(targets: LiveTarget[], content: OutgoingMessage): Promise<LiveTarget[]> {
        return Promise.all(targets.map((t) => this.pushToOne(t, content)));
    }

    private async pushToOne(target: LiveTarget, content: OutgoingMessage): Promise<LiveTarget> {
        const { endpointId, channelId, messageId } = target;
        const endpoint = this.endpoints.get(endpointId);
        if (!endpoint || !endpoint.isConnected) return { endpointId, channelId, messageId, stale: true };
        try {
            await endpoint.messageRef(channelId, messageId).edit(content);
            return { endpointId, channelId, messageId };
        } catch (err) {
            // The copy was deleted or is no longer editable: start a fresh one in its place.
            this.log.warn(`live copy ${endpointId}/${channelId}/${messageId} could not be edited; reposting:`, err);
            try {
                const sent = await endpoint.send(channelId, content);
                return { endpointId, channelId, messageId: sent.id };
            } catch (sendErr) {
                this.log.error(`live copy ${endpointId}/${channelId} could not be reposted:`, sendErr);
                return { endpointId, channelId, messageId, stale: true };
            }
        }
    }

    private async deleteCopy(key: string, target: LiveTarget): Promise<void> {
        try {
            await this.endpoint(target.endpointId).messageRef(target.channelId, target.messageId).delete();
        } catch (err) {
            this.log.warn(`could not delete a copy of live message '${key}':`, err);
        }
    }

    /** Changes to one key apply in order, so a slow edit can't land after a newer one. */
    private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
        const next = (this.queues.get(key) ?? Promise.resolve()).then(task, task);
        const settled = next.catch(() => undefined);
        this.queues.set(key, settled);
        void settled.then(() => {
            if (this.queues.get(key) === settled) this.queues.delete(key);
        });
        return next;
    }
}

function clampEvery(seconds: number): number | undefined {
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.max(MIN_EVERY_SECONDS, Math.round(seconds));
}
