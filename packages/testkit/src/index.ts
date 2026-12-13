import {
    Endpoint,
    ReplyTracker,
    createTrackedReply,
    normalizeOutgoing,
    type Attachment,
    type Capabilities,
    type ChatChannel,
    type ChatUser,
    type InteractionEvent,
    type MessageEvent,
    type NativeCommandDef,
    type Outgoing,
    type OutgoingMessage,
    type ReplyOptions,
    type ReplyToInfo,
    type SendOptions,
    type SentMessage,
} from '@dabbot/core';

export interface TestEndpointOptions {
    id?: string;
    platform?: string;
    commandPrefix?: string;
    capabilities?: Partial<Capabilities>;
}

export interface RecordedReply {
    /** The initially-sent content. */
    content: OutgoingMessage;
    options?: ReplyOptions;
    /** Contents of subsequent edits, in order. */
    edits: OutgoingMessage[];
    deleted: boolean;
    sent: SentMessage;
}

export type TestMessage = MessageEvent & { replies: RecordedReply[] };
export type TestInteraction = InteractionEvent & {
    replies: RecordedReply[];
    deferred: boolean;
    /** Contents written onto the message a pressed control sits on (in-place updates). */
    hostEdits: OutgoingMessage[];
};

const DEFAULT_CAPS: Capabilities = {
    nativeCommands: true,
    buttons: true,
    embeds: true,
    edits: true,
    reactions: false,
    dms: true,
    threads: false,
    joinChannels: true,
};

/** An in-memory endpoint for driving the bot in tests. */
export class TestEndpoint extends Endpoint {
    readonly platform: string;
    readonly capabilities: Capabilities;
    readonly me: ChatUser = { id: 'bot', name: 'TestBot' };

    sent: Array<{ channelId: string; content: OutgoingMessage }> = [];
    dms: Array<{ userId: string; content: OutgoingMessage }> = [];
    joined: string[] = [];
    parted: string[] = [];
    nativeCommands: NativeCommandDef[] | null = null;
    /** Edits/deletes made through messageRef handles (live messages). */
    refEdits: Array<{ channelId: string; messageId: string; content: OutgoingMessage }> = [];
    refDeletes: Array<{ channelId: string; messageId: string }> = [];
    /** Message ids whose messageRef edits should fail, as if the message was deleted. */
    gone = new Set<string>();

    private connected = false;
    private counter = 0;
    private readonly tracker = new ReplyTracker();

    constructor(options: TestEndpointOptions = {}) {
        super(options.id ?? 'test', options.commandPrefix ?? '!');
        this.platform = options.platform ?? 'test';
        this.capabilities = { ...DEFAULT_CAPS, ...options.capabilities };
    }

    get native(): unknown {
        return this;
    }

    get isConnected(): boolean {
        return this.connected;
    }

    async connect(): Promise<void> {
        this.connected = true;
        this.emit('connected');
    }

    async disconnect(): Promise<void> {
        this.connected = false;
        this.emit('disconnected');
    }

    async send(channelId: string, content: Outgoing, _options?: SendOptions): Promise<SentMessage> {
        const record = { channelId, content: normalizeOutgoing(content) };
        this.sent.push(record);
        return this.handle(channelId, (edited) => (record.content = edited));
    }

    override messageRef(channelId: string, messageId: string): SentMessage {
        return {
            id: messageId,
            channelId,
            endpoint: this,
            edit: async (content) => {
                if (this.gone.has(messageId)) throw new Error('Unknown message');
                this.refEdits.push({ channelId, messageId, content: normalizeOutgoing(content) });
            },
            delete: async () => {
                this.refDeletes.push({ channelId, messageId });
            },
        };
    }

    override async sendDM(userId: string, content: Outgoing): Promise<SentMessage> {
        const record = { userId, content: normalizeOutgoing(content) };
        this.dms.push(record);
        return this.handle(`dm:${userId}`, (edited) => (record.content = edited));
    }

    override async join(channel: string): Promise<void> {
        this.joined.push(channel);
    }

    override async part(channel: string): Promise<void> {
        this.parted.push(channel);
    }

    override async setNativeCommands(defs: NativeCommandDef[]): Promise<void> {
        this.nativeCommands = defs;
    }

    user(id = 'u1', name = id): ChatUser {
        return { id, name, account: id };
    }

    channel(id = 'c1', name = `#${id}`): ChatChannel {
        return { id, name, kind: 'channel' };
    }

