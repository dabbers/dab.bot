import {
    CapabilityError,
    Endpoint,
    normalizeOutgoing,
    renderBlocksToText,
    type Capabilities,
    type ChatChannel,
    type ChatUser,
    type Outgoing,
    type SendOptions,
    type SentMessage,
} from '@dabbot/core';
import * as IRC from 'irc-framework';

export interface IrcEndpointConfig {
    id?: string;
    host: string;
    port?: number;
    tls?: boolean;
    nick: string;
    username?: string;
    gecos?: string;
    /** Server password (PASS). */
    password?: string;
    /** SASL credentials. */
    sasl?: { account: string; password: string };
    channels?: Array<{ name: string; key?: string }>;
    commandPrefix?: string;
}

const CAPABILITIES: Capabilities = {
    nativeCommands: false,
    buttons: false,
    embeds: false,
    edits: false,
    reactions: false,
    dms: true,
    threads: false,
    joinChannels: true,
};

/** IRC line limit is 512 bytes including protocol overhead; stay comfortably under. */
const MAX_LINE = 420;

function isChannelName(target: string): boolean {
    return target.startsWith('#') || target.startsWith('&');
}

export class IrcEndpoint extends Endpoint {
    readonly platform = 'irc';
    readonly capabilities = CAPABILITIES;

    private client: IRC.Client | null = null;
    private readonly config: IrcEndpointConfig;
    private connected = false;
    private sequence = 0;

    constructor(config: IrcEndpointConfig) {
        super(config.id ?? 'irc', config.commandPrefix ?? '!');
        this.config = config;
    }

    get native(): IRC.Client {
        if (!this.client) throw new Error('IRC client not connected yet');
        return this.client;
    }

    get me(): ChatUser | null {
        const user = this.client?.user;
        return user ? { id: user.nick.toLowerCase(), name: user.nick } : null;
    }

    get isConnected(): boolean {
        return this.connected;
    }

    async connect(): Promise<void> {
        const client = new IRC.Client();
        this.client = client;

        client.on('registered', () => {
            this.connected = true;
            for (const channel of this.config.channels ?? []) {
                client.join(channel.name, channel.key);
            }
            this.emit('connected');
        });

        client.on('close', () => {
            if (this.connected) {
                this.connected = false;
                this.emit('disconnected');
            }
        });

        client.on('message', (event) => {
            if (event.type === 'notice') return;
            if (this.me && event.nick.toLowerCase() === this.me.id) return;

            const isDM = !isChannelName(event.target);
            const channel: ChatChannel = isDM
                ? { id: `dm:${event.nick.toLowerCase()}`, name: event.nick, kind: 'dm' }
                : { id: event.target.toLowerCase(), name: event.target, kind: 'channel' };

            // "botnick: cmd" / "@botnick cmd" addressing, or any DM.
            let addressedText: string | undefined;
            const meNick = this.me?.name;
            if (meNick) {
                const match = event.message.match(new RegExp(`^@?${escapeRegExp(meNick)}[:,]?\\s+(.*)$`, 'i'));
                if (match) addressedText = match[1];
            }
            if (isDM && addressedText === undefined) addressedText = event.message;

            const replyTarget = isDM ? event.nick : event.target;
            this.emit('message', {
                type: 'message',
                id: `${Date.now()}-${event.nick}`,
                endpoint: this,
                platform: this.platform,
                text: event.message,
                addressedText,
                user: this.toUser(event.nick, event.account),
                channel,
                isDM,
                raw: event,
                reply: async (content) => this.sayLines(replyTarget, content),
            });
        });

        client.on('join', (event) => {
            this.emit('join', {
                type: 'join',
                endpoint: this,
                platform: this.platform,
                user: this.toUser(event.nick),
                channel: { id: event.channel.toLowerCase(), name: event.channel, kind: 'channel' },
                raw: event,
            });
        });

        client.on('part', (event) => {
            this.emit('leave', {
                type: 'leave',
                endpoint: this,
                platform: this.platform,
                user: this.toUser(event.nick),
                channel: { id: event.channel.toLowerCase(), name: event.channel, kind: 'channel' },
                reason: event.message,
                raw: event,
            });
        });

        client.on('kick', (event) => {
            this.emit('leave', {
                type: 'leave',
                endpoint: this,
                platform: this.platform,
                user: this.toUser(event.kicked ?? event.nick),
                channel: { id: event.channel.toLowerCase(), name: event.channel, kind: 'channel' },
                reason: 'kicked',
                raw: event,
            });
        });

        client.on('quit', (event) => {
            // IRC reports quits globally, not per channel.
            this.emit('leave', {
                type: 'leave',
                endpoint: this,
                platform: this.platform,
                user: this.toUser(event.nick),
                reason: event.message,
                raw: event,
            });
        });

        client.connect({
            host: this.config.host,
            port: this.config.port ?? (this.config.tls ? 6697 : 6667),
            tls: this.config.tls,
            nick: this.config.nick,
            username: this.config.username ?? this.config.nick,
            gecos: this.config.gecos ?? this.config.nick,
            password: this.config.password,
            account: this.config.sasl,
            auto_reconnect: true,
            auto_reconnect_max_retries: 30,
        });
    }

    async disconnect(): Promise<void> {
        this.connected = false;
        this.client?.quit('Shutting down');
    }

    async send(channelId: string, content: Outgoing, _options?: SendOptions): Promise<SentMessage> {
        const target = channelId.startsWith('dm:') ? channelId.slice(3) : channelId;
        return this.sayLines(target, content);
    }

    override async sendDM(userId: string, content: Outgoing): Promise<SentMessage> {
        return this.sayLines(userId, content);
    }

    override async join(channel: string, key?: string): Promise<void> {
        this.native.join(channel, key);
    }

    override async part(channel: string): Promise<void> {
        this.native.part(channel);
    }

    /** Raw protocol escape hatch (e.g. for onconnect "raw" actions). */
    raw(line: string): void {
        this.native.raw(line);
    }

    private toUser(nick: string, account?: string): ChatUser {
        return { id: nick.toLowerCase(), name: nick, account };
    }

    /** Degrade blocks to plain lines, then chunk to protocol-safe lengths. */
    private sayLines(target: string, content: Outgoing): SentMessage {
        const lines = renderBlocksToText(normalizeOutgoing(content));
        for (const line of lines) {
            for (const chunk of chunkLine(line, MAX_LINE)) {
                this.native.say(target, chunk);
            }
        }
        // IRC has no message ids and no edits; the handle degrades gracefully.
        return {
            id: `irc-${++this.sequence}`,
            channelId: target,
            endpoint: this,
            edit: async (newContent) => {
                this.sayLines(target, newContent);
            },
            delete: async () => {
                throw new CapabilityError(this.platform, 'deleting messages');
            },
        };
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function chunkLine(line: string, max: number): string[] {
    if (line.length <= max) return [line];
    const chunks: string[] = [];
    let rest = line;
    while (rest.length > max) {
        let cut = rest.lastIndexOf(' ', max);
        if (cut < max / 2) cut = max;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut).trimStart();
    }
    if (rest.length > 0) chunks.push(rest);
    return chunks;
}
