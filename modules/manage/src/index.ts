import { inspect } from 'node:util';
import { code, defineModule, type Bot, type ChatUser, type CommandArgDef, type MessageEvent } from '@dabbot/core';
import { CommandsKey, toOutgoing, type CommandContext, type CommandService, type Ui } from '@dabbot/commands';
import { formatSignature, parseDefinition, variableFor, type DefaultValue } from './signature';

export interface ManageOptions {
    /** Prefix for the inline eval REPL (admin only). Default '??'. */
    rawEvalPrefix?: string;
}

interface StoredCommand {
    name: string;
    code: string;
    minLevel: number;
    description?: string;
    /**
     * Named, typed parameters (`addcmd name(a, b:int) ...` or importcmds). Each is a
     * local variable in the code and is also in `ctx.options`.
     */
    args?: CommandArgDef[];
    /** Values for optional parameters that were left out. */
    defaults?: Record<string, DefaultValue>;
}

type EvalFn = (
    bot: Bot,
    ctx: CommandContext | undefined,
    message: unknown,
    ui: Ui | undefined,
    ...params: unknown[]
) => Promise<unknown>;

const AsyncFunction = Object.getPrototypeOf(async function () {
    /* prototype probe */
}).constructor as new (...args: string[]) => EvalFn;

const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
const STORE_KEY = 'commands';
const MAX_IMPORT_BYTES = 256 * 1024;

/**
 * Bot administration: dynamic auth grants, chat-defined commands persisted as
 * data, and the raw eval REPL. Eval is deliberately unsandboxed (it's the
 * owner's REPL) but gated to level 3.
 */
