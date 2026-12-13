import {
    Bot,
    Endpoint,
    Logger,
    ServiceKey,
    type ChatChannel,
    type ChatUser,
    type CommandArgDef,
    type InteractionEvent,
    type MessageEvent,
    type NativeCommandDef,
    type Outgoing,
    type ReplyOptions,
    type SentMessage,
} from '@dabbot/core';
import { parseStructuredArgs, parseTextArgs, usageFor, type ArgValue } from './args';

import { COMMAND_PAYLOAD, UPDATE_PAYLOAD, createUi, toOutgoing, type Ui, type UiPart } from './ui';

export { usageFor, type ArgValue, type ParsedArgs } from './args';
export { COMMAND_PAYLOAD, UPDATE_PAYLOAD, createUi, toOutgoing, type ControlOptions, type Ui, type UiPart } from './ui';

/** What the command service stores on a live message so it can re-run the command that made it. */
interface LiveSource {
    endpointId: string;
    line: string;
    user: ChatUser;
    channel: ChatChannel;
    isDM: boolean;
}

/** What handlers may send: a string, a full message, or ui parts (one, or a list) to assemble. */
export type Replyable = Outgoing | UiPart | UiPart[];

const asOutgoing = (content: Replyable): Outgoing => toOutgoing(content) ?? (content as Outgoing);

interface DispatchOptions {
    /** The first public reply replaces the message the pressed control sits on. */
    inPlace?: boolean;
    /** Re-running for a live message: replies go to it, and throttles don't apply. */
    liveKey?: string;
}

export interface ThrottleSpec {
    /** Seconds between uses per user / per channel / per endpoint. */
    user?: number;
    channel?: number;
    endpoint?: number;
}

export interface CommandDef {
    name: string;
    description?: string;
    /**
     * Typed argument schema. Renders as real typed options on platforms with
     * native commands (Discord), parses positionally from text elsewhere.
     * Omit for loose commands — args/argText still carry the raw text.
     */
    args?: CommandArgDef[];
    /** Required auth level (1 = everyone, 3 = admin). Default 1. */
    minLevel?: number;
    throttle?: ThrottleSpec;
    /** Restrict to specific endpoint ids. */
    endpoints?: string[];
    dmOnly?: boolean;
    channelOnly?: boolean;
    /** Exclude from native registration and help. */
    hidden?: boolean;
    /** Return value is ignored — `return ctx.reply(...)` is fine. */
    handler(ctx: CommandContext): unknown;
}

export interface CommandContext {
    bot: Bot;
    event: MessageEvent | InteractionEvent;
    endpoint: Endpoint;
    user: ChatUser;
    channel: ChatChannel;
    isDM: boolean;
    /** The invoking user's auth level. */
    level: number;
    /** Raw whitespace-split tokens. */
    args: string[];
    argText: string;
    /** Values parsed against the command's arg schema (empty when no schema). */
    options: Record<string, ArgValue>;
    /** True when re-running because the invoking message was edited; replies update in place. */
    edited: boolean;
    /** Builders for buttons and menus that run commands and degrade to text hints. */
    ui: Ui;
    reply(content: Replyable, options?: ReplyOptions): Promise<SentMessage>;
    /**
     * Post `content` as the live message `key` in this channel, or update it in place if it
     * already exists. A key can be mirrored into other channels and endpoints; all copies update together. The bot remembers this command line, so the message can be regenerated
     * later: on a timer (`every` seconds, minimum 15), by `bot.live.refresh(key)`, or by a
     * webhook. Anything can also push content straight to it with `bot.live.update(key, ...)`.
     */
    live(key: string, content: Replyable, options?: { every?: number }): Promise<SentMessage>;
}

export interface CommandServiceOptions {
    /** Register a built-in 'help' command. Default true. */
    helpCommand?: boolean;
}

export const CommandsKey = new ServiceKey<CommandService>('commands');

const NATIVE_NAME = /^[a-z0-9_-]{1,32}$/;

/**
 * Opt-in declarative command routing. The core kernel knows nothing about
 * commands; this service subscribes to the bot event bus like any module
 * would, and syncs definitions to endpoints with native command support.
 */
