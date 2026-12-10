import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { interpolateEnv, loadConfig } from '@dabbot/core';

describe('interpolateEnv', () => {
    it('substitutes variables in nested strings and leaves other values alone', () => {
        const out = interpolateEnv(
            { token: '${TOKEN}', nested: [{ line: 'IDENTIFY ${PASS} now' }], port: 6667, flag: true, none: null },
            { TOKEN: 'abc', PASS: 'hunter2' },
        );
        expect(out).toEqual({ token: 'abc', nested: [{ line: 'IDENTIFY hunter2 now' }], port: 6667, flag: true, none: null });
    });

    it('uses defaults for unset or empty variables', () => {
        expect(interpolateEnv({ a: '${A:-fallback}', b: '${B:-}' }, { A: '' })).toEqual({ a: 'fallback', b: '' });
    });

    it('reports every missing variable at once', () => {
        expect(() => interpolateEnv({ a: '${ONE}', b: '${TWO}' }, {}, 'cfg')).toThrow('cfg: environment variable(s) not set: ONE, TWO');
    });

    it('ignores text that is not a variable reference', () => {
        expect(interpolateEnv({ a: '??', b: 'cost $5 {x}' }, {})).toEqual({ a: '??', b: 'cost $5 {x}' });
    });
});

describe('loadConfig', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('applies environment variables to the file contents', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-config-'));
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ endpoints: [{ platform: 'discord', id: 'discord', token: '${TEST_DISCORD_TOKEN}' }] }));
        vi.stubEnv('TEST_DISCORD_TOKEN', 'secret');
        try {
            expect(loadConfig(file).endpoints[0].token).toBe('secret');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
