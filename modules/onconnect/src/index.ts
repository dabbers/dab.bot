import { defineModule, type Endpoint } from '@dabbot/core';

export interface OnConnectAction {
    action: 'join' | 'part' | 'say' | 'raw';
    /** join: [channel, key?] — part: [channel] — say: [channelId, ...text] — raw: [line] (IRC only). */
    args: string[];
    /** Milliseconds to wait after connect. */
    delay?: number;
    /** Limit to one endpoint id; omit for all (combine with module-level endpoint scoping). */
    endpoint?: string;
}

export interface OnConnectOptions {
    actions: OnConnectAction[];
}

/** Runs configured actions when an endpoint connects (join channels, announce, identify, ...). */
export default defineModule<OnConnectOptions>({
    name: 'onconnect',
    setup(ctx) {
        const actions = ctx.options.actions;
        if (!Array.isArray(actions)) {
            throw new Error("onconnect needs options.actions: [{ action, args, delay?, endpoint? }]");
        }

        const run = async (endpoint: Endpoint, entry: OnConnectAction): Promise<void> => {
            switch (entry.action) {
                case 'join':
                    await endpoint.join(entry.args[0], entry.args[1]);
                    break;
                case 'part':
                    await endpoint.part(entry.args[0]);
                    break;
                case 'say':
                    await endpoint.send(entry.args[0], entry.args.slice(1).join(' '));
                    break;
                case 'raw': {
                    const native = endpoint as Endpoint & { raw?: (line: string) => void };
                    if (typeof native.raw !== 'function') {
                        throw new Error(`'raw' is not supported on ${endpoint.platform}`);
                    }
                    native.raw(entry.args.join(' '));
                    break;
                }
                default:
                    throw new Error(`Unknown onconnect action '${(entry as OnConnectAction).action}'`);
            }
        };

        ctx.on('connected', (endpoint) => {
            for (const entry of actions) {
                if (entry.endpoint && entry.endpoint !== endpoint.id) continue;
                const exec = () =>
                    run(endpoint, entry).catch((err) =>
                        ctx.log.error(`onconnect '${entry.action}' failed on ${endpoint.id}:`, err),
                    );
                if (entry.delay && entry.delay > 0) ctx.setTimeout(exec, entry.delay);
                else void exec();
            }
        });
    },
});
