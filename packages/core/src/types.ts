import type { Outgoing } from './blocks';
import type { Endpoint } from './endpoint';

/**
 * Identity is always carried as stable platform IDs (Discord snowflake,
 * Telegram numeric id, lowercased IRC nick) — never object identity.
 */
export interface ChatUser {
    id: string;
    /** Display name. */
    name: string;
    /** Platform-verified account where the platform distinguishes one (IRC services account). */
    account?: string;
}

export interface ChatChannel {
    id: string;
    name: string;
    kind: 'channel' | 'dm' | 'thread';
}

/** What a platform can actually do; consumers branch on this instead of string-sniffing. */
export interface Capabilities {
    nativeCommands: boolean;
    buttons: boolean;
    embeds: boolean;
    edits: boolean;
    reactions: boolean;
    dms: boolean;
    threads: boolean;
    joinChannels: boolean;
}

/** Argument schema for declarative commands; platforms with typed options render them natively. */
export interface CommandArgDef {
    name: string;
    description?: string;
    type?: 'string' | 'integer' | 'number' | 'boolean' | 'user' | 'channel';
    required?: boolean;
    choices?: Array<{ label: string; value: string | number }>;
    /** Capture all remaining text into this arg (must be last). */
    rest?: boolean;
}

export interface NativeCommandDef {
    name: string;
    description: string;
    args?: CommandArgDef[];
}

export interface ReplyOptions {
    /** Visible only to the invoking user, on platforms that support it (Discord). */
    ephemeral?: boolean;
}

export interface SendOptions extends ReplyOptions {
    /** Thread id to send into, on platforms that support threads. */
    thread?: string;
}

/**
 * A handle to a message the bot sent: enables live-updating messages and
 * cleanup. On platforms without edits (IRC) `edit` degrades to a new message.
 */
export interface SentMessage {
    id: string;
    channelId: string;
    endpoint: Endpoint;
    edit(content: Outgoing): Promise<void>;
    delete(): Promise<void>;
}

export interface Attachment {
    url: string;
    kind: 'image' | 'video' | 'audio' | 'file';
    name?: string;
    size?: number;
}

/** The message this one was replying to, when the platform exposes it. */
export interface ReplyToInfo {
    id: string;
    userId?: string;
    userName?: string;
    text?: string;
}

interface EventBase {
    endpoint: Endpoint;
    platform: string;
    /** The untouched platform event — the per-event escape hatch. */
    raw?: unknown;
}

export interface MessageEvent extends EventBase {
    type: 'message';
    id: string;
    text: string;
    /**
     * Set when the message addressed the bot (mention, "botnick: ...", or any DM),
     * containing the text with the addressing stripped. Used for prefix-less commands.
     */
    addressedText?: string;
    user: ChatUser;
    channel: ChatChannel;
    isDM: boolean;
    edited?: boolean;
    attachments?: Attachment[];
    replyTo?: ReplyToInfo;
    /**
     * Safe to call any number of times on every platform. On an edited message,
     * calls transparently EDIT the bot's previous replies to the original
     * (falling back to sending when there is nothing to edit).
     */
    reply(content: Outgoing, options?: ReplyOptions): Promise<SentMessage>;
}

export interface InteractionEvent extends EventBase {
    type: 'interaction';
    /**
     * 'command' = native command invocation; 'button' = component press /
     * callback query; 'select' = menu choice. Open-ended — treat unknown kinds
     * as ignorable rather than exhaustive.
     */
    kind: 'command' | 'button' | 'select' | (string & {});
    /** Command name, or the component's payload string. */
    name: string;
    /** Raw argument text for command interactions. */
    argText: string;
    /** Structured option values for typed native command invocations. */
    options?: Record<string, string | number | boolean>;
    /** Chosen values for 'select' interactions. */
    values?: string[];
    user: ChatUser;
    channel: ChatChannel;
    isDM: boolean;
    /** For 'button'/'select': the message the control sits on, so a handler can update it in place. */
    message?: SentMessage;
    reply(content: Outgoing, options?: ReplyOptions): Promise<SentMessage>;
    /** Acknowledge now, respond later — adapters that need it (Discord) implement this. */
    defer?(): Promise<void>;
}

export interface JoinEvent extends EventBase {
    type: 'join';
    user: ChatUser;
    channel: ChatChannel;
}

export interface LeaveEvent extends EventBase {
    type: 'leave';
    user: ChatUser;
    /** Absent when the platform reports a global departure (IRC quit). */
    channel?: ChatChannel;
    reason?: string;
}

export type ChatEvent = MessageEvent | InteractionEvent | JoinEvent | LeaveEvent;

/** Events an endpoint emits. */
export interface EndpointEventMap extends Record<string, unknown[]> {
    connected: [];
    disconnected: [reason?: string];
    error: [error: unknown];
    message: [event: MessageEvent];
    interaction: [event: InteractionEvent];
    join: [event: JoinEvent];
    leave: [event: LeaveEvent];
}

/** Bot-wide event bus: endpoint events re-emitted with the endpoint attached. */
export interface BotEventMap extends Record<string, unknown[]> {
    connected: [endpoint: Endpoint];
    disconnected: [endpoint: Endpoint, reason?: string];
    error: [endpoint: Endpoint, error: unknown];
    message: [event: MessageEvent];
    interaction: [event: InteractionEvent];
    join: [event: JoinEvent];
    leave: [event: LeaveEvent];
}
