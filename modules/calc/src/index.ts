import { createRequire } from 'node:module';
import { defineModule } from '@dabbot/core';
import { CommandsKey } from '@dabbot/commands';
import type * as MathParser from '../vendor/mathparser/mathparser_wasm.js';

// The vendored wasm-bindgen Node build is CommonJS and loads its .wasm synchronously.
const { Calculator } = createRequire(import.meta.url)('../vendor/mathparser/mathparser_wasm.js') as typeof MathParser;

export interface CalcOptions {
    /** Command name. Default 'calc'. */
    command?: string;
    /** openexchangerates.org app id. Without it, currency conversions report a missing rate. */
    openExchangeRatesAppId?: string;
    /** How often to refresh currency rates. Default 12. */
    ratesRefreshHours?: number;
}

interface StoredRates {
    base: string;
    rates: Record<string, number>;
    fetchedAt: number;
}

const RATES_KEY = 'rates';
const RATES_URL = 'https://openexchangerates.org/api/latest.json';
const MAX_INPUT = 500;
const MAX_OUTPUT = 400;

const clip = (text: string): string => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT - 1)}…` : text);

/** Calculator with units, currency, and number bases, backed by dabbers/MathParser (Rust -> wasm). */
export default defineModule<CalcOptions>({
    name: 'calc',
    async setup(ctx) {
        const commands = ctx.getService(CommandsKey);
        const name = (ctx.options.command ?? 'calc').toLowerCase();
        const calculator = new Calculator();

        const cached = ctx.storage.get<StoredRates | null>(RATES_KEY, null);
        if (cached) calculator.setRates(cached.base, cached.rates);

        const appId = ctx.options.openExchangeRatesAppId;
        const refreshMs = Math.max(1, ctx.options.ratesRefreshHours ?? 12) * 3_600_000;

        const refreshRates = async (): Promise<void> => {
            if (!appId) return;
            try {
                const res = await fetch(RATES_URL, {
                    headers: { Authorization: `Token ${appId}` },
                    signal: AbortSignal.timeout(15_000),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const body = (await res.json()) as { base?: unknown; rates?: unknown };
                if (typeof body.base !== 'string' || !body.rates || typeof body.rates !== 'object') {
                    throw new Error('unexpected response shape');
                }
                const fresh: StoredRates = {
                    base: body.base,
                    rates: body.rates as Record<string, number>,
                    fetchedAt: Date.now(),
                };
                calculator.setRates(fresh.base, fresh.rates);
                ctx.storage.set(RATES_KEY, fresh);
                ctx.log.info(`currency rates refreshed (${Object.keys(fresh.rates).length} currencies)`);
            } catch (err) {
                // Keep serving the previous rates; a stale rate beats no answer.
                ctx.log.warn('currency rate refresh failed:', err instanceof Error ? err.message : err);
            }
        };

        if (appId) {
            const age = cached ? Date.now() - cached.fetchedAt : Infinity;
            if (age >= refreshMs) void refreshRates();
            ctx.setInterval(() => void refreshRates(), refreshMs);
        }

        commands.add({
            name,
            description: 'Calculate: math, units, currency, number bases',
            args: [
                {
                    name: 'expression',
                    description: 'e.g. sqrt(4) + 10, 60 f to c, 45 gb / 4 hours, 15 usd to eur',
                    type: 'string',
                    required: true,
                    rest: true,
                },
            ],
            handler: (cctx) => {
                const input = String(cctx.options.expression ?? cctx.argText).trim();
                if (input.length > MAX_INPUT) {
                    return cctx.reply(`[calc] Expression too long (max ${MAX_INPUT} characters).`, { ephemeral: true });
                }
                const result = calculator.evaluate(input);
                if (result.ok) return cctx.reply(clip(`[calc] ${result.formatted}`));
                if (result.error.kind === 'MissingRate' && !appId && !cached) {
                    return cctx.reply('[calc] Currency rates are not configured on this bot.', { ephemeral: true });
                }
                return cctx.reply(clip(`[calc] ${result.error.message}`), { ephemeral: true });
            },
        });

        return () => {
            commands.remove(name);
            calculator.free();
        };
    },
});
