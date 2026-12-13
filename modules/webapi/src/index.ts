import { timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { ServiceKey, defineModule, type Outgoing } from '@dabbot/core';

export interface WebApiOptions {
    port: number;
    host?: string;
    /** Paths to TLS key/cert; HTTPS when both are set, plain HTTP otherwise. */
    key?: string;
    cert?: string;
    /** Basic auth. Unlike v1, the password is actually checked. */
    auth?: { username: string; password: string };
}

export type WebApiHandler = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rest: string[],
) => void | Promise<void>;

export interface WebApiService {
    /** Mount a handler at /<prefix>/...; rest receives the remaining path segments. */
    register(prefix: string, handler: WebApiHandler): void;
    unregister(prefix: string): void;
}

export const WebApiKey = new ServiceKey<WebApiService>('webapi');

/** Read a request body with a hard size cap. */
export function readBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

/** A tiny shared HTTP(S) server other modules mount routes on via the WebApi service. */
export default defineModule<WebApiOptions>({
    name: 'webapi',
    setup(ctx) {
        const options = ctx.options;
        if (!options.port) throw new Error('webapi needs options.port');

        const handlers = new Map<string, WebApiHandler>();

        const service: WebApiService = {
            register(prefix, handler) {
                if (handlers.has(prefix)) throw new Error(`webapi route '${prefix}' is already registered`);
                handlers.set(prefix, handler);
                ctx.log.info(`route mounted: /${prefix}`);
            },
            unregister(prefix) {
                handlers.delete(prefix);
            },
        };
        // Live messages from outside the bot:
        //   GET  /live                 list keys
        //   POST /live/<key>/refresh   re-run the command that created the message
        //   POST /live/<key>           replace its content (plain text, or JSON { text?, blocks? })
        service.register('live', async (req, res, rest) => {
            const json = (status: number, body: unknown): void => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(body));
            };
            const [rawKey, action] = rest;
            if (!rawKey) return json(200, { keys: ctx.bot.live.keys() });
            const key = decodeURIComponent(rawKey);
            if (req.method !== 'POST') return json(405, { error: 'POST required' });
            if (!ctx.bot.live.get(key)) return json(404, { error: `no live message '${key}'` });

            if (action === 'refresh') return json(200, { refreshed: await ctx.bot.live.refresh(key) });
            if (action !== undefined) return json(404, { error: 'unknown action' });

            // Writing arbitrary content into a channel must not be open to the network.
            if (!options.auth) return json(403, { error: 'pushing content requires webapi auth to be configured' });
            const body = await readBody(req);
            let content: Outgoing = body;
            if ((req.headers['content-type'] ?? '').includes('json')) {
                const parsed = JSON.parse(body) as { text?: unknown; blocks?: unknown };
                if (typeof parsed.text !== 'string' && !Array.isArray(parsed.blocks)) return json(400, { error: 'need text or blocks' });
                content = { text: typeof parsed.text === 'string' ? parsed.text : undefined, blocks: Array.isArray(parsed.blocks) ? parsed.blocks : undefined };
            } else if (body.trim().length === 0) {
                return json(400, { error: 'empty body' });
            }
            await ctx.bot.live.update(key, content);
            return json(200, { updated: true });
        });

        ctx.bot.registerService(WebApiKey, service);
        ctx.onDispose(() => ctx.bot.unregisterService(WebApiKey));

        const onRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
            if (options.auth) {
                const header = req.headers.authorization ?? '';
                const token = header.split(/\s+/).pop() ?? '';
                const [username, ...passParts] = Buffer.from(token, 'base64').toString().split(':');
                const password = passParts.join(':');
                if (!constantTimeEquals(username ?? '', options.auth.username) || !constantTimeEquals(password, options.auth.password)) {
                    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dab.bot"' });
                    res.end('Authentication required');
                    return;
                }
            }

            const segments = (req.url ?? '/').split('?')[0].split('/').filter((s) => s.length > 0);
            if (segments.length === 0) {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(`dab.bot webapi\nroutes:\n${[...handlers.keys()].map((p) => `  /${p}`).join('\n')}\n`);
                return;
            }

            const handler = handlers.get(segments[0]);
            if (!handler) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }

            Promise.resolve(handler(req, res, segments.slice(1))).catch((err) => {
                ctx.log.error(`handler '/${segments[0]}' failed:`, err);
                if (!res.headersSent) res.writeHead(500);
                res.end('Internal error');
            });
        };

        const server =
            options.key && options.cert
                ? https.createServer({ key: fs.readFileSync(options.key), cert: fs.readFileSync(options.cert) }, onRequest)
                : http.createServer(onRequest);

        server.listen(options.port, options.host);
        server.on('error', (err) => ctx.log.error('server error:', err));
        ctx.log.info(`listening on ${options.host ?? '0.0.0.0'}:${options.port} (${options.key ? 'https' : 'http'})`);

        return () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections?.();
            });
    },
});
