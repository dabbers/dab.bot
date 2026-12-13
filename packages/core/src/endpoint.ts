import type { Outgoing } from './blocks';
import { TypedEmitter } from './typed-emitter';
import type { Capabilities, ChatUser, EndpointEventMap, NativeCommandDef, SendOptions, SentMessage } from './types';

export class CapabilityError extends Error {
    constructor(platform: string, what: string) {
        super(`The '${platform}' platform does not support ${what}`);
        this.name = 'CapabilityError';
    }
}

/**
 * The adapter contract. Adapters normalize platform events into the shared
 * envelope, render outgoing blocks natively, and expose the underlying client
 * via `native` as the escape hatch.
 */
export abstract class Endpoint extends TypedEmitter<EndpointEventMap> {
    abstract readonly platform: string;
    readonly id: string;
    readonly commandPrefix: string;

    constructor(id: string, commandPrefix = '!') {
        super();
        this.id = id;
        this.commandPrefix = commandPrefix;
    }

    abstract readonly capabilities: Capabilities;
    abstract readonly me: ChatUser | null;
    /** The raw platform client (Discord.Client, grammY Bot, irc-framework Client). */
    abstract readonly native: unknown;
    abstract readonly isConnected: boolean;

    abstract connect(): Promise<void>;
    abstract disconnect(): Promise<void>;

    /** Send to a channel by stable id; the returned handle supports edit/delete. */
    abstract send(channelId: string, content: Outgoing, options?: SendOptions): Promise<SentMessage>;

    /**
     * A handle to an existing message from its stored ids, for updating it long after it
     * was sent (live messages). Platforms without edits degrade: `edit` sends a new message.
     */
    messageRef(channelId: string, messageId: string): SentMessage {
        return {
            id: messageId,
            channelId,
            endpoint: this,
            edit: async (content) => {
                await this.send(channelId, content);
            },
            delete: async () => undefined,
        };
    }

    sendDM(_userId: string, _content: Outgoing, _options?: SendOptions): Promise<SentMessage> {
        return Promise.reject(new CapabilityError(this.platform, 'direct messages'));
    }

    join(_channel: string, _key?: string): Promise<void> {
        return Promise.reject(new CapabilityError(this.platform, 'joining channels'));
    }

    part(_channel: string): Promise<void> {
        return Promise.reject(new CapabilityError(this.platform, 'leaving channels'));
    }

    /** Replace the platform-native command registrations (Discord slash, Telegram menu). */
    setNativeCommands(_defs: NativeCommandDef[]): Promise<void> {
        return Promise.reject(new CapabilityError(this.platform, 'native commands'));
    }
}
