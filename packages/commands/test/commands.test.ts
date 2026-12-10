import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bot } from '@dabbot/core';
import { CommandService, CommandsKey } from '@dabbot/commands';
import { TestEndpoint, settle } from '@dabbot/testkit';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;
let commands: CommandService;

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-cmd-'));
    bot = new Bot({
        storageDir: dir,
        logLevel: 'error',
        owners: [{ endpoint: 'test', userId: 'owner-id' }],
    });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    commands = CommandService.install(bot, { helpCommand: false });
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('routing', () => {
    it('dispatches prefixed text commands with args', async () => {
        let got: string[] | null = null;
        commands.add({ name: 'echo', handler: (ctx) => void (got = ctx.args) });

        endpoint.message('!echo hello world');
        await settle();
        expect(got).toEqual(['hello', 'world']);
    });

    it('dispatches addressed messages without a prefix ("@bot cmd")', async () => {
        const replies: string[] = [];
        commands.add({ name: 'hi', handler: (ctx) => ctx.reply('hey') });

        const ev = endpoint.message('TestBot: hi', { addressedText: 'hi' });
        await settle();
        replies.push(...ev.replies.map((r) => r.content.text ?? ''));
        expect(replies).toEqual(['hey']);
    });

    it('tolerates addressing plus prefix ("@bot !cmd")', async () => {
        let ran = false;
        commands.add({ name: 'ping', handler: () => void (ran = true) });

        endpoint.message('TestBot: !ping', { addressedText: '!ping' });
        await settle();
        expect(ran).toBe(true);
    });

    it('treats DMs as addressed (no prefix needed)', async () => {
        let ran = false;
        commands.add({ name: 'ping', handler: () => void (ran = true) });

        endpoint.message('ping', { dm: true });
        await settle();
        expect(ran).toBe(true);
    });

    it('dispatches native command interactions', async () => {
        let got = '';
        commands.add({ name: 'say', handler: (ctx) => void (got = ctx.argText) });

        endpoint.command('say', 'hello there');
        await settle();
        expect(got).toBe('hello there');
    });

    it('ignores unknown commands', async () => {
        let ran = false;
        commands.add({ name: 'real', handler: () => void (ran = true) });

        endpoint.message('!fake');
        await settle();
        expect(ran).toBe(false);
    });

    it('respects endpoint restrictions', async () => {
        const other = new TestEndpoint({ id: 'other' });
        bot.addEndpoint(other);
        let count = 0;
        commands.add({ name: 'here', endpoints: ['other'], handler: () => void count++ });

        endpoint.message('!here');
        other.message('!here');
        await settle();
        expect(count).toBe(1);
    });
});

describe('auth', () => {
    it('blocks commands above the user level with an explanation', async () => {
        let ran = false;
        commands.add({ name: 'admin', minLevel: 3, handler: () => void (ran = true) });

        const ev = endpoint.message('!admin', { user: endpoint.user('rando') });
        await settle();
        expect(ran).toBe(false);
        expect(ev.replies[0]?.content.text).toMatch(/requires level 3/);
    });

    it('owners pass level checks; ctx.level is populated', async () => {
        let level = 0;
        commands.add({ name: 'admin', minLevel: 3, handler: (ctx) => void (level = ctx.level) });

        endpoint.message('!admin', { user: { id: 'owner-id', name: 'dab' } });
        await settle();
        expect(level).toBe(3);
    });

    it('dynamic grants take effect immediately', async () => {
        let ran = false;
        commands.add({ name: 'trusted', minLevel: 2, handler: () => void (ran = true) });

        const alice = endpoint.user('alice');
        bot.auth.grant('test', alice.id, 2, { user: { id: 'owner-id', name: 'dab' }, level: 3, isOwner: true });
        endpoint.message('!trusted', { user: alice });
        await settle();
        expect(ran).toBe(true);
    });
});

describe('throttling', () => {
    it('throttles per user by stable id, not object identity', async () => {
        let count = 0;
        commands.add({ name: 'spam', throttle: { user: 60 }, handler: () => void count++ });

        // Two separate user objects with the same id — the old bot's broken case.
        endpoint.message('!spam', { user: { id: 'alice', name: 'alice' } });
        await settle();
        endpoint.message('!spam', { user: { id: 'alice', name: 'Alice Renamed' } });
        await settle();
        expect(count).toBe(1);

        // A different user is unaffected.
        endpoint.message('!spam', { user: { id: 'bob', name: 'bob' } });
        await settle();
        expect(count).toBe(2);
    });

    it('throttles per channel', async () => {
        let count = 0;
        commands.add({ name: 'chan', throttle: { channel: 60 }, handler: () => void count++ });

        endpoint.message('!chan', { user: endpoint.user('a'), channel: endpoint.channel('c1') });
        await settle();
        endpoint.message('!chan', { user: endpoint.user('b'), channel: endpoint.channel('c1') });
        await settle();
        endpoint.message('!chan', { user: endpoint.user('c'), channel: endpoint.channel('c2') });
        await settle();
        expect(count).toBe(2);
    });
});

describe('reliability', () => {
    it('boxes handler errors and tells admins the detail', async () => {
        commands.add({
            name: 'broken',
            handler: () => {
                throw new Error('kaboom');
            },
        });

        const adminEv = endpoint.message('!broken', { user: { id: 'owner-id', name: 'dab' } });
        const userEv = endpoint.message('!broken', { user: endpoint.user('rando2') });
        await settle();
        expect(adminEv.replies[0]?.content.text).toMatch(/kaboom/);
        expect(userEv.replies[0]?.content.text).not.toMatch(/kaboom/);
    });

    it('syncs native commands on endpoint connect', async () => {
        commands.add({ name: 'visible', description: 'a command', handler: () => undefined });
        commands.add({ name: 'secret', hidden: true, handler: () => undefined });
        commands.add({ name: 'Bad Name!', handler: () => undefined });

        await endpoint.connect();
        await settle();
        expect(endpoint.nativeCommands?.map((d) => d.name)).toEqual(['visible']);
    });

    it('is available as a bot service', () => {
        expect(bot.getService(CommandsKey)).toBe(commands);
    });
});
