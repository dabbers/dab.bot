import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot } from '@dabbot/core';
import { CommandService } from '@dabbot/commands';
import { TestEndpoint, settle } from '@dabbot/testkit';
import calc, { type CalcOptions } from '@dabbot/module-calc';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;

async function makeBot(options: CalcOptions = {}): Promise<void> {
    bot = new Bot({ storageDir: dir, logLevel: 'error', owners: [] });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
    CommandService.install(bot, { helpCommand: false });
    await bot.loadModule(calc, { options });
}

async function run(text: string): Promise<string | undefined> {
    const ev = endpoint.message(text);
    await settle();
    return ev.replies[0]?.content.text;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-calc-'));
});

afterEach(async () => {
    vi.unstubAllGlobals();
    await bot.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('calc', () => {
    it('evaluates arithmetic and functions', async () => {
        await makeBot();
        expect(await run('!calc sqrt(4) + 10')).toBe('[calc] Sqrt(4) + 10 = 12');
    });

    it('converts units and bases', async () => {
        await makeBot();
        expect(await run('!calc 45 gigabytes / 4 hours')).toBe('[calc] 45 Gigabytes / 4 Hours = 11.25 GB/hr');
        expect(await run('!calc 1024gb')).toBe('[calc] 1024 Gigabytes = 1 Terabyte');
        expect(await run('!calc "a" to binary')).toBe('[calc] ("a") to binary = 0b01100001');
    });

    it('reports errors instead of throwing', async () => {
        await makeBot();
        const reply = await run('!calc 1 +');
        expect(reply).toMatch(/^\[calc\] /);
        expect(reply).not.toContain('=');
    });

    it('replies with usage when the expression is missing', async () => {
        await makeBot();
        expect(await run('!calc')).toContain('Usage');
    });

    it('rejects oversized input', async () => {
        await makeBot();
        expect(await run(`!calc ${'1+'.repeat(300)}1`)).toContain('too long');
    });

    it('works as a native command', async () => {
        await makeBot();
        const ev = endpoint.command('calc', '', { options: { expression: '2 ^ 10' } });
        await settle();
        expect(ev.replies[0]?.content.text).toContain('= 1024');
    });

    it('updates the reply in place when the message is edited', async () => {
        await makeBot();
        const original = endpoint.message('!calc 1 + 2');
        await settle();
        endpoint.editMessage(original, '!calc 1 + 20');
        await settle();
        expect(original.replies).toHaveLength(1);
        expect(original.replies[0]?.edits.at(-1)?.text).toBe('[calc] 1 + 20 = 21');
    });

    it('explains that currency is unconfigured without an app id', async () => {
        await makeBot();
        expect(await run('!calc 15 usd to eur')).toContain('not configured');
    });

    it('fetches, applies, and caches currency rates', async () => {
        const fetchMock = vi.fn(async () => Response.json({ base: 'USD', rates: { EUR: 0.92, GBP: 0.8 } }));
        vi.stubGlobal('fetch', fetchMock);
        await makeBot({ openExchangeRatesAppId: 'test-app-id' });
        await settle();

        expect(fetchMock).toHaveBeenCalledOnce();
        expect(await run('!calc 15 usd to eur')).toBe('[calc] (15 United States Dollars) to EUR = 13.8 Euros');

        // A restart inside the refresh window reuses the cached rates without fetching.
        await bot.shutdown();
        await makeBot({ openExchangeRatesAppId: 'test-app-id' });
        await settle();
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(await run('!calc 15 usd to eur')).toContain('13.8 Euros');
    });

    it('keeps working when the rate fetch fails', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
        await makeBot({ openExchangeRatesAppId: 'test-app-id' });
        await settle();
        expect(await run('!calc 2 + 2')).toBe('[calc] 2 + 2 = 4');
    });
});
