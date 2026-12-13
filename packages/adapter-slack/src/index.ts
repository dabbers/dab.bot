import {
    Endpoint,
    ReplyTracker,
    createTrackedReply,
    type Attachment,
    type Capabilities,
    type ChatUser,
    type InteractionEvent,
    type MessageEvent,
    type Outgoing,
    type ReplyOptions,
    type SendOptions,
    type SentMessage,
} from '@dabbot/core';
import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { decodeActionId, decodeSlackText, renderSlack } from './render';

export { decodeActionId, decodeSlackText, renderSlack, type SlackRendered } from './render';

export interface SlackEndpointConfig {
    id?: string;
    /** Bot token (xoxb-...): what the bot acts with. */
    botToken: string;
    /** App-level token (xapp-...) with connections:write, for Socket Mode. No public URL needed. */
    appToken: string;
    commandPrefix?: string;
}

const CAPABILITIES: Capabilities = {
    // Slash commands exist, but Slack only lets you declare them in the app's settings,
    // so there is nothing to sync. Ones you declare there are routed like any command.
    nativeCommands: false,
    buttons: true,
    embeds: true,
    edits: true,
    reactions: false,
    dms: true,
    threads: true,
    joinChannels: true,
};

/** The fields of Slack's message event that the adapter reads. */
interface SlackMessage {
    type?: string;
    subtype?: string;
    user?: string;
    bot_id?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    channel?: string;
    channel_type?: string;
    files?: Array<{ url_private?: string; mimetype?: string; name?: string; size?: number }>;
    /** Present on message_changed. */
    message?: SlackMessage;
    previous_message?: SlackMessage;
}

interface SlackSlashCommand {
    command: string;
    text?: string;
    user_id: string;
    user_name?: string;
    channel_id: string;
    channel_name?: string;
    response_url?: string;
}

interface SlackBlockActions {
    type: string;
    user: { id: string; username?: string; name?: string };
    channel?: { id: string; name?: string };
    container?: { message_ts?: string; channel_id?: string; is_ephemeral?: boolean; thread_ts?: string };
    actions?: Array<{ action_id: string; selected_option?: { value: string } }>;
}

interface PostTarget {
    thread?: string;
    /** Send so only this user sees it. */
    ephemeralUser?: string;
    /** Slash-command webhook used when the bot can't post to the channel directly. */
    responseUrl?: string;
}

/**
 * Slack over Socket Mode: an outbound WebSocket, so it runs anywhere the other
 * adapters do. Blocks render as Block Kit; ephemeral replies are real ephemerals.
 */
export class SlackEndpoint extends Endpoint {
    readonly platform = 'slack';
    readonly capabilities = CAPABILITIES;

    private web: WebClient | null = null;
    private socket: SocketModeClient | null = null;
    private self: ChatUser | null = null;
    private connected = false;
    private readonly tracker = new ReplyTracker();
    private readonly users = new Map<string, ChatUser>();
    private readonly channels = new Map<string, string>();

    constructor(private readonly config: SlackEndpointConfig) {
        super(config.id ?? 'slack', config.commandPrefix ?? '!');
    }

    get native(): WebClient {
        if (!this.web) throw new Error('Slack endpoint is not connected');
        return this.web;
    }

    get me(): ChatUser | null {
        return this.self;
    }

    get isConnected(): boolean {
        return this.connected;
    }

    async connect(): Promise<void> {
        const web = new WebClient(this.config.botToken);
        this.web = web;
        const auth = await web.auth.test();
        this.self = { id: auth.user_id ?? '', name: auth.user ?? 'slackbot' };

        const socket = new SocketModeClient({ appToken: this.config.appToken });
        this.socket = socket;

        // Slack redelivers anything not acknowledged within seconds, so ack first and work after.
        const handle = <T>(work: (payload: T) => void | Promise<void>) => {
            return (envelope: { ack: () => Promise<void>; event?: T; body?: T }): void => {
                void envelope.ack().catch((err) => this.emit('error', err));
                const payload = envelope.event ?? envelope.body;
                if (payload === undefined) return;
                Promise.resolve()
                    .then(() => work(payload))
                    .catch((err) => this.emit('error', err));
            };
        };
        socket.on('message', handle<SlackMessage>((event) => this.onMessage(event)));
        socket.on('slash_commands', handle<SlackSlashCommand>((body) => this.onSlashCommand(body)));
        socket.on('interactive', handle<SlackBlockActions>((body) => this.onInteractive(body)));
        socket.on('connected', () => {
            this.connected = true;
            this.emit('connected');
        });
        socket.on('disconnected', () => {
            if (!this.connected) return;
            this.connected = false;
            this.emit('disconnected');
        });
        socket.on('error', (err: unknown) => this.emit('error', err));

        await socket.start();
    }

