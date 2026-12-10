import { defineModule } from '@dabbot/core';

export interface SedOptions {
    /** Messages remembered per channel. Default 50. */
    historySize?: number;
}

interface HistoryLine {
    from: string;
    text: string;
}

const SED = /^s([/|#~,])(.+?)\1(.*?)(?:\1([gi]{0,2}))?$/;

/** Classic "s/typo/fix/" corrections against recent channel history. */
export default defineModule<SedOptions>({
    name: 'sed',
    setup(ctx) {
        const historySize = ctx.options.historySize ?? 50;
        const history = new Map<string, HistoryLine[]>();

        ctx.onMessage(async (ev) => {
            if (ev.edited) return;
            const key = `${ev.endpoint.id}:${ev.channel.id}`;

            const match = ev.text.match(SED);
            if (!match) {
                const lines = history.get(key) ?? [];
                lines.push({ from: ev.user.name, text: ev.text });
                if (lines.length > historySize) lines.shift();
                history.set(key, lines);
                return;
            }

            const [, , pattern, replacement, flags] = match;
            let regex: RegExp;
            try {
                regex = new RegExp(pattern, flags || undefined);
            } catch (err) {
                if (ctx.bot.auth.levelFor(ev.endpoint.id, ev.user) > 1) {
                    await ev.reply(`Bad pattern: ${err instanceof Error ? err.message : String(err)}`);
                }
                return;
            }

            // Most recent matching line wins.
            const lines = history.get(key) ?? [];
            for (let i = lines.length - 1; i >= 0; i--) {
                if (regex.test(lines[i].text)) {
                    const corrected = lines[i].text.replace(regex, replacement);
                    await ev.reply(`<${lines[i].from}> ${corrected}`);
                    return;
                }
            }
        });

        return () => history.clear();
    },
});
