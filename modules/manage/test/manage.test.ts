import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bot, type ChatUser } from '@dabbot/core';
import { CommandService } from '@dabbot/commands';
import { TestEndpoint, settle } from '@dabbot/testkit';
import manage from '@dabbot/module-manage';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;

const owner: ChatUser = { id: 'owner-id', name: 'dab' };

async function makeBot(): Promise<void> {
    bot = new Bot({ storageDir: dir, logLevel: 'error', owners: [{ endpoint: 'test', userId: 'owner-id' }] });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    CommandService.install(bot, { helpCommand: false });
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
