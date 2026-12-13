import { describe, expect, it } from 'vitest';
import { actions, button, code, fields, heading, image, link, selectMenu, text } from '@dabbot/core';
import { decodeActionId, decodeSlackText, renderSlack } from '../src/render';

describe('renderSlack', () => {
    it('sends plain strings as plain text', () => {
        expect(renderSlack('hello <@U1>')).toEqual({ text: 'hello <@U1>' });
    });

    it('renders blocks as Block Kit with a text fallback', () => {
        const out = renderSlack({
            blocks: [
                heading('Dice'),
                text('a < b & c'),
                fields({ Rolled: '17', By: 'dab' }),
                code('x > 1'),
                image('https://example.com/d20.png', 'a die'),
                actions(
                    button('d20', 'cmd:roll 20', '!roll 20'),
                    button('again', 'cmd:roll 20', '!roll 20'),
                    link('Rules', 'https://example.com/rules'),
                    selectMenu('upd:roll', [{ label: 'Four', value: '4' }], 'Sides', '!roll <choice>'),
                ),
            ],
        });

        expect(out.text).toBe(
            ['== Dice ==', 'a < b & c', 'Rolled: 17', 'By: dab', 'x > 1', 'a die: https://example.com/d20.png', 'd20: type !roll 20', 'again: type !roll 20', 'Rules: https://example.com/rules', 'Sides: 4 (type !roll <choice>)'].join('\n'),
        );
        expect(out.blocks).toEqual([
            { type: 'header', text: { type: 'plain_text', text: 'Dice' } },
            { type: 'section', text: { type: 'mrkdwn', text: 'a &lt; b &amp; c' } },
            {
                type: 'section',
                fields: [
                    { type: 'mrkdwn', text: '*Rolled*\n17' },
                    { type: 'mrkdwn', text: '*By*\ndab' },
                ],
            },
            { type: 'section', text: { type: 'mrkdwn', text: '```x &gt; 1```' } },
            { type: 'image', image_url: 'https://example.com/d20.png', alt_text: 'a die' },
            {
                type: 'actions',
                elements: [
                    { type: 'button', text: { type: 'plain_text', text: 'd20' }, action_id: 'button:0:cmd:roll 20' },
                    { type: 'button', text: { type: 'plain_text', text: 'again' }, action_id: 'button:1:cmd:roll 20' },
                    { type: 'button', text: { type: 'plain_text', text: 'Rules' }, url: 'https://example.com/rules', action_id: 'link:2:' },
                    {
                        type: 'static_select',
                        action_id: 'select:3:upd:roll',
                        placeholder: { type: 'plain_text', text: 'Sides' },
                        options: [{ text: { type: 'plain_text', text: 'Four' }, value: '4' }],
                    },
                ],
            },
        ]);
    });

    it('respects Slack size limits', () => {
        const many = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`k${i}`, 'v']));
        const out = renderSlack({ blocks: [heading('h'.repeat(400)), fields(many), actions(...Array.from({ length: 30 }, (_, i) => button(`b${i}`, `cmd:x ${i}`)))] });
        const blocks = out.blocks as Array<{ type: string; text?: { text: string }; fields?: unknown[]; elements?: unknown[] }>;
        expect(blocks[0].text?.text).toHaveLength(150);
        expect(blocks.filter((b) => b.fields).map((b) => b.fields?.length)).toEqual([10, 10, 3]);
        expect(blocks.filter((b) => b.type === 'actions').map((b) => b.elements?.length)).toEqual([25, 5]);
    });
});

describe('slack text and action ids', () => {
    it('round-trips payloads through unique action ids', () => {
        expect(decodeActionId('button:12:cmd:roll 20')).toEqual({ kind: 'button', payload: 'cmd:roll 20' });
        expect(decodeActionId('select:0:upd:size')).toEqual({ kind: 'select', payload: 'upd:size' });
        expect(decodeActionId('link:3:')).toEqual({ kind: 'link', payload: '' });
        expect(decodeActionId('something-else')).toBeUndefined();
    });

    it('decodes incoming text but keeps mentions', () => {
        expect(decodeSlackText('<@U123> see <https://example.com/a?b=1&amp;c=2|the docs> &lt;now&gt; &amp; <https://x.test>')).toBe(
            '<@U123> see https://example.com/a?b=1&c=2 <now> & https://x.test',
        );
    });
});
