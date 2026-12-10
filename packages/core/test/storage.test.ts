import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonStore, Logger, StorageManager } from '@dabbot/core';

const log = new Logger('test', 'error');
const dirs: string[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-test-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('JsonStore', () => {
    it('starts empty when the file does not exist', async () => {
        const store = new JsonStore(path.join(tempDir(), 'missing.json'), log);
        await store.load();
        expect(store.get('anything')).toBeUndefined();
        expect(store.get('anything', 42)).toBe(42);
    });

    it('persists atomically and reloads', async () => {
        const file = path.join(tempDir(), 'data.json');
        const store = new JsonStore(file, log);
        await store.load();
        store.set('a', { n: 1 });
        store.set('b', 'two');
        store.delete('missing');
        await store.flush();

        expect(fs.existsSync(`${file}.tmp`)).toBe(false);
        const reloaded = new JsonStore(file, log);
        await reloaded.load();
        expect(reloaded.get('a')).toEqual({ n: 1 });
        expect(reloaded.get('b')).toBe('two');
    });

    it('filters keys by prefix', async () => {
        const store = new JsonStore(path.join(tempDir(), 'k.json'), log);
        await store.load();
        store.set('grant:d:1', 1);
        store.set('grant:d:2', 2);
        store.set('other', 3);
        expect(store.keys('grant:').sort()).toEqual(['grant:d:1', 'grant:d:2']);
    });
});

describe('StorageManager', () => {
    it('namespaces stores into separate files and caches them', async () => {
        const manager = new StorageManager(tempDir(), log);
        const a = await manager.open('module-sed');
        const b = await manager.open('module-sed');
        expect(a).toBe(b);

        a.set('x', 1);
        await manager.flushAll();
        expect(fs.existsSync(a.file)).toBe(true);
    });
});