export class CommandService {
    private readonly commands = new Map<string, CommandDef>();
    private readonly stamps = new Map<string, number>();
    private syncTimer: NodeJS.Timeout | null = null;

    private constructor(
        private readonly bot: Bot,
        private readonly log: Logger,
    ) {}

    static install(bot: Bot, options: CommandServiceOptions = {}): CommandService {
        const service = new CommandService(bot, bot.log.child('commands'));
        bot.registerService(CommandsKey, service);
        bot.events.on('message', (ev) => void service.onMessage(ev));
        bot.events.on('interaction', (ev) => void service.onInteraction(ev));
        bot.events.on('connected', (ep) => void service.syncNative(ep));
        bot.live.setRefresher((key, record) => service.refreshLive(key, record.source as LiveSource | undefined));

        if (options.helpCommand !== false) {
            service.add({
                name: 'help',
                description: 'List available commands',
                handler: (ctx) => service.replyHelp(ctx),
            });
        }
        return service;
    }

    add(def: CommandDef): this {
        const name = def.name.toLowerCase();
        if (this.commands.has(name)) throw new Error(`Command '${name}' already exists`);
        this.commands.set(name, { ...def, name });
        this.scheduleNativeSync();
        return this;
    }

    remove(name: string): this {
        if (!this.commands.delete(name.toLowerCase())) throw new Error(`Command '${name}' does not exist`);
        this.scheduleNativeSync();
        return this;
    }

    has(name: string): boolean {
        return this.commands.has(name.toLowerCase());
    }

    get(name: string): CommandDef | undefined {
        return this.commands.get(name.toLowerCase());
    }

    list(): CommandDef[] {
        return [...this.commands.values()];
    }

    private async onMessage(ev: MessageEvent): Promise<void> {
        // Edited messages re-dispatch deliberately: tracked replies make the
        // bot's previous response update in place instead of double-posting.
        const prefix = ev.endpoint.commandPrefix;
        let body: string | null = null;
        if (prefix && ev.text.startsWith(prefix)) {
            body = ev.text.slice(prefix.length);
        } else if (ev.addressedText !== undefined) {
            body = ev.addressedText;
        }
        if (body === null) return;

        body = body.trim();
        // Tolerate "@bot !cmd" — addressing plus prefix.
        if (prefix && body.startsWith(prefix)) body = body.slice(prefix.length);
        if (!body) return;

        const [name, ...rest] = body.split(/\s+/);
        await this.dispatch(name.toLowerCase(), rest.join(' '), ev);
    }

    private async onInteraction(ev: InteractionEvent): Promise<void> {
        if (ev.kind === 'command') {
            await this.dispatch(ev.name.toLowerCase(), ev.argText, ev);
            return;
        }
        // Controls built with ctx.ui carry a command line; run it as whoever pressed,
        // through the same auth, throttle and arg checks as if they had typed it.
        const inPlace = ev.name.startsWith(UPDATE_PAYLOAD);
        if (!inPlace && !ev.name.startsWith(COMMAND_PAYLOAD)) return;
        const line = [ev.name.slice(COMMAND_PAYLOAD.length), ...(ev.values ?? [])].join(' ').trim();
        const [name, ...rest] = line.split(/\s+/);
        try {
            if (name) await this.dispatch(name.toLowerCase(), rest.join(' '), ev, { inPlace });
        } finally {
            // A press that produced no direct response (e.g. it updated a live message by id)
            // still has to be acknowledged, or the platform reports the control as failed.
            await ev.defer?.().catch(() => undefined);
        }
    }

    /** Re-run the command that created a live message; its replies land on that message. */
    private async refreshLive(key: string, source: LiveSource | undefined): Promise<void> {
        if (!source || typeof source.line !== 'string') return;
        const endpoint = this.bot.endpoint(source.endpointId);
        const [name, ...rest] = source.line.split(/\s+/);
        const ev: MessageEvent = {
            type: 'message',
            id: `live:${key}:${Date.now()}`,
            text: `${endpoint.commandPrefix}${source.line}`,
            endpoint,
            platform: endpoint.platform,
            user: source.user,
            channel: source.channel,
            isDM: source.isDM,
            reply: async (content, replyOptions) => {
                // Private replies are errors and notices meant for a person; nobody is here to read
                // them, and they must not overwrite what everyone is looking at.
                if (!replyOptions?.ephemeral && !(await this.bot.live.update(key, content))) {
                    throw new Error(`Live message '${key}' no longer exists.`);
                }
                return endpoint.messageRef(source.channel.id, `live:${key}`);
            },
        };
        await this.dispatch(name.toLowerCase(), rest.join(' '), ev, { liveKey: key });
    }

