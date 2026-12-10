import type { Outgoing } from './blocks';
import type { ReplyOptions, SentMessage } from './types';

/**
 * Remembers which messages the bot sent in response to which incoming message,
 * so a handler re-running for an EDITED message updates its earlier replies in
 * place instead of double-posting. Bounded LRU; adapters keep one per endpoint.
 */
export class ReplyTracker {
    private readonly map = new Map<string, SentMessage[]>();

    constructor(private readonly capacity = 500) {}

    get(channelId: string, messageId: string): SentMessage[] | undefined {
        return this.map.get(`${channelId}:${messageId}`);
    }

    record(channelId: string, messageId: string, sent: SentMessage): void {
        const key = `${channelId}:${messageId}`;
        let entries = this.map.get(key);
        if (!entries) {
            if (this.map.size >= this.capacity) {
                const oldest = this.map.keys().next().value;
                if (oldest !== undefined) this.map.delete(oldest);
            }
            entries = [];
            this.map.set(key, entries);
        }
        entries.push(sent);
    }
}

/**
 * Wraps an adapter's raw send-reply function with edit-propagation semantics:
 * on a non-edited message, replies are sent and recorded; on an edited message,
 * the Nth reply call edits the Nth recorded reply (new sends when the handler
 * replies more times than before, plain send when nothing is recorded).
 */
export function createTrackedReply(
    tracker: ReplyTracker,
    event: { id: string; edited?: boolean; channel: { id: string } },
    send: (content: Outgoing, options?: ReplyOptions) => Promise<SentMessage>,
): (content: Outgoing, options?: ReplyOptions) => Promise<SentMessage> {
    let index = 0;
    return async (content, options) => {
        if (event.edited) {
            const prior = tracker.get(event.channel.id, event.id);
            const target = prior?.[index];
            if (target) {
                index++;
                try {
                    await target.edit(content);
                    return target;
                } catch {
                    // Original reply was deleted or is uneditable — fall through to send.
                }
            }
        }
        const sent = await send(content, options);
        tracker.record(event.channel.id, event.id, sent);
        index++;
        return sent;
    };
}
