import { inspect } from 'node:util';
import { code, defineModule, type Bot, type ChatUser, type MessageEvent } from '@dabbot/core';
import { CommandsKey, type CommandContext, type CommandService } from '@dabbot/commands';

export interface ManageOptions {
    /** Prefix for the inline eval REPL (admin only). Default '??'. */
    rawEvalPrefix?: string;
}

interface StoredCommand {
    name: string;
    code: string;
    minLevel: number;
    description?: string;
}

type EvalFn = (bot: Bot, ctx: CommandContext | undefined, message: unknown) => Promise<unknown>;

const AsyncFunction = Object.getPrototypeOf(async function () {
    /* prototype probe */
}).constructor as new (...args: string[]) => EvalFn;

const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
const STORE_KEY = 'commands';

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

        const compile = (source: string): EvalFn => new AsyncFunction('bot', 'ctx', 'message', source);
        const compileExpression = (source: string): EvalFn => {
            try {
                return new AsyncFunction('bot', 'ctx', 'message', `return (${source});`);
            } catch {
                return compile(source);
            }
        };

        const stored = (): Record<string, StoredCommand> => ctx.storage.get(STORE_KEY, {});

        const registerDynamic = (cmd: StoredCommand): void => {
            commands.add({
                name: cmd.name,
                description: cmd.description ?? 'custom command',
                minLevel: cmd.minLevel,
                handler: async (cctx) => {
                    // A bare value is the reply: `addcmd hi "hello"` just works. Code that
                    // replies itself returns a SentMessage (or nothing) and is left alone.
                    const result = await compileExpression(cmd.code)(bot, cctx, cctx.event);
                    if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean') {
                        await cctx.reply(truncate(String(result), 1500));
                    }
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
            description: 'Define a command from chat: addcmd <name> <js expression or body> (bot, ctx, message in scope)',
            minLevel: 3,
            handler: (cctx) => {
                const [name, ...rest] = cctx.args;
                const source = rest.join(' ');
                if (!name || !source) return cctx.reply('Usage: addcmd <name> <javascript body>', { ephemeral: true });
                const lower = name.toLowerCase();
                if (!COMMAND_NAME.test(lower)) return cctx.reply('Command names must match [a-z0-9_-]{1,32}.', { ephemeral: true });
                if (commands.has(lower)) return cctx.reply(`'${lower}' already exists — delcmd it first.`, { ephemeral: true });

                try {
                    compile(source);
                } catch (err) {
                    return cctx.reply(`Syntax error: ${err instanceof Error ? err.message : String(err)}`, { ephemeral: true });
                }

                const cmd: StoredCommand = { name: lower, code: source, minLevel: 1 };
                const all = stored();
                all[lower] = cmd;
                ctx.storage.set(STORE_KEY, all);
                registerDynamic(cmd);
                return cctx.reply(`Command '${lower}' added.`);
            },
        });

        commands.add({
            name: 'delcmd',
            description: 'Remove a chat-defined command: delcmd <name>',
            minLevel: 3,
            handler: (cctx) => {
                const name = (cctx.args[0] ?? '').toLowerCase();
                const all = stored();
                if (!all[name]) return cctx.reply(`'${name}' is not a chat-defined command.`, { ephemeral: true });
                delete all[name];
                ctx.storage.set(STORE_KEY, all);
                commands.remove(name);
                return cctx.reply(`Command '${name}' removed.`);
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
                const result = await compileExpression(source)(bot, undefined, ev);
                const printed = typeof result === 'string' ? result : inspect(result, { depth: 2, maxArrayLength: 25 });
                await ev.reply({ text: truncate(printed, 1500), blocks: [code(truncate(printed, 1500), 'js')] });
            } catch (err) {
                await ev.reply(`Eval error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`.slice(0, 800));
            }
        });
    },
});

/** Accept raw ids, Discord mentions (<@123>), and @names. */
function parseUserToken(token: string): string {
    const mention = token.match(/^<@!?(\d+)>$/);
    if (mention) return mention[1];
    return token.startsWith('@') ? token.slice(1).toLowerCase() : token;
}

function truncate(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}…` : value;
}