    async disconnect(): Promise<void> {
        await this.socket?.disconnect();
        if (this.connected) {
            this.connected = false;
            this.emit('disconnected');
        }
    }

    send(channelId: string, content: Outgoing, options?: SendOptions): Promise<SentMessage> {
        return this.post(channelId, content, { thread: options?.thread });
    }

    override async sendDM(userId: string, content: Outgoing): Promise<SentMessage> {
        const opened = await this.native.conversations.open({ users: userId });
        const channelId = opened.channel?.id;
        if (!channelId) throw new Error(`Slack: could not open a DM with '${userId}'`);
        return this.post(channelId, content, {});
    }

    /** Slack joins by channel id (C...), and only public channels; private ones need an invite. */
    override async join(channel: string): Promise<void> {
        await this.native.conversations.join({ channel });
    }

    override async part(channel: string): Promise<void> {
        await this.native.conversations.leave({ channel });
    }

    /** Slack message ids are timestamps, unique per channel. */
    override messageRef(channelId: string, messageId: string): SentMessage {
        return {
            id: messageId,
            channelId,
            endpoint: this,
            edit: async (content) => {
                const rendered = renderSlack(content);
                // An empty blocks array clears blocks left over from the previous version.
                await this.native.chat.update({ channel: channelId, ts: messageId, text: rendered.text, blocks: rendered.blocks ?? [] });
            },
            delete: async () => {
                await this.native.chat.delete({ channel: channelId, ts: messageId });
            },
        };
    }

