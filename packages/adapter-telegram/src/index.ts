import {
    Endpoint,
    ReplyTracker,
    createTrackedReply,
    normalizeOutgoing,
    type Attachment,
    type Capabilities,
    type ChatChannel,
    type ChatUser,
    type MessageEvent,
    type NativeCommandDef,
    type Outgoing,
    type OutgoingMessage,
    type ReplyToInfo,
    type SendOptions,
    type SentMessage,
} from '@dabbot/core';
import { Bot as GrammyBot, Context, InlineKeyboard } from 'grammy';

/** callback_data prefix used to express select menus as button grids. */
const SELECT_PREFIX = 'sel|';

export interface TelegramEndpointConfig {
    id?: string;
    token: string;
    commandPrefix?: string;
}

interface RenderedTelegram {
    html: string;
    keyboard?: InlineKeyboard;
    photos: Array<{ url: string; alt?: string }>;
}

const CAPABILITIES: Capabilities = {
    nativeCommands: true,
    buttons: true,
    embeds: false,
    edits: true,
    reactions: false,
    dms: true,
    threads: false,
    joinChannels: false,
};

const NATIVE_NAME = /^[a-z0-9_]{1,32}$/;

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class TelegramEndpoint extends Endpoint {
    readonly platform = 'telegram';
    readonly capabilities = CAPABILITIES;

    private bot: GrammyBot | null = null;
    private readonly config: TelegramEndpointConfig;
    private connected = false;
    private readonly tracker = new ReplyTracker();

    constructor(config: TelegramEndpointConfig) {
        super(config.id ?? 'telegram', config.commandPrefix ?? '/');
        this.config = config;
    }

    get native(): GrammyBot {
        if (!this.bot) throw new Error('Telegram bot not connected yet');
        return this.bot;
    }

    get me(): ChatUser | null {
        const info = this.bot?.botInfo;
        return info ? { id: String(info.id), name: info.first_name, account: info.username } : null;
    }

    get isConnected(): boolean {
        return this.connected;
    }

    async connect(): Promise<void> {
        const bot = new GrammyBot(this.config.token);
        this.bot = bot;

        bot.on('message:text', (ctx) => {
            void this.emitMessage(ctx, ctx.message.text, ctx.message.message_id, false);
        });

        // Media with captions still carries intent (and attachments for modules).
        bot.on(['message:photo', 'message:document'], (ctx) => {
            void this.emitMessage(ctx, ctx.message.caption ?? '', ctx.message.message_id, false);
        });

        bot.on('edited_message:text', (ctx) => {
            const edited = ctx.editedMessage;
            if (!edited?.text) return;
            void this.emitMessage(ctx, edited.text, edited.message_id, true);
        });

        bot.on('callback_query:data', (ctx) => {
            // Clear the client-side spinner immediately; module replies are separate messages.
            void ctx.answerCallbackQuery().catch(() => undefined);
            const from = ctx.callbackQuery.from;
            const host = ctx.callbackQuery.message;
            const chat = host?.chat;
            const isDM = chat?.type === 'private';

            // Select menus degrade to button grids: data = "sel|payload|value".
            let kind: 'button' | 'select' = 'button';
            let name = ctx.callbackQuery.data;
            let values: string[] | undefined;
            if (name.startsWith(SELECT_PREFIX)) {
                const [, payload, value] = name.split('|');
                kind = 'select';
                name = payload;
                values = [value];
            }

            this.emit('interaction', {
                type: 'interaction',
                kind,
                name,
                values,
                argText: '',
                endpoint: this,
                platform: this.platform,
                user: { id: String(from.id), name: from.first_name, account: from.username },
                channel: chat
                    ? this.toChannel(chat)
                    : { id: String(from.id), name: from.first_name, kind: 'dm' },
                isDM: isDM ?? false,
                raw: ctx,
                message: host && chat ? this.wrapSent(String(chat.id), host.message_id, 'text' in host && host.text !== undefined ? 'text' : 'caption') : undefined,
                reply: (content) => this.deliver(String(chat?.id ?? from.id), this.render(content)),
            });
        });

        bot.catch((err) => this.emit('error', err));

        await bot.init();
        this.connected = true;
        this.emit('connected');

        // Long polling runs for the lifetime of the connection; surface exits.
        void bot
            .start({ drop_pending_updates: false })
            .catch((err) => this.emit('error', err))
            .finally(() => {
                if (this.connected) {
                    this.connected = false;
                    this.emit('disconnected');
                }
            });
    }

    async disconnect(): Promise<void> {
        this.connected = false;
        await this.bot?.stop();
    }

    async send(channelId: string, content: Outgoing, _options?: SendOptions): Promise<SentMessage> {
        return this.deliver(channelId, this.render(content));
    }

    override messageRef(channelId: string, messageId: string): SentMessage {
        return this.wrapSent(channelId, Number(messageId), 'text');
    }

    override async sendDM(userId: string, content: Outgoing): Promise<SentMessage> {
        // Telegram DMs share the chat id space with the user id.
        return this.deliver(userId, this.render(content));
    }

    override async setNativeCommands(defs: NativeCommandDef[]): Promise<void> {
        const valid = defs.filter((def) => NATIVE_NAME.test(def.name));
        await this.native.api.setMyCommands(
            valid.map((def) => ({
                command: def.name,
                description: def.description.slice(0, 256) || def.name,
            })),
        );
    }

    private toChannel(chat: { id: number; type: string; title?: string; username?: string; first_name?: string }): ChatChannel {
        const isDM = chat.type === 'private';
        return {
            id: String(chat.id),
            name: chat.title ?? chat.username ?? chat.first_name ?? String(chat.id),
            kind: isDM ? 'dm' : 'channel',
        };
    }

    private async emitMessage(ctx: Context, rawText: string, messageId: number, edited: boolean): Promise<void> {
        const from = ctx.from;
        const chat = ctx.chat;
        if (!from || !chat || from.is_bot) return;

        const me = this.bot?.botInfo;
        const myName = me?.username;
        // Normalize "/cmd@OurBot args" -> "/cmd args"; ignore commands aimed at other bots.
        let text = rawText;
        const directed = text.match(/^(\/[A-Za-z0-9_]+)@(\w+)(\s|$)/);
        if (directed && myName) {
            if (directed[2].toLowerCase() !== myName.toLowerCase()) return;
            text = directed[1] + text.slice(directed[0].length - directed[3].length);
        }

        let addressedText: string | undefined;
        if (myName) {
            const mention = text.match(new RegExp(`^@${myName}[,:]?\\s+`, 'i'));
            if (mention) addressedText = text.slice(mention[0].length);
        }
        const isDM = chat.type === 'private';
        if (isDM && addressedText === undefined) addressedText = text;

        const message = ctx.message ?? ctx.editedMessage;
        let replyTo: ReplyToInfo | undefined;
        const referenced = message?.reply_to_message;
        if (referenced) {
            replyTo = {
                id: String(referenced.message_id),
                userId: referenced.from ? String(referenced.from.id) : undefined,
                userName: referenced.from?.first_name,
                text: referenced.text ?? referenced.caption,
            };
        }

        const attachments = edited ? undefined : await this.collectAttachments(ctx);

        const event: MessageEvent = {
            type: 'message',
            id: String(messageId),
            endpoint: this,
            platform: this.platform,
            text,
            addressedText,
            user: { id: String(from.id), name: from.first_name, account: from.username },
            channel: this.toChannel(chat),
            isDM,
            edited: edited || undefined,
            attachments,
            replyTo,
            raw: ctx,
            reply: undefined as unknown as MessageEvent['reply'],
        };
        event.reply = createTrackedReply(this.tracker, event, (content) =>
            this.deliver(String(chat.id), this.render(content), messageId),
        );
        this.emit('message', event);
    }

    /** Resolve direct file URLs for photos/documents (token-bearing URLs; fine for an owner bot). */
    private async collectAttachments(ctx: Context): Promise<Attachment[] | undefined> {
        const message = ctx.message;
        if (!message || (!message.photo && !message.document)) return undefined;
        try {
            const file = await ctx.getFile();
            if (!file.file_path) return undefined;
            const url = `https://api.telegram.org/file/bot${this.config.token}/${file.file_path}`;
            if (message.photo) {
                return [{ url, kind: 'image', size: file.file_size }];
            }
            const doc = message.document!;
            const kind: Attachment['kind'] = doc.mime_type?.startsWith('image/')
                ? 'image'
                : doc.mime_type?.startsWith('video/')
                  ? 'video'
                  : doc.mime_type?.startsWith('audio/')
                    ? 'audio'
                    : 'file';
            return [{ url, kind, name: doc.file_name, size: file.file_size }];
        } catch (err) {
            this.emit('error', err);
            return undefined;
        }
    }

    private async deliver(chatId: string, rendered: RenderedTelegram, replyTo?: number): Promise<SentMessage> {
        const api = this.native.api;
        let first: SentMessage | null = null;
        if (rendered.html.length > 0) {
            const sent = await api.sendMessage(chatId, rendered.html, {
                parse_mode: 'HTML',
                reply_markup: rendered.keyboard,
                reply_parameters: replyTo !== undefined ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
                link_preview_options: { is_disabled: false },
            });
            first = this.wrapSent(chatId, sent.message_id, 'text');
        }
        for (const photo of rendered.photos) {
            const sent = await api.sendPhoto(chatId, photo.url, photo.alt ? { caption: photo.alt } : undefined);
            first ??= this.wrapSent(chatId, sent.message_id, 'caption');
        }
        // Nothing rendered (e.g. empty string) — send a zero-content placeholder is pointless; throw instead.
        if (!first) throw new Error('Telegram: nothing to send (empty content)');
        return first;
    }

    private wrapSent(chatId: string, messageId: number, mode: 'text' | 'caption'): SentMessage {
        return {
            id: String(messageId),
            channelId: chatId,
            endpoint: this,
            edit: async (content) => {
                const rendered = this.render(content);
                try {
                    if (mode === 'text') {
                        await this.native.api.editMessageText(chatId, messageId, rendered.html, {
                            parse_mode: 'HTML',
                            reply_markup: rendered.keyboard,
                        });
                    } else {
                        await this.native.api.editMessageCaption(chatId, messageId, {
                            caption: rendered.html,
                            parse_mode: 'HTML',
                            reply_markup: rendered.keyboard,
                        });
                    }
                } catch (err) {
                    // A refresh that produces identical content is not a failure.
                    if (!/message is not modified/i.test(err instanceof Error ? err.message : String(err))) throw err;
                }
            },
            delete: async () => {
                await this.native.api.deleteMessage(chatId, Number(messageId));
            },
        };
    }

    /** Render blocks natively: HTML formatting plus inline keyboards. */
    private render(content: Outgoing): RenderedTelegram {
        const message: OutgoingMessage = normalizeOutgoing(content);
        if (!message.blocks || message.blocks.length === 0) {
            return { html: escapeHtml(message.text ?? ''), photos: [] };
        }

        const lines: string[] = [];
        const photos: Array<{ url: string; alt?: string }> = [];
        let keyboard: InlineKeyboard | undefined;

        for (const block of message.blocks) {
            switch (block.type) {
                case 'heading':
                    lines.push(`<b>${escapeHtml(block.text)}</b>`);
                    break;
                case 'text':
                    lines.push(escapeHtml(block.text));
                    break;
                case 'fields':
                    for (const field of block.fields) {
                        lines.push(`<b>${escapeHtml(field.label)}:</b> ${escapeHtml(field.value)}`);
                    }
                    break;
                case 'code':
                    lines.push(`<pre><code>${escapeHtml(block.text)}</code></pre>`);
                    break;
                case 'image':
                    photos.push({ url: block.url, alt: block.alt });
                    break;
                case 'actions': {
                    keyboard ??= new InlineKeyboard();
                    for (const element of block.elements) {
                        if (element.type === 'link') {
                            keyboard.url(element.label, element.url);
                        } else if (element.type === 'select') {
                            // Degrade to one callback button per option, on its own rows.
                            keyboard.row();
                            for (const option of element.options) {
                                const data = `${SELECT_PREFIX}${element.payload}|${option.value}`;
                                if (Buffer.byteLength(data, 'utf8') <= 64) keyboard.text(option.label, data).row();
                            }
                        } else if (Buffer.byteLength(element.payload, 'utf8') <= 64) {
                            keyboard.text(element.label, element.payload);
                        }
                        // Payloads over Telegram's 64-byte callback_data limit are dropped.
                    }
                    keyboard.row();
                    break;
                }
            }
        }

        return { html: lines.join('\n'), keyboard, photos };
    }
}
