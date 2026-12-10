import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot, defineModule } from '@dabbot/core';
import { TestEndpoint, settle } from '@dabbot/testkit';

let dir: string;
let bot: Bot;
let endpoint: TestEndpoint;

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-mod-'));
    bot = new Bot({ storageDir: dir, logLevel: 'error' });
    endpoint = new TestEndpoint();
    bot.addEndpoint(endpoint);
    await bot.init();
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('module lifecycle', () => {
    it('delivers events and stops delivering after unload', async () => {
        const seen: string[] = [];
        await bot.loadModule(
            defineModule({
                name: 'spy',
                setup(ctx) {
                    ctx.onMessage((ev) => void seen.push(ev.text));
                },
            }),
        );

        endpoint.message('one');
        await settle();
        expect(seen).toEqual(['one']);

        await bot.unloadModule('spy');
        endpoint.message('two');
        await settle();
        expect(seen).toEqual(['one']);
    });

    it('runs the returned cleanup and tracked disposers on unload', async () => {
        const order: string[] = [];
        await bot.loadModule(
            defineModule({
                name: 'cleaner',
                setup(ctx) {
                    ctx.onDispose(() => void order.push('disposer'));
                    return () => void order.push('cleanup');
                },
            }),
        );
        await bot.unloadModule('cleaner');
        expect(order).toEqual(['cleanup', 'disposer']);
    });

    it('boxes handler errors so one bad module cannot break dispatch', async () => {
        const seen: string[] = [];
        await bot.loadModule(
            defineModule({
                name: 'bad',
                setup(ctx) {
                    ctx.onMessage(() => {
                        throw new Error('boom');
                    });
                },
            }),
        );
        await bot.loadModule(
            defineModule({
                name: 'good',
                setup(ctx) {
                    ctx.onMessage((ev) => void seen.push(ev.text));
                },
            }),
        );

        endpoint.message('still works');
        await settle();
        expect(seen).toEqual(['still works']);
    });

    it('scopes a module to specific endpoints', async () => {
        const other = new TestEndpoint({ id: 'other' });
        bot.addEndpoint(other);

        const seen: string[] = [];
        await bot.loadModule(
            defineModule({
                name: 'scoped',
                setup(ctx) {
                    ctx.onMessage((ev) => void seen.push(`${ev.endpoint.id}:${ev.text}`));
                },
            }),
            { endpoints: ['other'] },
        );

        endpoint.message('nope');
        other.message('yep');
        await settle();
        expect(seen).toEqual(['other:yep']);
    });

    it('clears intervals on unload', async () => {
        vi.useFakeTimers();
        let ticks = 0;
        await bot.loadModule(
            defineModule({
                name: 'ticker',
                setup(ctx) {
                    ctx.setInterval(() => void ticks++, 100);
                },
            }),
        );
        vi.advanceTimersByTime(250);
        expect(ticks).toBe(2);

        await bot.unloadModule('ticker');
        vi.advanceTimersByTime(500);
        expect(ticks).toBe(2);
        vi.useRealTimers();
    });

    it('rejects duplicate loads and unknown unloads', async () => {
        const mod = defineModule({ name: 'dup', setup() {} });
        await bot.loadModule(mod);
        await expect(bot.loadModule(mod)).rejects.toThrow(/already loaded/);
        await expect(bot.unloadModule('nope')).rejects.toThrow(/not loaded/);
    });
});
