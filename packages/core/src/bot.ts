import { AuthService, type OwnerConfig } from './auth';
import type { Endpoint } from './endpoint';
import { LiveMessages } from './live';
import { Logger, type LogLevel } from './logger';
import { ModuleContext, type BotModule, type ModuleCleanup, type ModuleConfigEntry } from './module';
import type { ServiceKey } from './services';
import { StorageManager } from './storage';
import { TypedEmitter } from './typed-emitter';
import type { BotEventMap } from './types';

export interface BotOptions {
    storageDir?: string;
    logLevel?: LogLevel;
    owners?: OwnerConfig[];
}

interface LoadedModule {
    mod: BotModule<never>;
    ctx: ModuleContext<unknown>;
    cleanup?: ModuleCleanup;
}

export class Bot {
    readonly log: Logger;
    readonly events = new TypedEmitter<BotEventMap>();
    readonly endpoints = new Map<string, Endpoint>();
    readonly storage: StorageManager;
    auth!: AuthService;
    /** Named, persistent messages that can be updated from anywhere, any time later. */
    readonly live: LiveMessages;

    private readonly owners: OwnerConfig[];
    private readonly modules = new Map<string, LoadedModule>();
    private readonly services = new Map<ServiceKey<unknown>, unknown>();
    private initialized = false;

    constructor(options: BotOptions = {}) {
        this.log = new Logger('bot', options.logLevel ?? 'info');
        this.storage = new StorageManager(options.storageDir ?? './storage', this.log);
        this.owners = options.owners ?? [];
        // Exists from construction so services can hook in (setRefresher) before init() opens its store.
        this.live = new LiveMessages(this.endpoints, this.log.child('live'));
    }

    /** Open storage-backed services. Must run before modules load. */
    async init(): Promise<void> {
        if (this.initialized) return;
        this.auth = new AuthService(await this.storage.open('auth'), this.owners, this.log.child('auth'));
        this.live.open(await this.storage.open('live'));
        this.live.start();
        this.initialized = true;
    }

    addEndpoint(endpoint: Endpoint): this {
        if (this.endpoints.has(endpoint.id)) {
            throw new Error(`Duplicate endpoint id '${endpoint.id}' — give each endpoint a unique name`);
        }
        this.endpoints.set(endpoint.id, endpoint);

        endpoint.on('connected', () => {
            this.log.info(`[${endpoint.id}] connected as ${endpoint.me?.name ?? '?'}`);
            this.events.emit('connected', endpoint);
            // Copies of live messages on this endpoint may have missed updates while it was away.
            void this.live.resync(endpoint.id);
        });
        endpoint.on('disconnected', (reason) => {
            this.log.warn(`[${endpoint.id}] disconnected${reason ? `: ${reason}` : ''}`);
            this.events.emit('disconnected', endpoint, reason);
        });
        endpoint.on('error', (err) => {
            this.log.error(`[${endpoint.id}] error:`, err);
            this.events.emit('error', endpoint, err);
        });
        endpoint.on('message', (ev) => this.events.emit('message', ev));
        endpoint.on('interaction', (ev) => this.events.emit('interaction', ev));
        endpoint.on('join', (ev) => this.events.emit('join', ev));
        endpoint.on('leave', (ev) => this.events.emit('leave', ev));

        return this;
    }

    endpoint(id: string): Endpoint {
        const ep = this.endpoints.get(id);
        if (!ep) throw new Error(`Unknown endpoint '${id}'. Configured: ${[...this.endpoints.keys()].join(', ')}`);
        return ep;
    }

    registerService<T>(key: ServiceKey<T>, value: T): void {
        if (this.services.has(key as ServiceKey<unknown>)) {
            throw new Error(`Service already registered: ${key.description}`);
        }
        this.services.set(key as ServiceKey<unknown>, value);
    }

    unregisterService<T>(key: ServiceKey<T>): void {
        this.services.delete(key as ServiceKey<unknown>);
    }

    getService<T>(key: ServiceKey<T>): T {
        if (!this.services.has(key as ServiceKey<unknown>)) {
            throw new Error(`Service not available: '${key.description}'. Is the providing module/package installed?`);
        }
        return this.services.get(key as ServiceKey<unknown>) as T;
    }

    tryGetService<T>(key: ServiceKey<T>): T | undefined {
        return this.services.get(key as ServiceKey<unknown>) as T | undefined;
    }

    get moduleNames(): string[] {
        return [...this.modules.keys()];
    }

    async loadModule<TOptions>(mod: BotModule<TOptions>, entry?: Omit<ModuleConfigEntry, 'name'>): Promise<void> {
        if (!this.initialized) throw new Error('Call bot.init() before loading modules');
        if (this.modules.has(mod.name)) throw new Error(`Module '${mod.name}' is already loaded`);

        const ctx = new ModuleContext<TOptions>(this, mod.name, (entry?.options ?? {}) as TOptions, entry?.endpoints);
        ctx.storage = await this.storage.open(`module-${mod.name}`);

        try {
            const cleanup = await mod.setup(ctx);
            this.modules.set(mod.name, {
                mod: mod as BotModule<never>,
                ctx: ctx as ModuleContext<unknown>,
                cleanup: typeof cleanup === 'function' ? cleanup : undefined,
            });
            this.log.info(`module '${mod.name}' loaded`);
        } catch (err) {
            await ctx.dispose();
            throw err;
        }
    }

    async unloadModule(name: string): Promise<void> {
        const loaded = this.modules.get(name);
        if (!loaded) throw new Error(`Module '${name}' is not loaded`);
        this.modules.delete(name);
        try {
            await loaded.cleanup?.();
        } catch (err) {
            this.log.error(`error in '${name}' cleanup:`, err);
        }
        await loaded.ctx.dispose();
        this.log.info(`module '${name}' unloaded`);
    }

    /** Connect every endpoint; individual failures are logged, not fatal. */
    async connect(): Promise<void> {
        const results = await Promise.allSettled(
            [...this.endpoints.values()].map(async (ep) => {
                this.log.info(`[${ep.id}] connecting (${ep.platform})...`);
                await ep.connect();
            }),
        );
        const endpoints = [...this.endpoints.values()];
        results.forEach((result, i) => {
            if (result.status === 'rejected') {
                this.log.error(`[${endpoints[i].id}] failed to connect:`, result.reason);
            }
        });
    }

    async shutdown(): Promise<void> {
        this.log.info('shutting down...');
        this.live.stop();
        for (const name of [...this.modules.keys()].reverse()) {
            await this.unloadModule(name).catch((err) => this.log.error(`unload '${name}' failed:`, err));
        }
        await Promise.allSettled(
            [...this.endpoints.values()].map((ep) => (ep.isConnected ? ep.disconnect() : Promise.resolve())),
        );
        await this.storage.flushAll();
        this.log.info('shutdown complete');
    }
}
