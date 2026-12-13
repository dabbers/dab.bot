/**
 * The rich content model. Modules describe WHAT to say as blocks; each adapter
 * renders them in its platform's most native form (embeds + buttons on Discord,
 * HTML + inline keyboards on Telegram, plain lines on IRC).
 */

export interface HeadingBlock {
    type: 'heading';
    text: string;
}

export interface TextBlock {
    type: 'text';
    text: string;
}

export interface Field {
    label: string;
    value: string;
}

export interface FieldsBlock {
    type: 'fields';
    fields: Field[];
}

export interface CodeBlock {
    type: 'code';
    text: string;
    language?: string;
}

export interface ImageBlock {
    type: 'image';
    url: string;
    alt?: string;
}

export interface ButtonElement {
    type: 'button';
    label: string;
    /** Routed back as an InteractionEvent payload when pressed. */
    payload: string;
    /**
     * Text-command equivalent shown on platforms without buttons
     * (e.g. "!notify dab" on IRC). Omitted from plain-text rendering when absent.
     */
    fallback?: string;
}

export interface LinkElement {
    type: 'link';
    label: string;
    url: string;
}

export interface SelectElement {
    type: 'select';
    /** Routed back as an InteractionEvent (kind 'select') with the chosen value in `values`. */
    payload: string;
    placeholder?: string;
    options: Array<{ label: string; value: string }>;
    /** Text-command equivalent shown on platforms without menus (e.g. "!size <choice>"). */
    fallback?: string;
}

export type ActionElement = ButtonElement | LinkElement | SelectElement;

export interface ActionsBlock {
    type: 'actions';
    elements: ActionElement[];
}

export type Block = HeadingBlock | TextBlock | FieldsBlock | CodeBlock | ImageBlock | ActionsBlock;

export interface OutgoingMessage {
    /** Plain-text content, also used as the fallback when blocks are present. */
    text?: string;
    blocks?: Block[];
}

export type Outgoing = string | OutgoingMessage;

export const heading = (text: string): HeadingBlock => ({ type: 'heading', text });
export const text = (value: string): TextBlock => ({ type: 'text', text: value });
export const fields = (values: Record<string, string>): FieldsBlock => ({
    type: 'fields',
    fields: Object.entries(values).map(([label, value]) => ({ label, value })),
});
export const code = (value: string, language?: string): CodeBlock => ({ type: 'code', text: value, language });
export const image = (url: string, alt?: string): ImageBlock => ({ type: 'image', url, alt });
export const actions = (...elements: ActionElement[]): ActionsBlock => ({ type: 'actions', elements });
export const button = (label: string, payload: string, fallback?: string): ButtonElement => ({
    type: 'button',
    label,
    payload,
    fallback,
});
export const link = (label: string, url: string): LinkElement => ({ type: 'link', label, url });
export const selectMenu = (
    payload: string,
    options: Array<{ label: string; value: string }>,
    placeholder?: string,
    fallback?: string,
): SelectElement => ({ type: 'select', payload, options, placeholder, fallback });

export function normalizeOutgoing(content: Outgoing): OutgoingMessage {
    return typeof content === 'string' ? { text: content } : content;
}

/**
 * Graceful degradation for plain-text platforms (IRC) and notification fallbacks.
 * Returns logical lines; the adapter handles platform line-length chunking.
 */
export function renderBlocksToText(message: OutgoingMessage): string[] {
    const lines: string[] = [];

    if (!message.blocks || message.blocks.length === 0) {
        return (message.text ?? '').split('\n');
    }

    for (const block of message.blocks) {
        switch (block.type) {
            case 'heading':
                lines.push(`== ${block.text} ==`);
                break;
            case 'text':
                lines.push(...block.text.split('\n'));
                break;
            case 'fields':
                for (const field of block.fields) {
                    lines.push(`${field.label}: ${field.value}`);
                }
                break;
            case 'code':
                lines.push(...block.text.split('\n'));
                break;
            case 'image':
                lines.push(block.alt ? `${block.alt}: ${block.url}` : block.url);
                break;
            case 'actions':
                for (const element of block.elements) {
                    if (element.type === 'link') {
                        lines.push(`${element.label}: ${element.url}`);
                    } else if (element.type === 'select') {
                        const choices = element.options.map((o) => (element.fallback ? o.value : o.label)).join(' | ');
                        lines.push(`${element.placeholder ?? 'Options'}: ${choices}${element.fallback ? ` (type ${element.fallback})` : ''}`);
                    } else if (element.fallback) {
                        lines.push(`${element.label}: type ${element.fallback}`);
                    }
                }
                break;
        }
    }

    return lines.filter((line, i) => line.length > 0 || (i > 0 && lines[i - 1].length > 0));
}