    /** Inject an incoming message and return it with captured replies. */
    message(
        text: string,
        options: {
            user?: ChatUser;
            channel?: ChatChannel;
            dm?: boolean;
            addressedText?: string;
            edited?: boolean;
            id?: string;
            attachments?: Attachment[];
            replyTo?: ReplyToInfo;
        } = {},
    ): TestMessage {
        const user = options.user ?? this.user();
        const channel = options.dm
            ? ({ id: `dm:${user.id}`, name: user.name, kind: 'dm' } satisfies ChatChannel)
            : (options.channel ?? this.channel());
        const replies: RecordedReply[] = [];
        const event: TestMessage = {
            type: 'message',
            id: options.id ?? `m${++this.counter}`,
            endpoint: this,
            platform: this.platform,
            text,
            addressedText: options.dm ? (options.addressedText ?? text) : options.addressedText,
            user,
            channel,
            isDM: options.dm ?? false,
            edited: options.edited,
            attachments: options.attachments,
            replyTo: options.replyTo,
            replies,
            reply: undefined as unknown as MessageEvent['reply'],
        };
        event.reply = createTrackedReply(this.tracker, event, async (content, replyOptions) => {
            const record: RecordedReply = {
                content: normalizeOutgoing(content),
                options: replyOptions,
                edits: [],
                deleted: false,
                sent: undefined as unknown as SentMessage,
            };
            replies.push(record);
            record.sent = this.handle(channel.id, (edited) => record.edits.push(edited), () => (record.deleted = true));
            return record.sent;
        });
        this.emit('message', event);
        return event;
    }

    /**
     * Simulate the user editing a previously injected message. Handlers re-run;
     * tracked replies edit the ORIGINAL event's reply records in place.
     */
    editMessage(original: TestMessage, newText: string): TestMessage {
        return this.message(newText, {
            id: original.id,
            user: original.user,
            channel: original.isDM ? undefined : original.channel,
            dm: original.isDM,
            edited: true,
        });
    }

    /** Inject a native command invocation (like a Discord slash command). */
    command(
        name: string,
        argText = '',
        options: {
            user?: ChatUser;
            channel?: ChatChannel;
            dm?: boolean;
            options?: Record<string, string | number | boolean>;
        } = {},
    ): TestInteraction {
        return this.interaction('command', name, argText, options);
    }

    /** Inject a button press / callback query. */
    press(
        payload: string,
        options: { user?: ChatUser; channel?: ChatChannel; dm?: boolean; message?: SentMessage } = {},
    ): TestInteraction {
        return this.interaction('button', payload, '', options);
    }

    /** Inject a select-menu choice. */
    select(
        payload: string,
        values: string[],
        options: { user?: ChatUser; channel?: ChatChannel; dm?: boolean } = {},
    ): TestInteraction {
        return this.interaction('select', payload, '', { ...options, values });
    }

    private interaction(
        kind: 'command' | 'button' | 'select',
        name: string,
        argText: string,
        options: {
            user?: ChatUser;
            channel?: ChatChannel;
            dm?: boolean;
            options?: Record<string, string | number | boolean>;
            values?: string[];
            /** The message the control sits on; defaults to one that records into hostEdits. */
            message?: SentMessage;
        },
    ): TestInteraction {
        const user = options.user ?? this.user();
        const channel = options.dm
            ? ({ id: `dm:${user.id}`, name: user.name, kind: 'dm' } satisfies ChatChannel)
            : (options.channel ?? this.channel());
        const replies: RecordedReply[] = [];
        const event: TestInteraction = {
            type: 'interaction',
            kind,
            name,
            argText,
            options: options.options,
            values: options.values,
            endpoint: this,
            platform: this.platform,
            user,
            channel,
            isDM: options.dm ?? false,
            replies,
            deferred: false,
            hostEdits: [],
            message: kind === 'command' ? undefined : (options.message ?? this.handle(channel.id, (edited) => event.hostEdits.push(edited))),
            reply: async (content, replyOptions) => {
                const record: RecordedReply = {
                    content: normalizeOutgoing(content),
                    options: replyOptions,
                    edits: [],
                    deleted: false,
                    sent: undefined as unknown as SentMessage,
                };
                replies.push(record);
                record.sent = this.handle(channel.id, (edited) => record.edits.push(edited), () => (record.deleted = true));
                return record.sent;
            },
            defer: async () => {
                event.deferred = true;
            },
        };
        this.emit('interaction', event);
        return event;
    }

    private handle(channelId: string, onEdit: (content: OutgoingMessage) => void, onDelete?: () => void): SentMessage {
        return {
            id: `sent-${++this.counter}`,
            channelId,
            endpoint: this,
            edit: async (content) => onEdit(normalizeOutgoing(content)),
            delete: async () => onDelete?.(),
        };
    }
}

/** Wait for queued microtasks/promises to settle (event handlers are async). */
export async function settle(rounds = 5): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}
