import { createHmac, timingSafeEqual } from 'node:crypto';
import { actions, defineModule, heading, link } from '@dabbot/core';
import { WebApiKey, readBody } from '@dabbot/module-webapi';

/**
 * Twitch stream notifications via EventSub webhooks (the old PubSubHubbub
 * "webhooks/hub" API this module used was decommissioned by Twitch in 2021).
 *
 * Create subscriptions externally (Twitch CLI or a one-off script) with:
 *   type: stream.online / stream.offline
 *   callback: https://<your-host>/<webapi>/twitch
 *   secret: must match options.secret
 */
export interface StreamNotifyOptions {
    /** EventSub HMAC secret; signature checks are skipped when omitted. */
    secret?: string;
    announce: Array<{
        endpoint: string;
        channel: string;
        /** Template vars: {name}, {url}. */
        online?: string;
        offline?: string;
    }>;
}

export default defineModule<StreamNotifyOptions>({
    name: 'streamnotify',
    setup(ctx) {
        const options = ctx.options;
        if (!Array.isArray(options.announce)) {
            throw new Error('streamnotify needs options.announce: [{ endpoint, channel }]');
        }
        const webapi = ctx.getService(WebApiKey);

        const verify = (req: { headers: NodeJS.Dict<string | string[]> }, body: string): boolean => {
            if (!options.secret) return true;
            const id = String(req.headers['twitch-eventsub-message-id'] ?? '');
            const timestamp = String(req.headers['twitch-eventsub-message-timestamp'] ?? '');
            const signature = String(req.headers['twitch-eventsub-message-signature'] ?? '');
            const expected = `sha256=${createHmac('sha256', options.secret).update(id + timestamp + body).digest('hex')}`;
            const a = Buffer.from(expected);
            const b = Buffer.from(signature);
            return a.length === b.length && timingSafeEqual(a, b);
        };

        const announce = async (kind: 'online' | 'offline', fallback: string, vars: Record<string, string>): Promise<void> => {
            for (const target of options.announce) {
                const message = Object.entries(vars).reduce(
                    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
                    target[kind] ?? fallback,
                );
                try {
                    const endpoint = ctx.bot.endpoint(target.endpoint);
                    await endpoint.send(
                        target.channel,
                        kind === 'online' && vars.url
                            ? { text: message, blocks: [heading(message), actions(link('Watch', vars.url))] }
                            : message,
                    );
                } catch (err) {
                    ctx.log.error(`announce to ${target.endpoint}:${target.channel} failed:`, err);
                }
            }
        };

        webapi.register('twitch', async (req, res) => {
            const body = await readBody(req, 64 * 1024);
            if (!verify(req, body)) {
                res.writeHead(403);
                res.end('Bad signature');
                return;
            }

            let payload: {
                challenge?: string;
                subscription?: { type?: string };
                event?: { broadcaster_user_name?: string; broadcaster_user_login?: string };
            };
            try {
                payload = JSON.parse(body);
            } catch {
                res.writeHead(400);
                res.end('Bad JSON');
                return;
            }

            const messageType = String(req.headers['twitch-eventsub-message-type'] ?? '');
            switch (messageType) {
                case 'webhook_callback_verification':
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end(payload.challenge ?? '');
                    return;
                case 'revocation':
                    ctx.log.warn(`EventSub subscription revoked: ${payload.subscription?.type}`);
                    res.writeHead(204);
                    res.end();
                    return;
                case 'notification': {
                    const name = payload.event?.broadcaster_user_name ?? payload.event?.broadcaster_user_login ?? 'someone';
                    const login = payload.event?.broadcaster_user_login ?? '';
                    const vars = { name, url: login ? `https://twitch.tv/${login}` : '' };
                    if (payload.subscription?.type === 'stream.online') {
                        await announce('online', '{name} is now streaming: {url}', vars);
                    } else if (payload.subscription?.type === 'stream.offline') {
                        await announce('offline', '{name} has stopped streaming.', vars);
                    }
                    res.writeHead(204);
                    res.end();
                    return;
                }
                default:
                    res.writeHead(204);
                    res.end();
            }
        });

        return () => webapi.unregister('twitch');
    },
});
