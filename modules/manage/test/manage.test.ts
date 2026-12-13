import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot, renderBlocksToText, type ChatUser } from '@dabbot/core';
import { CommandService } from '@dabbot/commands';
import { TestEndpoint, settle } from '@dabbot/testkit';
import manage from '@dabbot/module-manage';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;

const owner: ChatUser = { id: 'owner-id', name: 'dab' };

async function makeBot(): Promise<void> {
    bot = new Bot({
        storageDir: dir,
        logLevel: 'error',
        owners: [
            { endpoint: 'test', userId: 'owner-id' },
            { endpoint: 'tg', userId: 'owner-id' },
        ],
    });
    // Same order as apps/bot: commands are installed before init() opens storage.
    CommandService.install(bot, { helpCommand: false });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    await endpoint.connect();
    await bot.loadModule(manage);
}

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-manage-'));
    await makeBot();
});

afterEach(async () => {
    await bot.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('eval REPL', () => {
    it('evaluates expressions for level 3 users', async () => {
        const ev = endpoint.message('?? 1 + 2', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toBe('3');
    });

    it('can reach the real bot object', async () => {
        const ev = endpoint.message('?? bot.moduleNames', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toContain('manage');
    });

    it('supports statements with explicit return', async () => {
        const ev = endpoint.message('?? const x = 21; return x * 2;', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toBe('42');
    });

    it('is silent for everyone else', async () => {
        const ev = endpoint.message('?? 1 + 2', { user: endpoint.user('rando') });
        await settle();
        expect(ev.replies).toHaveLength(0);
    });

    it('reports eval errors', async () => {
        const ev = endpoint.message('?? undefinedVariable.boom', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/Eval error/);
    });

    it('editing the eval line updates the original answer in place', async () => {
        const original = endpoint.message('?? 1 + 2', { user: owner });
        await settle();
        expect(original.replies[0]?.content.text).toBe('3');

        const edited = endpoint.editMessage(original, '?? 1 + 20');
        await settle();
        expect(original.replies[0]?.edits[0]?.text).toBe('21');
        expect(edited.replies).toHaveLength(0);
    });
});

describe('dynamic commands', () => {
    it('addcmd defines a working, persisted command', async () => {
        endpoint.message('!addcmd greet ctx.reply("hi " + ctx.user.name)', { user: owner });
        await settle();

        const ev = endpoint.message('!greet', { user: endpoint.user('alice') });
        await settle();
        expect(ev.replies[0]?.content.text).toBe('hi alice');

        // Survives a restart: rebuild the bot over the same storage dir.
        await bot.shutdown();
        await makeBot();
        const ev2 = endpoint.message('!greet', { user: endpoint.user('bob') });
        await settle();
        expect(ev2.replies[0]?.content.text).toBe('hi bob');
    });

    it('replies with the value of a bare expression', async () => {
        endpoint.message('!addcmd hello "hello"', { user: owner });
        endpoint.message('!addcmd who "hi " + ctx.user.name', { user: owner });
        endpoint.message('!addcmd both const n = 2; return n * 21;', { user: owner });
        await settle();

        const alice = endpoint.user('alice');
        const a = endpoint.message('!hello', { user: alice });
        const b = endpoint.message('!who', { user: alice });
        const c = endpoint.message('!both', { user: alice });
        await settle();
        expect(a.replies.map((r) => r.content.text)).toEqual(['hello']);
        expect(b.replies.map((r) => r.content.text)).toEqual(['hi alice']);
        expect(c.replies.map((r) => r.content.text)).toEqual(['42']);
    });

    it('addcmd binds named, typed parameters as variables', async () => {
        const added = endpoint.message('!addcmd greet(name, times:int=2, mood:happy|sad?, ...note?) => `${name} x${times} ${mood ?? "-"} ${note ?? "-"}`', { user: owner });
        endpoint.message('!addcmd banner(start-amount:number) startAmount * 2 + ctx.options["start-amount"]', { user: owner });
        await settle();
        expect(added.replies[0]?.content.text).toBe("Command 'greet(name, times:int=2, mood:happy|sad?, ...note?)' added.");

        const alice = endpoint.user('alice');
        const a = endpoint.message('!greet bob', { user: alice });
        const b = endpoint.message('!greet bob 3 sad see you later', { user: alice });
        const c = endpoint.message('!greet bob three', { user: alice });
        const d = endpoint.message('!greet', { user: alice });
        const e = endpoint.message('!banner 5', { user: alice });
        await settle();
        expect(a.replies[0]?.content.text).toBe('bob x2 - -');
        expect(b.replies[0]?.content.text).toBe('bob x3 sad see you later');
        expect(c.replies[0]?.content.text).toMatch(/must be an integer/);
        expect(d.replies[0]?.content.text).toMatch(/Missing required argument <name>/);
        expect(e.replies[0]?.content.text).toBe('15');

        // Parameters survive a restart, and showcmd prints the definition back.
        await bot.shutdown();
        await makeBot();
        const again = endpoint.message('!greet bob', { user: alice });
        const shown = endpoint.message('!showcmd greet', { user: owner });
        await settle();
        expect(again.replies[0]?.content.text).toBe('bob x2 - -');
        expect(shown.replies[0]?.content.text).toContain('greet(name, times:int=2, mood:happy|sad?, ...note?) `${name}');
    });

    it('ui buttons and menus run commands as whoever presses them', async () => {
        endpoint.message('!addcmd roll(sides:int=6) => [ui.heading("d" + sides), "rolled by " + ctx.user.name, ui.button("d20", "roll 20"), ui.select("roll", ["4", "8"], "Sides")]', { user: owner });
        endpoint.message('!addcmd secret(x?) "nope"', { user: owner });
        await settle();

        const first = endpoint.message('!roll', { user: endpoint.user('alice') });
        await settle();
        const sent = first.replies[0]?.content;
        expect(sent?.blocks).toEqual([
            { type: 'heading', text: 'd6' },
            { type: 'text', text: 'rolled by alice' },
            {
                type: 'actions',
                elements: [
                    { type: 'button', label: 'd20', payload: 'cmd:roll 20', fallback: '!roll 20' },
                    {
                        type: 'select',
                        payload: 'cmd:roll',
                        placeholder: 'Sides',
                        fallback: '!roll <choice>',
                        options: [
                            { label: '4', value: '4' },
                            { label: '8', value: '8' },
                        ],
                    },
                ],
            },
        ]);
        // What a text-only endpoint such as IRC would print.
        expect(renderBlocksToText(sent!)).toEqual(['== d6 ==', 'rolled by alice', 'd20: type !roll 20', 'Sides: 4 | 8 (type !roll <choice>)']);

        const bob = endpoint.user('bob');
        const pressed = endpoint.press('cmd:roll 20', { user: bob });
        const picked = endpoint.select('cmd:roll', ['8'], { user: bob });
        const bad = endpoint.select('cmd:roll', ['lots'], { user: bob });
        const denied = endpoint.press('cmd:addcmd x 1', { user: bob });
        await settle();
        expect(pressed.replies[0]?.content.blocks?.slice(0, 2)).toEqual([
            { type: 'heading', text: 'd20' },
            { type: 'text', text: 'rolled by bob' },
        ]);
        expect(picked.replies[0]?.content.blocks?.[0]).toEqual({ type: 'heading', text: 'd8' });
        expect(bad.replies[0]?.content.text).toMatch(/must be an integer/);
        expect(denied.replies[0]?.content.text).toMatch(/requires level 3/);
    });

    it('update controls replace the message they sit on', async () => {
        endpoint.message('!addcmd count(n:int=0) => [ui.text("count " + n), ui.button("+1", "count " + (n + 1), { update: true })]', { user: owner });
        await settle();

        const first = endpoint.message('!count', { user: endpoint.user('alice') });
        await settle();
        const actions = first.replies[0]?.content.blocks?.[1];
        expect(actions).toMatchObject({ elements: [{ payload: 'upd:count 1', fallback: '!count 1' }] });

        const pressed = endpoint.press('upd:count 1', { user: endpoint.user('bob') });
        const invalid = endpoint.press('upd:count x', { user: endpoint.user('bob') });
        await settle();
        expect(pressed.replies).toHaveLength(0);
        expect(pressed.hostEdits[0]?.blocks?.[0]).toEqual({ type: 'text', text: 'count 1' });
        // Errors stay private instead of overwriting the shared message.
        expect(invalid.hostEdits).toHaveLength(0);
        expect(invalid.replies[0]?.content.text).toMatch(/must be an integer/);
    });

    it('live messages update in place and can be refreshed from outside', async () => {
        endpoint.message('!addcmd board(title) => ctx.live("board", title + " " + (globalThis.__n = (globalThis.__n ?? 0) + 1), { every: 30 })', { user: owner });
        await settle();
        (globalThis as { __n?: number }).__n = 0;

        const alice = endpoint.user('alice');
        const first = endpoint.message('!board Scores', { user: alice });
        await settle();
        expect(first.replies).toHaveLength(0);
        expect(endpoint.sent.map((m) => m.content.text)).toEqual(['Scores 1']);
        const record = bot.live.get('board')!;
        expect(record).toMatchObject({ targets: [{ endpointId: 'test', channelId: 'c1' }], every: 30 });
        const firstId = record.targets[0].messageId;

        // Running it again edits the same message rather than posting another.
        endpoint.message('!board Scores', { user: alice });
        await settle();
        expect(endpoint.sent).toHaveLength(1);
        expect(endpoint.refEdits.at(-1)).toMatchObject({ messageId: firstId, content: { text: 'Scores 2' } });

        // Out of band: re-run the stored command, or push content straight in.
        expect(await bot.live.refresh('board')).toBe(true);
        await settle();
        expect(endpoint.refEdits.at(-1)?.content.text).toBe('Scores 3');
        expect(await bot.live.refresh('board')).toBe(false); // rate limited
        await bot.live.update('board', 'pushed');
        expect(endpoint.refEdits.at(-1)?.content.text).toBe('pushed');

        // Survives a restart; a deleted message is replaced by a fresh one.
        await bot.shutdown();
        await makeBot();
        endpoint.gone.add(firstId);
        await bot.live.update('board', 'after restart');
        expect(endpoint.sent.map((m) => m.content.text)).toEqual(['after restart']);
        expect(bot.live.get('board')?.targets[0].messageId).not.toBe(firstId);

        const removed = endpoint.message('!dellive board', { user: owner });
        await settle();
        expect(removed.replies[0]?.content.text).toBe("Live message 'board' removed.");
        expect(bot.live.keys()).toEqual([]);
        expect(await bot.live.update('board', 'x')).toBe(false);
    });

    it('delcmd removes the live messages its command was keeping fresh', async () => {
        endpoint.message('!addcmd clock ctx.live("clock", "tick", { every: 30 })', { user: owner });
        endpoint.message('!addcmd other ctx.live("other", "stay")', { user: owner });
        await settle();
        endpoint.message('!clock', { user: owner });
        endpoint.message('!other', { user: owner });
        await settle();
        expect(bot.live.keys().sort()).toEqual(['clock', 'other']);
        const clockId = bot.live.get('clock')!.targets[0].messageId;

        const removed = endpoint.message('!delcmd clock', { user: owner });
        await settle();
        expect(removed.replies[0]?.content.text).toBe("Command 'clock' removed. Live messages removed: clock.");
        expect(bot.live.keys()).toEqual(['other']);
        expect(endpoint.refDeletes).toContainEqual(expect.objectContaining({ messageId: clockId }));

        const plain = endpoint.message('!addcmd tmp2 "x"', { user: owner });
        await settle();
        const gone = endpoint.message('!delcmd tmp2', { user: owner });
        await settle();
        expect(plain.replies).toHaveLength(1);
        expect(gone.replies[0]?.content.text).toBe("Command 'tmp2' removed.");
    });

    it('mirrors a live message across endpoints and keeps every copy in sync', async () => {
        const tg = new TestEndpoint({ id: 'tg', platform: 'telegram', commandPrefix: '/' });
        bot.addEndpoint(tg);
        await tg.connect();
        endpoint.message('!addcmd tally(n:int=0) => ctx.live("tally", [ui.text("tally " + n), ui.button("+1", "tally " + (n + 1), { update: true })])', { user: owner });
        await settle();

        endpoint.message('!tally', { user: owner });
        await settle();
        const none = tg.message('/mirror nope', { user: owner, channel: tg.channel('chat9') });
        const denied = tg.message('/mirror tally', { user: tg.user('rando'), channel: tg.channel('chat9') });
        tg.message('/mirror tally', { user: owner, channel: tg.channel('chat9') });
        await settle();
        expect(none.replies[0]?.content.text).toMatch(/No live message 'nope'/);
        expect(denied.replies[0]?.content.text).toMatch(/requires level 3/);
        expect(tg.sent).toHaveLength(1);
        expect(tg.sent[0]).toMatchObject({ channelId: 'chat9', content: { blocks: [{ type: 'text', text: 'tally 0' }, { type: 'actions' }] } });
        const [discordCopy, telegramCopy] = bot.live.get('tally')!.targets;
        expect(telegramCopy).toMatchObject({ endpointId: 'tg', channelId: 'chat9' });

        // Someone presses +1 on the Telegram copy: both copies change, nothing new is posted.
        tg.press('upd:tally 1', { user: tg.user('bob'), channel: tg.channel('chat9'), message: tg.messageRef('chat9', telegramCopy.messageId) });
        await settle();
        const text = (e: TestEndpoint): unknown => e.refEdits.at(-1)?.content.blocks?.[0];
        expect(text(endpoint)).toEqual({ type: 'text', text: 'tally 1' });
        expect(text(tg)).toEqual({ type: 'text', text: 'tally 1' });
        expect(endpoint.refEdits.at(-1)?.messageId).toBe(discordCopy.messageId);
        expect(tg.refEdits.at(-1)?.messageId).toBe(telegramCopy.messageId);
        expect(endpoint.sent).toHaveLength(1);
        expect(tg.sent).toHaveLength(1);

        // A copy that was offline for an update catches up when its endpoint reconnects.
        await tg.disconnect();
        await bot.live.update('tally', 'while away');
        expect(tg.refEdits.at(-1)?.content.text).not.toBe('while away');
        expect(endpoint.refEdits.at(-1)?.content.text).toBe('while away');
        expect(bot.live.get('tally')?.targets[1].stale).toBe(true);
        await tg.connect();
        await settle();
        expect(tg.refEdits.at(-1)?.content.text).toBe('while away');
        expect(bot.live.get('tally')?.targets[1].stale).toBeUndefined();

        // Dropping one copy leaves the other live.
        tg.message('/unmirror tally', { user: owner, channel: tg.channel('chat9') });
        await settle();
        expect(tg.refDeletes).toEqual([{ channelId: 'chat9', messageId: telegramCopy.messageId }]);
        expect(bot.live.get('tally')?.targets).toHaveLength(1);
    });

    it('addcmd rejects bad parameter lists', async () => {
        const cases = [
            '!addcmd a(ctx) 1',
            '!addcmd a2(ui) 1',
            '!addcmd b(x, x) 1',
            '!addcmd c(...x, y) 1',
            '!addcmd d(x?, y) 1',
            '!addcmd e(x:wat) 1',
            '!addcmd f(x:int=abc) 1',
            '!addcmd g(x 1',
        ].map((text) => endpoint.message(text, { user: owner }));
        const paren = endpoint.message('!addcmd h (1 + 2) * 3', { user: owner });
        await settle();
        for (const ev of cases) expect(ev.replies[0]?.content.text).not.toMatch(/added/);
        expect(paren.replies[0]?.content.text).toBe("Command 'h' added.");
        const h = endpoint.message('!h', { user: owner });
        await settle();
        expect(h.replies[0]?.content.text).toBe('9');
    });

    it('importcmds loads commands from an attached file, with typed args', async () => {
        const file = {
            commands: {
                hi: { name: 'hi', code: '"hello"', minLevel: 1 },
                add: {
                    name: 'add',
                    code: 'ctx.options.a + ctx.options.b',
                    minLevel: 1,
                    args: [
                        { name: 'a', type: 'number', required: true },
                        { name: 'b', type: 'number', required: true },
                    ],
                },
                grant: { name: 'grant', code: '"hijacked"', minLevel: 1 },
                broken: { name: 'broken', code: 'not js (', minLevel: 1 },
            },
        };
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(file)));
        try {
            const attachments = [{ url: 'https://files.example/cmds.json', kind: 'file' as const }];
            const imp = endpoint.message('!importcmds', { user: owner, attachments });
            await settle();
            const report = imp.replies[0]?.content.text ?? '';
            expect(report).toContain('Imported 2: hi, add');
            expect(report).toContain('Skipped 1 (already exist): grant');
            expect(report).toContain('Invalid 1: broken');

            const sum = endpoint.message('!add 2 40', { user: endpoint.user('alice') });
            await settle();
            expect(sum.replies[0]?.content.text).toBe('42');

            // Re-importing skips existing commands unless asked to replace them.
            file.commands.hi.code = '"hello again"';
            const again = endpoint.message('!importcmds replace', { user: owner, attachments });
            await settle();
            expect(again.replies[0]?.content.text).toContain('Imported 2: hi, add');
            const hi = endpoint.message('!hi', { user: owner });
            await settle();
            expect(hi.replies[0]?.content.text).toBe('hello again');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('importcmds requires level 3 and an attachment', async () => {
        const rando = endpoint.message('!importcmds', { user: endpoint.user('rando') });
        const bare = endpoint.message('!importcmds', { user: owner });
        await settle();
        expect(rando.replies[0]?.content.text).toMatch(/requires level 3/);
        expect(bare.replies[0]?.content.text).toMatch(/attached/);
    });

    it('rejects syntax errors without storing them', async () => {
        const ev = endpoint.message('!addcmd broken this is not js (', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/Syntax error/);

        const ev2 = endpoint.message('!broken', { user: owner });
        await settle();
        expect(ev2.replies).toHaveLength(0);
    });

    it('delcmd removes the command', async () => {
        endpoint.message('!addcmd tmp ctx.reply("x")', { user: owner });
        await settle();
        endpoint.message('!delcmd tmp', { user: owner });
        await settle();

        const ev = endpoint.message('!tmp', { user: owner });
        await settle();
        expect(ev.replies).toHaveLength(0);
    });

    it('requires level 3', async () => {
        const ev = endpoint.message('!addcmd nope ctx.reply("x")', { user: endpoint.user('rando') });
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/requires level 3/);
    });
});

describe('auth commands', () => {
    it('grant/revoke round trip, including admins adding admins', async () => {
        endpoint.message('!grant alice-id 3', { user: owner });
        await settle();
        expect(bot.auth.levelFor('test', { id: 'alice-id', name: 'alice' })).toBe(3);

        // alice (level 3 via grant) can grant level 2 to bob
        endpoint.message('!grant bob-id 2', { user: { id: 'alice-id', name: 'alice' } });
        await settle();
        expect(bot.auth.levelFor('test', { id: 'bob-id', name: 'bob' })).toBe(2);

        endpoint.message('!revoke bob-id', { user: owner });
        await settle();
        expect(bot.auth.levelFor('test', { id: 'bob-id', name: 'bob' })).toBe(1);
    });

    it('parses Discord-style mentions', async () => {
        endpoint.message('!grant <@12345> 2', { user: owner });
        await settle();
        expect(bot.auth.levelFor('test', { id: '12345', name: 'whoever' })).toBe(2);
    });

    it('reports grant rule violations to the caller', async () => {
        endpoint.message('!grant alice-id 2', { user: owner });
        await settle();

        const ev = endpoint.message('!grant bob-id 3', { user: { id: 'alice-id', name: 'alice' } });
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/up to 1/);
    });

    it('level reports the caller level', async () => {
        const ev = endpoint.message('!level', { user: owner });
        await settle();
        expect(ev.replies[0]?.content.text).toMatch(/level 3/);
    });
});
