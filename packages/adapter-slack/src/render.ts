import { normalizeOutgoing, renderBlocksToText, type Outgoing } from '@dabbot/core';
import type { ActionsBlockElement, KnownBlock } from '@slack/web-api';

export interface SlackRendered {
    /** Plain text: the whole message when there are no blocks, the notification fallback otherwise. */
    text: string;
    blocks?: KnownBlock[];
}

export interface DecodedAction {
    kind: 'button' | 'select' | 'link';
    payload: string;
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** Slack reads &, < and > as markup control characters. */
export const escapeMrkdwn = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Undo Slack's escaping and link wrapping on incoming text; mentions (<@U123>) are left alone. */
export function decodeSlackText(value: string): string {
    return value
        .replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, '$1')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/**
 * Slack needs action ids to be unique within a message, so the payload is
 * carried behind a kind and a running index: "button:0:cmd:roll 20".
 */
export function decodeActionId(actionId: string): DecodedAction | undefined {
    const match = actionId.match(/^(button|select|link):\d+:([\s\S]*)$/);
    return match ? { kind: match[1] as DecodedAction['kind'], payload: match[2] } : undefined;
}

/** Render blocks as Block Kit: headers, sections, images, real buttons and select menus. */
export function renderSlack(content: Outgoing): SlackRendered {
    const message = normalizeOutgoing(content);
    if (!message.blocks || message.blocks.length === 0) return { text: message.text ?? '' };

    const blocks: KnownBlock[] = [];
    let counter = 0;
    const actionId = (kind: DecodedAction['kind'], payload: string): string => clip(`${kind}:${counter++}:${payload}`, 255);

    for (const block of message.blocks) {
        switch (block.type) {
            case 'heading':
                blocks.push({ type: 'header', text: { type: 'plain_text', text: clip(block.text, 150) } });
                break;
            case 'text':
                if (block.text.length > 0) {
                    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(escapeMrkdwn(block.text), 3000) } });
                }
                break;
            case 'fields':
                // Slack allows 10 fields per section.
                for (let i = 0; i < block.fields.length; i += 10) {
                    blocks.push({
                        type: 'section',
                        fields: block.fields.slice(i, i + 10).map((f) => ({
                            type: 'mrkdwn' as const,
                            text: clip(`*${escapeMrkdwn(f.label)}*\n${escapeMrkdwn(f.value)}`, 2000),
                        })),
                    });
                }
                break;
            case 'code':
                blocks.push({
                    type: 'section',
                    text: { type: 'mrkdwn', text: `\`\`\`${clip(escapeMrkdwn(block.text), 2990)}\`\`\`` },
                });
                break;
            case 'image':
                blocks.push({ type: 'image', image_url: block.url, alt_text: clip(block.alt ?? 'image', 2000) });
                break;
            case 'actions': {
                const elements: ActionsBlockElement[] = [];
                for (const element of block.elements) {
                    if (element.type === 'link') {
                        elements.push({
                            type: 'button',
                            text: { type: 'plain_text', text: clip(element.label, 75) },
                            url: element.url,
                            action_id: actionId('link', ''),
                        });
                    } else if (element.type === 'select') {
                        elements.push({
                            type: 'static_select',
                            action_id: actionId('select', element.payload),
                            placeholder: { type: 'plain_text', text: clip(element.placeholder ?? 'Choose…', 150) },
                            options: element.options.slice(0, 100).map((o) => ({
                                text: { type: 'plain_text' as const, text: clip(o.label, 75) },
                                value: clip(o.value, 150),
                            })),
                        });
                    } else {
                        elements.push({
                            type: 'button',
                            text: { type: 'plain_text', text: clip(element.label, 75) },
                            action_id: actionId('button', element.payload),
                        });
                    }
                }
                // Slack allows 25 elements per actions block.
                for (let i = 0; i < elements.length; i += 25) {
                    blocks.push({ type: 'actions', elements: elements.slice(i, i + 25) });
                }
                break;
            }
        }
    }

    const fallback = message.text ?? renderBlocksToText(message).join('\n');
    return { text: clip(fallback, 3000), blocks: blocks.slice(0, 50) };
}
