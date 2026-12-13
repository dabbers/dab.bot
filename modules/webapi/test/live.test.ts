import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bot } from '@dabbot/core';
import { TestEndpoint } from '@dabbot/testkit';
import webapi from '@dabbot/module-webapi';

let bot: Bot;
let dir: string;
let endpoint: TestEndpoint;

async function start(auth?: { username: string; password: string }): Promise<string> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-webapi-'));
    bot = new Bot({ storageDir: dir, logLevel: 'error' });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    await endpoint.connect();
    const port = 20000 + Math.floor(Math.random() * 20000);
    await bot.loadModule(webapi, { options: { port, host: '127.0.0.1', auth } });
    await bot.live.post('board', 'test', 'c1', 'first');
    return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
    await bot.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('webapi /live', () => {
    it('pushes content into a live message when auth is configured', async () => {
        const base = await start({ username: 'u', password: 'p' });
        const authorization = `Basic ${Buffer.from('u:p').toString('base64')}`;

        expect((await fetch(`${base}/live`)).status).toBe(401);
        expect(await (await fetch(`${base}/live`, { headers: { authorization } })).json()).toEqual({ keys: ['board'] });

        const text = await fetch(`${base}/live/board`, { method: 'POST', headers: { authorization }, body: 'now live' });
        expect(text.status).toBe(200);
        expect(endpoint.refEdits.at(-1)?.content).toEqual({ text: 'now live' });

        const json = await fetch(`${base}/live/board`, {
            method: 'POST',
            headers: { authorization, 'content-type': 'application/json' },
            body: JSON.stringify({ blocks: [{ type: 'heading', text: 'Live' }] }),
        });
        expect(json.status).toBe(200);
        expect(endpoint.refEdits.at(-1)?.content.blocks).toEqual([{ type: 'heading', text: 'Live' }]);

        expect((await fetch(`${base}/live/nope`, { method: 'POST', headers: { authorization }, body: 'x' })).status).toBe(404);
        // Nothing can regenerate this one (no command created it), so refresh reports false.
        const refresh = await fetch(`${base}/live/board/refresh`, { method: 'POST', headers: { authorization } });
        expect(await refresh.json()).toEqual({ refreshed: false });
    });

    it('refuses pushed content when the server has no auth', async () => {
        const base = await start();
        const res = await fetch(`${base}/live/board`, { method: 'POST', body: 'spam' });
        expect(res.status).toBe(403);
        expect(endpoint.refEdits).toHaveLength(0);
    });
});
