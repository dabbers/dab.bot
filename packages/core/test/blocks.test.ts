import { describe, expect, it } from 'vitest';
import {
    actions,
    button,
    code,
    fields,
    heading,
    image,
    link,
    normalizeOutgoing,
    renderBlocksToText,
    selectMenu,
    text,
} from '@dabbot/core';

describe('blocks', () => {
    it('normalizes strings to OutgoingMessage', () => {
        expect(normalizeOutgoing('hi')).toEqual({ text: 'hi' });
        expect(normalizeOutgoing({ text: 'hi' })).toEqual({ text: 'hi' });
    });

    it('renders plain text messages as lines', () => {
        expect(renderBlocksToText({ text: 'one\ntwo' })).toEqual(['one', 'two']);
    });

    it('degrades rich blocks to plain lines', () => {
        const lines = renderBlocksToText({
            blocks: [
                heading('dab is live'),
                fields({ Game: 'Factorio', Uptime: '2h' }),
                text('come hang out'),
                code('const x = 1;'),
                image('https://x.test/thumb.png', 'thumbnail'),
                actions(button('Notify me', 'notify:sub:dab', '!notify dab'), link('Watch', 'https://twitch.tv/dab')),
            ],
        });

        expect(lines).toEqual([
            '== dab is live ==',
            'Game: Factorio',
            'Uptime: 2h',
            'come hang out',
            'const x = 1;',
            'thumbnail: https://x.test/thumb.png',
            'Notify me: type !notify dab',
            'Watch: https://twitch.tv/dab',
        ]);
    });

    it('omits buttons without a text fallback', () => {
        const lines = renderBlocksToText({ blocks: [actions(button('Press', 'p:1'))] });
        expect(lines).toEqual([]);
    });

    it('degrades select menus to an option list', () => {
        const lines = renderBlocksToText({
            blocks: [actions(selectMenu('pick:color', [{ label: 'Red', value: 'red' }, { label: 'Black', value: 'black' }], 'Pick a color'))],
        });
        expect(lines).toEqual(['Pick a color: Red | Black']);
    });
});
