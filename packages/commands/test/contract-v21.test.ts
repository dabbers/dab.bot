import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bot } from '@dabbot/core';
import { CommandService } from '@dabbot/commands';
import { TestEndpoint, settle } from '@dabbot/testkit';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;
let commands: CommandService;

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-v21-'));
    bot = new Bot({ storageDir: dir, logLevel: 'error' });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    commands = CommandService.install(bot, { helpCommand: false });
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('edit propagation', () => {
    it('editing a command message edits the original reply instead of double-posting', async () => {
        commands.add({
            name: 'calc',
            handler: async (ctx) => {
                const [a, op, b] = ctx.argText.split(' ');
                void op;
                await ctx.reply(String(Number(a) + Number(b)));
            },
        });

        const original = endpoint.message('!calc 2 + 2');
        await settle();
        expect(original.replies[0]?.content.text).toBe('4');

        const edited = endpoint.editMessage(original, '!calc 2 + 3');
        await settle();
        // The original reply was edited in place; no new message was sent.
        expect(original.replies[0]?.edits).toEqual([{ text: '5' }]);
        expect(edited.replies).toHaveLength(0);
    });

    it('extra replies on the edited run are sent as new messages', async () => {
        let twice = false;
        commands.add({
            name: 'multi',
            handler: async (ctx) => {
                await ctx.reply('first');
                if (ctx.edited || twice) await ctx.reply('second');
            },
        });

        const original = endpoint.message('!multi');
        await settle();
        expect(original.replies).toHaveLength(1);

        twice = true;
        const edited = endpoint.editMessage(original, '!multi');
        await settle();
        expect(original.replies[0]?.edits).toEqual([{ text: 'first' }]);
        expect(edited.replies.map((r) => r.content.text)).toEqual(['second']);
    });

    it('an edit with no prior reply just sends normally', async () => {
        commands.add({ name: 'late', handler: (ctx) => void ctx.reply('here') });

        // The original was never a command; the edit turns it into one.
        const original = endpoint.message('hello world');
        await settle();
        const edited = endpoint.editMessage(original, '!late');
        await settle();
        expect(edited.replies[0]?.content.text).toBe('here');
    });

    it('edited runs bypass throttling', async () => {
        let runs = 0;
        commands.add({ name: 'slow', throttle: { user: 600 }, handler: () => void runs++ });

        const original = endpoint.message('!slow');
        await settle();
        endpoint.editMessage(original, '!slow again');
        await settle();
        expect(runs).toBe(2);
    });
});

describe('typed args', () => {
    beforeEach(() => {
        commands.add({
            name: 'bet',
            args: [
                { name: 'amount', type: 'integer', required: true },
                { name: 'color', type: 'string', choices: [{ label: 'Red', value: 'red' }, { label: 'Black', value: 'black' }] },
                { name: 'note', rest: true },
            ],
            handler: (ctx) => void ctx.reply(`${ctx.options.amount}|${ctx.options.color ?? '-'}|${ctx.options.note ?? '-'}`),
        });
    });

    it('parses positional text args with coercion and rest capture', async () => {
        const ev = endpoint.message('!bet 50 red on the corner');
        await settle();
        expect(ev.replies[0]?.content.text).toBe('50|red|on the corner');
    });

    it('rejects missing required args with usage', async () => {
        const ev = endpoint.message('!bet');
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/Missing required argument <amount>/);
        expect(ev.replies[0]?.content.text).toMatch(/Usage: !bet <amount> \[color\] \[note\]/);
    });

    it('rejects bad coercions and invalid choices', async () => {
        const notInt = endpoint.message('!bet lots');
        await settle();
        expect(notInt.replies[0]?.content.text).toMatch(/<amount> must be an integer/);

        const badChoice = endpoint.message('!bet 50 green');
        await settle();
        expect(badChoice.replies[0]?.content.text).toMatch(/<color> must be one of: red, black/);
    });

    it('uses structured values from native invocations', async () => {
        const ev = endpoint.command('bet', '', { options: { amount: 25, color: 'black' } });
        await settle();
        expect(ev.replies[0]?.content.text).toBe('25|black|-');
    });

    it('passes arg schemas through native registration', async () => {
        await endpoint.connect();
        await settle();
        const def = endpoint.nativeCommands?.find((d) => d.name === 'bet');
        expect(def?.args?.map((a) => a.name)).toEqual(['amount', 'color', 'note']);
    });
});

describe('SentMessage handles', () => {
    it('reply returns an editable, deletable handle', async () => {
        commands.add({
            name: 'status',
            handler: async (ctx) => {
                const sent = await ctx.reply('working…');
                await sent.edit('done');
                await sent.delete();
            },
        });

        const ev = endpoint.message('!status');
        await settle();
        expect(ev.replies[0]?.content.text).toBe('working…');
        expect(ev.replies[0]?.edits).toEqual([{ text: 'done' }]);
        expect(ev.replies[0]?.deleted).toBe(true);
    });

    it('select interactions carry values', async () => {
        const seen: string[][] = [];
        bot.events.on('interaction', (ev) => {
            if (ev.kind === 'select' && ev.name === 'pick:color') seen.push(ev.values ?? []);
        });

        endpoint.select('pick:color', ['red']);
        await settle();
        expect(seen).toEqual([['red']]);
    });
});
