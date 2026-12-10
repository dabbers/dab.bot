import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bot } from '@dabbot/core';
import { TestEndpoint, settle } from '@dabbot/testkit';
import sed from '@dabbot/module-sed';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-sed-'));
    bot = new Bot({ storageDir: dir, logLevel: 'error' });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    await bot.loadModule(sed);
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('sed', () => {
    it('corrects the most recent matching message', async () => {
        endpoint.message('I love writing tipos', { user: endpoint.user('alice') });
        endpoint.message('unrelated chatter', { user: endpoint.user('bob') });
        await settle();

        const ev = endpoint.message('s/tipos/typos/', { user: endpoint.user('alice') });
        await settle();
        expect(ev.replies[0]?.content.text).toBe('<alice> I love writing typos');
    });

    it('supports alternate delimiters and flags', async () => {
        endpoint.message('aaa bbb AAA');
        await settle();

        const ev = endpoint.message('s#a#x#gi');
        await settle();
        expect(ev.replies[0]?.content.text).toBe('<u1> xxx bbb xxx');
    });

    it('keeps history per channel', async () => {
        endpoint.message('only in c1', { channel: endpoint.channel('c1') });
        await settle();

        const miss = endpoint.message('s/only/never/', { channel: endpoint.channel('c2') });
        await settle();
        expect(miss.replies).toHaveLength(0);
    });

    it('stays quiet when nothing matches', async () => {
        endpoint.message('hello world');
        await settle();

        const ev = endpoint.message('s/zzz/yyy/');
        await settle();
        expect(ev.replies).toHaveLength(0);
    });
});
