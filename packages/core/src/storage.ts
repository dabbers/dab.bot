import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { Logger } from './logger';

/**
 * A namespaced JSON key-value store with debounced atomic persistence
 * (write temp file, then rename). One file per namespace.
 */
export class JsonStore {
    private data: Record<string, unknown> = {};
    private timer: NodeJS.Timeout | null = null;
    private writing: Promise<void> = Promise.resolve();

    constructor(
        readonly file: string,
        private readonly log: Logger,
        private readonly debounceMs = 500,
    ) {}

    async load(): Promise<void> {
        try {
            this.data = JSON.parse(await fsp.readFile(this.file, 'utf8')) as Record<string, unknown>;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            this.data = {};
        }
    }

    get<T>(key: string): T | undefined;
    get<T>(key: string, fallback: T): T;
    get<T>(key: string, fallback?: T): T | undefined {
        return key in this.data ? (this.data[key] as T) : fallback;
    }

    set(key: string, value: unknown): void {
        this.data[key] = value;
        this.scheduleSave();
    }

    delete(key: string): void {
        if (!(key in this.data)) return;
        delete this.data[key];
        this.scheduleSave();
    }

    keys(prefix?: string): string[] {
        const all = Object.keys(this.data);
        return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
    }

    private scheduleSave(): void {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.flush();
        }, this.debounceMs);
        this.timer.unref?.();
    }

    async flush(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        // Serialize writes so a slow disk never interleaves temp files.
        this.writing = this.writing.then(async () => {
            const tmp = `${this.file}.tmp`;
            try {
                await fsp.writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
                await fsp.rename(tmp, this.file);
            } catch (err) {
                this.log.error(`failed to persist ${this.file}:`, err);
                this.scheduleSave();
            }
        });
        await this.writing;
    }
}

export class StorageManager {
    private readonly stores = new Map<string, JsonStore>();

    constructor(
        readonly directory: string,
        private readonly log: Logger,
    ) {}

    async open(namespace: string): Promise<JsonStore> {
        const existing = this.stores.get(namespace);
        if (existing) return existing;

        const safe = namespace.replace(/[^a-zA-Z0-9_.-]/g, '_');
        fs.mkdirSync(this.directory, { recursive: true });
        const store = new JsonStore(path.join(this.directory, `${safe}.json`), this.log.child(`store:${namespace}`));
        await store.load();
        this.stores.set(namespace, store);
        return store;
    }

    async flushAll(): Promise<void> {
        await Promise.all([...this.stores.values()].map((s) => s.flush()));
    }
}