    private async dispatch(
        name: string,
        argText: string,
        ev: MessageEvent | InteractionEvent,
        mode: DispatchOptions = {},
    ): Promise<void> {
        const def = this.commands.get(name);
        if (!def) return;
        if (def.endpoints && !def.endpoints.includes(ev.endpoint.id)) return;
        if (def.dmOnly && !ev.isDM) return;
        if (def.channelOnly && ev.isDM) return;

        const level = this.bot.auth.levelFor(ev.endpoint.id, ev.user);
        const required = def.minLevel ?? 1;
        if (level < required) {
            await this.safeReply(ev, `'${name}' requires level ${required}; you are level ${level}.`, { ephemeral: true });
            return;
        }

        const isEdit = ev.type === 'message' && ev.edited === true;
        // Edits refine an invocation that already paid its throttle cost.
        if (!isEdit && mode.liveKey === undefined) {
            const wait = this.throttledFor(def, ev);
            if (wait > 0) {
                // Only surface throttling on explicit native invocations; stay quiet for text spam.
                if (ev.type === 'interaction') {
                    await this.safeReply(ev, `Throttled — try again in ${Math.ceil(wait / 1000)}s.`, { ephemeral: true });
                }
                return;
            }
            this.stamp(def, ev);
        }

        let options: Record<string, ArgValue> = {};
        if (def.args && def.args.length > 0) {
            const structured = ev.type === 'interaction' && ev.kind === 'command' ? ev.options : undefined;
            const parsed = structured ? parseStructuredArgs(def.args, structured) : parseTextArgs(def.args, argText);
            if (parsed.error) {
                await this.safeReply(ev, `${parsed.error}\nUsage: ${usageFor(def.name, def.args, ev.endpoint.commandPrefix)}`, {
                    ephemeral: true,
                });
                return;
            }
            options = parsed.values;
        }

        let hostUsed = false;
        const ctx: CommandContext = {
            bot: this.bot,
            event: ev,
            endpoint: ev.endpoint,
            user: ev.user,
            channel: ev.channel,
            isDM: ev.isDM,
            level,
            args: argText.length > 0 ? argText.split(/\s+/) : [],
            argText,
            options,
            edited: isEdit,
            ui: createUi(ev.endpoint.commandPrefix),
            reply: (raw, replyOptions) => {
                const content = asOutgoing(raw);
                const host = mode.inPlace && ev.type === 'interaction' ? ev.message : undefined;
                if (host && !hostUsed && !replyOptions?.ephemeral) {
                    hostUsed = true;
                    // A control on one copy of a live message updates every copy, on every endpoint.
                    const liveKey = this.bot.live.keyFor(ev.endpoint.id, host.channelId, host.id);
                    return (liveKey ? this.bot.live.update(liveKey, content) : host.edit(content)).then(() => host);
                }
                return ev.reply(content, replyOptions);
            },
            live: (key, raw, liveOptions) => {
                const content = asOutgoing(raw);
                const source: LiveSource = { endpointId: ev.endpoint.id, line: `${name} ${argText}`.trim(), user: ev.user, channel: ev.channel, isDM: ev.isDM };
                return this.bot.live.post(key, ev.endpoint.id, ev.channel.id, content, { source, every: liveOptions?.every });
            },
        };

        // Platforms with an acknowledgement deadline (Discord interactions)
        // get auto-deferred if the handler runs long.
        let deferTimer: NodeJS.Timeout | null = null;
        if (ev.type === 'interaction' && ev.defer) {
            const defer = ev.defer.bind(ev);
            deferTimer = setTimeout(() => void defer().catch(() => undefined), 2000);
            deferTimer.unref?.();
        }

        try {
            await def.handler(ctx);
        } catch (err) {
            this.log.error(`command '${name}' failed:`, err);
            const detail = level >= 3 ? `Error: ${err instanceof Error ? err.message : String(err)}` : 'Something went wrong running that command.';
            await this.safeReply(ev, detail, { ephemeral: true });
        } finally {
            if (deferTimer) clearTimeout(deferTimer);
        }
    }