export default defineModule<ManageOptions>({
    name: 'manage',
    setup(ctx) {
        const commands = ctx.getService(CommandsKey);
        const bot = ctx.bot;

        const compileExpression = (source: string, params: string[] = []): EvalFn => {
            try {
                return new AsyncFunction('bot', 'ctx', 'message', 'ui', ...params, `return (${source});`);
            } catch {
                return new AsyncFunction('bot', 'ctx', 'message', 'ui', ...params, source);
            }
        };
        /** Compile a stored command with its parameters bound as local variables. Throws on bad code or names. */
        const compileCommand = (cmd: Pick<StoredCommand, 'code' | 'args'>): EvalFn =>
            compileExpression(cmd.code, bindable(cmd.args).map((a) => variableFor(a.name)));

        const stored = (): Record<string, StoredCommand> => ctx.storage.get(STORE_KEY, {});

        const registerDynamic = (cmd: StoredCommand): void => {
            const run = compileCommand(cmd);
            const params = bindable(cmd.args);
            commands.add({
                name: cmd.name,
                description: cmd.description ?? 'custom command',
                minLevel: cmd.minLevel,
                args: cmd.args,
                handler: async (cctx) => {
                    // A bare value is the reply: `addcmd hi "hello"` just works, and so do ui
                    // parts (`[ui.heading("Dice"), ui.button("d20", "roll 20")]`). Code that
                    // replies itself returns a SentMessage (or nothing) and is left alone.
                    for (const [key, value] of Object.entries(cmd.defaults ?? {})) cctx.options[key] ??= value;
                    const result = await run(bot, cctx, cctx.event, cctx.ui, ...params.map((a) => cctx.options[a.name]));
                    const out = toOutgoing(result);
                    if (out !== undefined) await cctx.reply(typeof out === 'string' ? truncate(out, 1500) : out);
                },
            });
        };

        for (const cmd of Object.values(stored())) {
            try {
                registerDynamic(cmd);
            } catch (err) {
                ctx.log.error(`failed to restore dynamic command '${cmd.name}':`, err);
            }
        }

        const granterFor = (cctx: CommandContext) => ({
            user: cctx.user,
            level: cctx.level,
            isOwner: bot.auth.isOwner(cctx.endpoint.id, cctx.user),
        });

        commands.add({
            name: 'grant',
            description: 'Grant an auth level: grant <user-id> <level>',
            minLevel: 2,
            handler: (cctx) => {
                const [token, levelStr] = cctx.args;
                if (!token || !levelStr) return cctx.reply('Usage: grant <user-id> <level 1-3>', { ephemeral: true });
                const target = parseUserToken(token);
                try {
                    bot.auth.grant(cctx.endpoint.id, target, Number(levelStr), granterFor(cctx));
                } catch (err) {
                    // Rule violations are user input errors — show them to the caller.
                    return cctx.reply(err instanceof Error ? err.message : String(err), { ephemeral: true });
                }
                return cctx.reply(`Granted level ${levelStr} to ${target} on ${cctx.endpoint.id}.`);
            },
        });

        commands.add({
            name: 'revoke',
            description: 'Remove an auth grant: revoke <user-id>',
            minLevel: 2,
            handler: (cctx) => {
                const [token] = cctx.args;
                if (!token) return cctx.reply('Usage: revoke <user-id>', { ephemeral: true });
                const target = parseUserToken(token);
                try {
                    bot.auth.revoke(cctx.endpoint.id, target, granterFor(cctx));
                } catch (err) {
                    return cctx.reply(err instanceof Error ? err.message : String(err), { ephemeral: true });
                }
                return cctx.reply(`Revoked grant for ${target} on ${cctx.endpoint.id}.`);
            },
        });

        commands.add({
            name: 'level',
            description: 'Show an auth level: level [user-id]',
            handler: (cctx) => {
                if (cctx.args[0]) {
                    const target = parseUserToken(cctx.args[0]);
                    const user: ChatUser = { id: target, name: target };
                    return cctx.reply(`${target} is level ${bot.auth.levelFor(cctx.endpoint.id, user)} on ${cctx.endpoint.id}.`);
                }
                return cctx.reply(`You are level ${cctx.level} on ${cctx.endpoint.id}.`, { ephemeral: true });
            },
        });

        commands.add({
            name: 'grants',
            description: 'List auth grants on this endpoint',
            minLevel: 3,
            handler: (cctx) => {
                const grants = bot.auth.grants(cctx.endpoint.id);
                if (grants.length === 0) return cctx.reply('No grants on this endpoint.', { ephemeral: true });
                const lines = grants.map((g) => `${g.userId}: level ${g.record.level} (by ${g.record.grantedBy})`);
                return cctx.reply(lines.join('\n'), { ephemeral: true });
            },
        });

        commands.add({
            name: 'addcmd',
            description: 'Define a command: addcmd <name>[(param, count:int=1, ...rest)] <js expression or body>',
            minLevel: 3,
            handler: (cctx) => {
                const parsed = parseDefinition(cctx.argText.trim());
                if ('error' in parsed) return cctx.reply(parsed.error, { ephemeral: true });
                const lower = parsed.name;
                if (!COMMAND_NAME.test(lower)) return cctx.reply('Command names must match [a-z0-9_-]{1,32}.', { ephemeral: true });
                if (commands.has(lower)) return cctx.reply(`'${lower}' already exists — delcmd it first.`, { ephemeral: true });

                const cmd: StoredCommand = { name: lower, code: parsed.code, minLevel: 1 };
                if (parsed.args && parsed.args.length > 0) cmd.args = parsed.args;
                if (parsed.defaults) cmd.defaults = parsed.defaults;
                try {
                    compileCommand(cmd);
                } catch (err) {
                    return cctx.reply(`Syntax error: ${err instanceof Error ? err.message : String(err)}`, { ephemeral: true });
                }

                const all = stored();
                all[lower] = cmd;
                ctx.storage.set(STORE_KEY, all);
                registerDynamic(cmd);
                return cctx.reply(`Command '${formatSignature(lower, cmd.args, cmd.defaults)}' added.`);
            },
        });

        commands.add({
            name: 'showcmd',
            description: 'Show the definition of a chat-defined command: showcmd <name>',
            minLevel: 3,
            handler: (cctx) => {
                const cmd = stored()[(cctx.args[0] ?? '').toLowerCase()];
                if (!cmd) return cctx.reply(`'${cctx.args[0] ?? ''}' is not a chat-defined command.`, { ephemeral: true });
                const text = truncate(`${formatSignature(cmd.name, cmd.args, cmd.defaults)} ${cmd.code}`, 1500);
                return cctx.reply({ text, blocks: [code(text, 'js')] }, { ephemeral: true });
            },
        });

        commands.add({
            name: 'delcmd',
            description: 'Remove a chat-defined command: delcmd <name>',
            minLevel: 3,
            handler: async (cctx) => {
                const name = (cctx.args[0] ?? '').toLowerCase();
                const all = stored();
                if (!all[name]) return cctx.reply(`'${name}' is not a chat-defined command.`, { ephemeral: true });
                delete all[name];
                ctx.storage.set(STORE_KEY, all);
                commands.remove(name);
                // Live messages this command keeps fresh would otherwise linger with dead buttons
                // and a timer re-running a command that is gone.
                const orphaned = bot.live.keys().filter((key) => {
                    const line = (bot.live.get(key)?.source as { line?: unknown } | undefined)?.line;
                    return typeof line === 'string' && line.trim().split(/\s+/)[0].toLowerCase() === name;
                });
                for (const key of orphaned) await bot.live.remove(key, { deleteMessage: true });
                const cleaned = orphaned.length > 0 ? ` Live messages removed: ${orphaned.join(', ')}.` : '';
                return cctx.reply(`Command '${name}' removed.${cleaned}`);
            },
        });

        commands.add({
            name: 'importcmds',
            description: 'Import chat-defined commands from an attached JSON file (add "replace" to overwrite)',
            minLevel: 3,
            handler: async (cctx) => {
                const attachment = 'attachments' in cctx.event ? cctx.event.attachments?.[0] : undefined;
                if (!attachment) {
                    return cctx.reply('Send this as a message with the commands JSON file attached.', { ephemeral: true });
                }
                if ((attachment.size ?? 0) > MAX_IMPORT_BYTES) return cctx.reply('That file is too large.', { ephemeral: true });

                let parsed: unknown;
                try {
                    const res = await fetch(attachment.url, { signal: AbortSignal.timeout(15_000) });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const body = await res.text();
                    if (body.length > MAX_IMPORT_BYTES) throw new Error('file too large');
                    parsed = JSON.parse(body);
                } catch (err) {
                    return cctx.reply(`Could not read the file: ${err instanceof Error ? err.message : String(err)}`, { ephemeral: true });
                }

                // Accept a storage file ({ commands: {...} }), a bare name -> command map, or an array.
                const root = (parsed as { commands?: unknown } | null)?.commands ?? parsed;
                const entries = Array.isArray(root) ? root : typeof root === 'object' && root !== null ? Object.values(root) : [];
                if (entries.length === 0) return cctx.reply('No commands found in that file.', { ephemeral: true });

                const replace = cctx.args[0]?.toLowerCase() === 'replace';
                const all = stored();
                const added: string[] = [];
                const skipped: string[] = [];
                const invalid: string[] = [];

                for (const entry of entries as Array<Partial<StoredCommand> | null>) {
                    const name = typeof entry?.name === 'string' ? entry.name.toLowerCase() : '';
                    const level = entry?.minLevel ?? 1;
                    if (!entry || !COMMAND_NAME.test(name) || typeof entry.code !== 'string' || ![1, 2, 3].includes(level)) {
                        invalid.push(name || '(unnamed)');
                        continue;
                    }
                    const args = Array.isArray(entry.args) ? entry.args : undefined;
                    try {
                        compileCommand({ code: entry.code, args });
                    } catch {
                        invalid.push(name);
                        continue;
                    }
                    if (commands.has(name)) {
                        // Only chat-defined commands can be replaced; built-ins are never touched.
                        if (!replace || !all[name]) {
                            skipped.push(name);
                            continue;
                        }
                        commands.remove(name);
                    }
                    const cmd: StoredCommand = {
                        name,
                        code: entry.code,
                        minLevel: level,
                        description: typeof entry.description === 'string' ? entry.description : undefined,
                        args,
                        defaults: typeof entry.defaults === 'object' && entry.defaults !== null ? entry.defaults : undefined,
                    };
                    all[name] = cmd;
                    registerDynamic(cmd);
                    added.push(name);
                }

                ctx.storage.set(STORE_KEY, all);
                const lines = [`Imported ${added.length}: ${added.join(', ') || '-'}`];
                if (skipped.length > 0) lines.push(`Skipped ${skipped.length} (already exist): ${skipped.join(', ')}`);
                if (invalid.length > 0) lines.push(`Invalid ${invalid.length}: ${invalid.join(', ')}`);
                return cctx.reply(lines.join('\n'));
            },
        });

        commands.add({
            name: 'cmds',
            description: 'List chat-defined commands',
            minLevel: 3,
            handler: (cctx) => {
                const names = Object.keys(stored());
                return cctx.reply(names.length > 0 ? names.join(', ') : 'No chat-defined commands.', { ephemeral: true });
            },
        });

        commands.add({
            name: 'lives',
            description: 'List live messages',
            minLevel: 3,
            handler: (cctx) => {
                const lines = bot.live.keys().map((key) => {
                    const r = bot.live.get(key)!;
                    const where = r.targets.map((t) => `${t.endpointId}/${t.channelId}${t.stale ? ' (behind)' : ''}`).join(', ');
                    return `${key}: ${where}${r.every ? ` every ${r.every}s` : ''}`;
                });
                return cctx.reply(lines.length > 0 ? lines.join('\n') : 'No live messages.', { ephemeral: true });
            },
        });

        commands.add({
            name: 'mirror',
            description: 'Show a live message in this channel too, kept in sync with every other copy: mirror <key>',
            minLevel: 3,
            handler: async (cctx) => {
                const key = cctx.argText.trim();
                const sent = key.length > 0 ? await bot.live.mirror(key, cctx.endpoint.id, cctx.channel.id) : undefined;
                // The copy itself is the confirmation; only speak up when there is nothing to show.
                if (!sent) return cctx.reply(`No live message '${key}'. Known: ${bot.live.keys().join(', ') || 'none'}`, { ephemeral: true });
                return undefined;
            },
        });

        commands.add({
            name: 'unmirror',
            description: 'Remove the copy of a live message from this channel: unmirror <key>',
            minLevel: 3,
            handler: async (cctx) => {
                const key = cctx.argText.trim();
                const removed = await bot.live.unmirror(key, cctx.endpoint.id, cctx.channel.id, { deleteMessage: true });
                return cctx.reply(removed ? `Removed this channel's copy of '${key}'.` : `This channel has no copy of '${key}'.`, {
                    ephemeral: true,
                });
            },
        });

        commands.add({
            name: 'dellive',
            description: 'Stop tracking a live message and delete every copy: dellive <key>',
            minLevel: 3,
            handler: async (cctx) => {
                const key = cctx.argText.trim();
                const removed = key.length > 0 && (await bot.live.remove(key, { deleteMessage: true }));
                return cctx.reply(removed ? `Live message '${key}' removed.` : `No live message '${key}'.`, { ephemeral: true });
            },
        });

        commands.add({
            name: 'modules',
            description: 'List loaded modules',
            minLevel: 3,
            handler: (cctx) => cctx.reply(bot.moduleNames.join(', '), { ephemeral: true }),
        });

        commands.add({
            name: 'joinchan',
            description: 'Join a channel: joinchan <channel> [key]',
            minLevel: 3,
            handler: async (cctx) => {
                if (!cctx.endpoint.capabilities.joinChannels) {
                    return cctx.reply(`${cctx.endpoint.platform} does not support joining channels.`, { ephemeral: true });
                }
                await cctx.endpoint.join(cctx.args[0], cctx.args[1]);
                return cctx.reply(`Joined ${cctx.args[0]}.`);
            },
        });

        commands.add({
            name: 'announce',
            description: 'Send to a channel: announce <endpoint> <channel-id> <text...>',
            minLevel: 3,
            handler: async (cctx) => {
                const [endpointId, channelId, ...rest] = cctx.args;
                if (!endpointId || !channelId || rest.length === 0) {
                    return cctx.reply('Usage: announce <endpoint> <channel-id> <text...>', { ephemeral: true });
                }
                await bot.endpoint(endpointId).send(channelId, rest.join(' '));
                return cctx.reply('Sent.', { ephemeral: true });
            },
        });

        // The REPL: "?? <expression>" anywhere the bot can read, level 3 only.
        const evalPrefix = ctx.options.rawEvalPrefix ?? '??';
        ctx.onMessage(async (ev: MessageEvent) => {
            // Edited eval lines re-run; the tracked reply updates the old answer in place.
            if (!ev.text.startsWith(evalPrefix)) return;
            const source = ev.text.slice(evalPrefix.length).trim();
            if (!source) return;
            if (bot.auth.levelFor(ev.endpoint.id, ev.user) < 3) return; // silent: don't advertise the REPL

            try {
                const result = await compileExpression(source)(bot, undefined, ev, undefined);
                const printed = typeof result === 'string' ? result : inspect(result, { depth: 2, maxArrayLength: 25 });
                await ev.reply({ text: truncate(printed, 1500), blocks: [code(truncate(printed, 1500), 'js')] });
            } catch (err) {
                await ev.reply(`Eval error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`.slice(0, 800));
            }
        });
    },
});

/**
 * Parameters that become local variables. Imported files can carry any arg name, so ones
 * that would shadow bot/ctx/message or aren't identifiers stay reachable via ctx.options only.
 */
function bindable(args: CommandArgDef[] | undefined): CommandArgDef[] {
    const seen = new Set(['bot', 'ctx', 'message', 'ui']);
    return (args ?? []).filter((a) => {
        const variable = typeof a?.name === 'string' ? variableFor(a.name) : '';
        if (!/^[A-Za-z_$][\w$]*$/.test(variable) || seen.has(variable)) return false;
        seen.add(variable);
        return true;
    });
}

/** Accept raw ids, Discord mentions (<@123>), and @names. */
function parseUserToken(token: string): string {
    const mention = token.match(/^<@!?(\d+)>$/);
    if (mention) return mention[1];
    return token.startsWith('@') ? token.slice(1).toLowerCase() : token;
}

function truncate(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}…` : value;
}
