import {
    actions,
    code,
    fields,
    heading,
    image,
    link,
    text,
    type ActionElement,
    type Block,
    type ButtonElement,
    type Outgoing,
    type OutgoingMessage,
    type SelectElement,
} from '@dabbot/core';

/** Payload prefix marking a button/select as "run this command as whoever pressed it". */
export const COMMAND_PAYLOAD = 'cmd:';
/** Same, but the command's reply replaces the message the control sits on. */
export const UPDATE_PAYLOAD = 'upd:';

export interface ControlOptions {
    /** Replace the message the control is on with the command's reply, instead of posting a new one. */
    update?: boolean;
}

// Telegram callback_data is capped at 64 bytes (and selects travel as "sel|<payload>|<value>").
const MAX_PAYLOAD_BYTES = 64;

export type UiPart = Block | ActionElement | string;

/**
 * Builders for interactive replies where every control is just a command.
 * A button made with `ui.button('Roll again', 'roll 20')` runs `roll 20` for
 * whoever presses it on Discord/Telegram, and renders as "Roll again: type
 * !roll 20" on text-only platforms — the same command either way, so there is
 * nothing extra to handle.
 */
export interface Ui {
    heading: typeof heading;
    text: typeof text;
    fields: typeof fields;
    code: typeof code;
    image: typeof image;
    link: typeof link;
    /** A button that runs `command` (no prefix needed) as the user who presses it. */
    button(label: string, command: string, options?: ControlOptions): ButtonElement;
    /** A menu that runs `command <chosen value>` as the user who picks. */
    select(
        command: string,
        options: Array<string | { label: string; value: string }>,
        placeholder?: string,
        control?: ControlOptions,
    ): SelectElement;
    /** Assemble parts into one message; strings become text and adjacent controls share a row. */
    message(...parts: Array<UiPart | UiPart[]>): OutgoingMessage;
}

export function createUi(prefix: string): Ui {
    const clean = (command: string): string => {
        const trimmed = command.trim();
        return prefix && trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
    };
    const check = (payload: string, extra = 0): void => {
        if (Buffer.byteLength(payload) + extra > MAX_PAYLOAD_BYTES) {
            throw new Error(`Command '${payload.slice(COMMAND_PAYLOAD.length)}' is too long for a button or menu.`);
        }
    };

    return {
        heading,
        text,
        fields,
        code,
        image,
        link,
        button(label, command, options) {
            const body = clean(command);
            const payload = `${options?.update ? UPDATE_PAYLOAD : COMMAND_PAYLOAD}${body}`;
            check(payload);
            return { type: 'button', label, payload, fallback: `${prefix}${body}` };
        },
        select(command, options, placeholder, control) {
            const body = clean(command);
            const payload = `${control?.update ? UPDATE_PAYLOAD : COMMAND_PAYLOAD}${body}`;
            const normalized = options.map((o) => (typeof o === 'string' ? { label: o, value: o } : o));
            if (payload.includes('|') || normalized.some((o) => o.value.includes('|'))) {
                throw new Error("Menu commands and values can't contain '|'.");
            }
            const longest = Math.max(0, ...normalized.map((o) => Buffer.byteLength(o.value)));
            check(payload, longest + 'sel||'.length);
            return { type: 'select', payload, options: normalized, placeholder, fallback: `${prefix}${body} <choice>` };
        },
        message: (...parts) => ({ blocks: toBlocks(parts.flat()) }),
    };
}

const BLOCK_TYPES = new Set(['heading', 'text', 'fields', 'code', 'image', 'actions']);
const ELEMENT_TYPES = new Set(['button', 'link', 'select']);

const isPart = (value: unknown): value is UiPart =>
    typeof value === 'string' ||
    (typeof value === 'object' &&
        value !== null &&
        typeof (value as { type?: unknown }).type === 'string' &&
        (BLOCK_TYPES.has((value as { type: string }).type) || ELEMENT_TYPES.has((value as { type: string }).type)));

function toBlocks(parts: UiPart[]): Block[] {
    const blocks: Block[] = [];
    let row: ActionElement[] = [];
    const flush = (): void => {
        if (row.length > 0) blocks.push(actions(...row));
        row = [];
    };
    for (const part of parts) {
        if (typeof part !== 'string' && ELEMENT_TYPES.has(part.type)) {
            row.push(part as ActionElement);
            continue;
        }
        flush();
        blocks.push(typeof part === 'string' ? text(part) : (part as Block));
    }
    flush();
    return blocks;
}

/**
 * Turn a handler's return value into something sendable, or undefined when it
 * isn't reply-shaped (e.g. the SentMessage from a `ctx.reply` the code already made).
 */
export function toOutgoing(value: unknown): Outgoing | undefined {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return value.length > 0 && value.every(isPart) ? { blocks: toBlocks(value) } : undefined;
    if (typeof value !== 'object' || value === null) return undefined;
    if (isPart(value)) return { blocks: toBlocks([value]) };
    const message = value as OutgoingMessage & { id?: unknown };
    if (message.id === undefined && Array.isArray(message.blocks)) return { text: message.text, blocks: message.blocks };
    return undefined;
}
