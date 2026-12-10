import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            '@dabbot/core': r('./packages/core/src/index.ts'),
            '@dabbot/commands': r('./packages/commands/src/index.ts'),
            '@dabbot/testkit': r('./packages/testkit/src/index.ts'),
            '@dabbot/module-webapi': r('./modules/webapi/src/index.ts'),
            '@dabbot/module-sed': r('./modules/sed/src/index.ts'),
            '@dabbot/module-calc': r('./modules/calc/src/index.ts'),
            '@dabbot/module-manage': r('./modules/manage/src/index.ts'),
            '@dabbot/module-onconnect': r('./modules/onconnect/src/index.ts'),
            '@dabbot/module-streamnotify': r('./modules/streamnotify/src/index.ts'),
        },
    },
    test: {
        include: ['packages/*/test/**/*.test.ts', 'modules/*/test/**/*.test.ts'],
    },
});