    private async post(channelId: string, content: Outgoing, target: PostTarget): Promise<SentMessage> {
        const rendered = renderSlack(content);
        const base = { channel: channelId, text: rendered.text, blocks: rendered.blocks, thread_ts: target.thread };
        try {
            if (target.ephemeralUser) {
                await this.native.chat.postEphemeral({ ...base, user: target.ephemeralUser });
                return this.inert(channelId);
            }
            const sent = await this.native.chat.postMessage(base);
            if (!sent.ts) throw new Error('Slack: message was not accepted');
            return this.messageRef(sent.channel ?? channelId, sent.ts);
        } catch (err) {
            // A slash command can be used where the bot isn't a member; its webhook still works there.
            if (!target.responseUrl) throw err;
            const res = await fetch(target.responseUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    response_type: target.ephemeralUser ? 'ephemeral' : 'in_channel',
                    text: rendered.text,
                    blocks: rendered.blocks,
                }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) throw err;
            return this.inert(channelId);
        }
    }

    /** A handle for messages Slack won't let the bot touch again (ephemerals, webhook responses). */
    private inert(channelId: string): SentMessage {
        return {
            id: `slack-untracked-${Date.now()}`,
            channelId,
            endpoint: this,
            edit: async (content) => {
                await this.post(channelId, content, {});
            },
            delete: async () => undefined,
        };
    }

    private async onMessage(event: SlackMessage): Promise<void> {
        const edited = event.subtype === 'message_changed';
        const message = edited ? event.message : event;
        if (!message || !event.channel) return;
        if (!edited && event.subtype !== undefined && event.subtype !== 'file_share' && event.subtype !== 'thread_broadcast') return;
        // Skip other bots, ourselves, and "edits" that are only Slack unfurling a link.
        if (!message.user || message.bot_id || message.user === this.self?.id || !message.ts) return;
        if (edited && message.text === event.previous_message?.text) return;

        const text = decodeSlackText(message.text ?? '');
        const isDM = event.channel_type === 'im';
        const channelId = event.channel;

        let addressedText: string | undefined;
        const mention = this.self ? text.match(/^<@([A-Z0-9]+)>[,:]?\s*/) : null;
        if (mention && mention[1] === this.self?.id) addressedText = text.slice(mention[0].length);
        if (isDM && addressedText === undefined) addressedText = text;

        let attachments: Attachment[] | undefined;
        if (!edited && message.files && message.files.length > 0) {
            // url_private needs the bot token as a Bearer header to download.
            attachments = message.files
                .filter((f) => typeof f.url_private === 'string')
                .map((f) => ({ url: f.url_private!, kind: kindFromMime(f.mimetype), name: f.name, size: f.size }));
        }

        const user = await this.resolveUser(message.user);
        const thread = message.thread_ts;
        const ev: MessageEvent = {
            type: 'message',
            id: message.ts,
            endpoint: this,
            platform: this.platform,
            text,
            addressedText,
            user,
            channel: {
                id: channelId,
                name: isDM ? user.name : await this.resolveChannelName(channelId),
                kind: isDM ? 'dm' : thread && thread !== message.ts ? 'thread' : 'channel',
            },
            isDM,
            edited: edited || undefined,
            attachments,
            replyTo: thread && thread !== message.ts ? { id: thread } : undefined,
            raw: event,
            reply: undefined as unknown as MessageEvent['reply'],
        };
        ev.reply = createTrackedReply(this.tracker, ev, (content, options) =>
            this.post(channelId, content, { thread, ephemeralUser: options?.ephemeral ? user.id : undefined }),
        );
        this.emit('message', ev);
    }

    private async onSlashCommand(body: SlackSlashCommand): Promise<void> {
        const isDM = body.channel_name === 'directmessage';
        const user = await this.resolveUser(body.user_id, body.user_name);
        this.emit('interaction', {
            type: 'interaction',
            kind: 'command',
            name: body.command.replace(/^\//, ''),
            argText: decodeSlackText(body.text ?? '').trim(),
            endpoint: this,
            platform: this.platform,
            user,
            channel: { id: body.channel_id, name: body.channel_name ?? body.channel_id, kind: isDM ? 'dm' : 'channel' },
            isDM,
            raw: body,
            reply: (content: Outgoing, options?: ReplyOptions) =>
                this.post(body.channel_id, content, {
                    ephemeralUser: options?.ephemeral ? body.user_id : undefined,
                    responseUrl: body.response_url,
                }),
        } satisfies InteractionEvent);
    }

    private async onInteractive(body: SlackBlockActions): Promise<void> {
        if (body.type !== 'block_actions') return;
        const action = body.actions?.[0];
        const decoded = action ? decodeActionId(action.action_id) : undefined;
        // Link buttons report a press too; the client already opened the URL.
        if (!action || !decoded || decoded.kind === 'link') return;

        const channelId = body.channel?.id ?? body.container?.channel_id;
        if (!channelId) return;
        const isDM = channelId.startsWith('D');
        const user = await this.resolveUser(body.user.id, body.user.username ?? body.user.name);
        const hostTs = body.container?.message_ts;
        const thread = body.container?.thread_ts;

        this.emit('interaction', {
            type: 'interaction',
            kind: decoded.kind,
            name: decoded.payload,
            argText: '',
            values: decoded.kind === 'select' && action.selected_option ? [action.selected_option.value] : undefined,
            endpoint: this,
            platform: this.platform,
            user,
            channel: { id: channelId, name: body.channel?.name ?? channelId, kind: isDM ? 'dm' : 'channel' },
            isDM,
            raw: body,
            // Ephemeral messages can't be edited through the API, so they have no host handle.
            message: hostTs && !body.container?.is_ephemeral ? this.messageRef(channelId, hostTs) : undefined,
            reply: (content: Outgoing, options?: ReplyOptions) =>
                this.post(channelId, content, { thread, ephemeralUser: options?.ephemeral ? user.id : undefined }),
        } satisfies InteractionEvent);
    }

    private async resolveUser(id: string, hint?: string): Promise<ChatUser> {
        const cached = this.users.get(id);
        if (cached) return cached;
        let user: ChatUser = { id, name: hint ?? id, account: hint };
        try {
            const info = await this.native.users.info({ user: id });
            const profile = info.user;
            if (profile) {
                user = {
                    id,
                    name: profile.profile?.display_name || profile.real_name || profile.name || id,
                    account: profile.name,
                };
                this.remember(this.users, id, user);
            }
        } catch {
            // Missing users:read scope, or a transient failure: the id still identifies them.
        }
        return user;
    }

    private async resolveChannelName(id: string): Promise<string> {
        const cached = this.channels.get(id);
        if (cached) return cached;
        try {
            const info = await this.native.conversations.info({ channel: id });
            const name = info.channel?.name;
            if (name) {
                this.remember(this.channels, id, name);
                return name;
            }
        } catch {
            // Missing channels:read scope: fall back to the id.
        }
        return id;
    }

    private remember<T>(cache: Map<string, T>, key: string, value: T): void {
        if (cache.size >= 2000) cache.clear();
        cache.set(key, value);
    }
}

function kindFromMime(mime: string | undefined): Attachment['kind'] {
    if (!mime) return 'file';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    return 'file';
}
