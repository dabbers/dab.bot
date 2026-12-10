import type { Bot } from './bot';
import { Endpoint } from './endpoint';
import type { Logger } from './logger';
import type { ServiceKey } from './services';
import type { JsonStore } from './storage';
import type { BotEventMap, InteractionEvent, MessageEvent } from './types';

export type ModuleCleanup = () => void | Promise<void>;

export interface BotModule<TOptions = unknown> {
    name: string;
    /** May return a cleanup function, run on unload before tracked resources are released. */
    setup(ctx: ModuleContext<TOptions>): void | ModuleCleanup | Promise<void | ModuleCleanup>;
}

export function defineModule<TOptions = unknown>(mod: BotModule<TOptions>): BotModule<TOptions> {
    return mod;
}

export interface ModuleConfigEntry {
    name: string;
    options?: unknown;
    /** Restrict the module's event subscriptions to these endpoint ids. */
    endpoints?: string[];
}

/**
 * Everything a module touches goes through this context, so unloading a module
 * is a clean teardown: listeners detach, timers clear, cleanups run — no
 * Proxy tricks, no require-cache surgery.
 */
export class ModuleContext<TOptions = unknown> {
    readonly log: Logger;
    /** Namespaced persistent store, opened by the host before setup runs. */
    storage!: JsonStore;

    private readonly cleanups: Array<() => void | Promise<void>> = [];
    private disposed = false;

    constructor(
        readonly bot: Bot,
        readonly moduleName: string,
        readonly options: TOptions,
        readonly endpoints?: readonly string[],
    ) {
        this.log = bot.log.child(`mod:${moduleName}`);
    }

    /** Subscribe to a bot event. Handler errors are boxed; endpoint scoping is applied. */
    on<K extends keyof BotEventMap & string>(event: K, handler: (...args: BotEventMap[K]) => void | Promise<void>): void {
        const wrapped = (...args: BotEventMap[K]): void => {
            const first = args[0] as unknown;
            const endpoint = first instanceof Endpoint ? first : (first as { endpoint?: Endpoint } | undefined)?.endpoint;
            if (endpoint && this.endpoints && !this.endpoints.includes(endpoint.id)) return;
            try {
                const result = handler(...args);
                if (result instanceof Promise) {
                    result.catch((err) => this.log.error(`unhandled error in '${event}' handler:`, err));
                }
            } catch (err) {
                this.log.error(`unhandled error in '${event}' handler:`, err);
            }
        };
        this.bot.events.on(event, wrapped);
        this.cleanups.push(() => {
            this.bot.events.off(event, wrapped);
        });
    }

    onMessage(handler: (event: MessageEvent) => void | Promise<void>): void {
        this.on('message', handler);
    }

    onInteraction(handler: (event: InteractionEvent) => void | Promise<void>): void {
        this.on('interaction', handler);
    }

    setInterval(fn: () => void | Promise<void>, ms: number): void {
        const timer = setInterval(() => {
            try {
                const result = fn();
                if (result instanceof Promise) result.catch((err) => this.log.error('interval error:', err));
            } catch (err) {
                this.log.error('interval error:', err);
            }
        }, ms);
        timer.unref?.();
        this.cleanups.push(() => clearInterval(timer));
    }

    setTimeout(fn: () => void | Promise<void>, ms: number): void {
        const timer = setTimeout(() => {
            try {
                const result = fn();
                if (result instanceof Promise) result.catch((err) => this.log.error('timeout error:', err));
            } catch (err) {
                this.log.error('timeout error:', err);
            }
        }, ms);
        this.cleanups.push(() => clearTimeout(timer));
    }

    /** Register extra cleanup to run on unload. */
    onDispose(fn: () => void | Promise<void>): void {
        this.cleanups.push(fn);
    }

    getService<T>(key: ServiceKey<T>): T {
        return this.bot.getService(key);
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        for (const cleanup of [...this.cleanups].reverse()) {
            try {
                await cleanup();
            } catch (err) {
                this.log.error('error during module cleanup:', err);
            }
        }
        this.cleanups.length = 0;
    }
}