    private throttledFor(def: CommandDef, ev: MessageEvent | InteractionEvent): number {
        if (!def.throttle) return 0;
        const now = Date.now();
        let wait = 0;
        for (const [scope, seconds] of this.throttleKeys(def, ev)) {
            if (!seconds || seconds <= 0) continue;
            const last = this.stamps.get(scope);
            if (last !== undefined) wait = Math.max(wait, last + seconds * 1000 - now);
        }
        return wait;
    }

    private stamp(def: CommandDef, ev: MessageEvent | InteractionEvent): void {
        if (!def.throttle) return;
        const now = Date.now();
        for (const [scope, seconds] of this.throttleKeys(def, ev)) {
            if (!seconds || seconds <= 0) continue;
            this.stamps.set(scope, now);
        }
        if (this.stamps.size > 5000) this.pruneStamps();
    }

    private throttleKeys(def: CommandDef, ev: MessageEvent | InteractionEvent): Array<[string, number | undefined]> {
        const t = def.throttle!;
        return [
            [`${def.name}:u:${ev.endpoint.id}:${ev.user.id}`, t.user],
            [`${def.name}:c:${ev.endpoint.id}:${ev.channel.id}`, t.channel],
            [`${def.name}:e:${ev.endpoint.id}`, t.endpoint],
        ];
    }

    private pruneStamps(): void {
        // Anything older than the largest plausible throttle window is dead weight.
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const [key, at] of this.stamps) {
            if (at < cutoff) this.stamps.delete(key);
        }
    }

    private async safeReply(ev: MessageEvent | InteractionEvent, content: Outgoing, options?: ReplyOptions): Promise<void> {
        try {
            await ev.reply(content, options);
        } catch (err) {
            this.log.error('failed to send reply:', err);
        }
    }

    private async replyHelp(ctx: CommandContext): Promise<void> {
        const visible = this.list()
            .filter((c) => !c.hidden && (c.minLevel ?? 1) <= ctx.level)
            .filter((c) => !c.endpoints || c.endpoints.includes(ctx.endpoint.id))
            .sort((a, b) => a.name.localeCompare(b.name));
        const prefix = ctx.endpoint.commandPrefix;
        const lines = visible.map(
            (c) => `${usageFor(c.name, c.args, prefix)}${c.description ? ` — ${c.description}` : ''}`,
        );
        await ctx.reply(lines.join('\n') || 'No commands available.', { ephemeral: true });
    }

    /** Push current definitions to every connected endpoint with native command support (debounced). */
    private scheduleNativeSync(): void {
        if (this.syncTimer) return;
        this.syncTimer = setTimeout(() => {
            this.syncTimer = null;
            for (const ep of this.bot.endpoints.values()) {
                if (ep.isConnected) void this.syncNative(ep);
            }
        }, 1500);
        this.syncTimer.unref?.();
    }

    private async syncNative(ep: Endpoint): Promise<void> {
        if (!ep.capabilities.nativeCommands) return;
        const defs: NativeCommandDef[] = [];
        for (const def of this.commands.values()) {
            if (def.hidden) continue;
            if (def.endpoints && !def.endpoints.includes(ep.id)) continue;
            if (!NATIVE_NAME.test(def.name)) {
                this.log.warn(`command '${def.name}' skipped for native registration on ${ep.id} (invalid name)`);
                continue;
            }
            defs.push({ name: def.name, description: def.description ?? def.name, args: def.args });
        }
        try {
            await ep.setNativeCommands(defs);
            this.log.info(`synced ${defs.length} native commands to ${ep.id}`);
        } catch (err) {
            this.log.error(`native command sync failed for ${ep.id}:`, err);
        }
    }
}
