import type { CommandArgDef } from '@dabbot/core';

export type ArgValue = string | number | boolean | undefined;

export interface ParsedArgs {
    values: Record<string, ArgValue>;
    error?: string;
}

export function usageFor(name: string, args: CommandArgDef[] | undefined, prefix: string): string {
    const parts = (args ?? []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`));
    return `${prefix}${name}${parts.length > 0 ? ' ' + parts.join(' ') : ''}`;
}

/** Parse positional text tokens against an arg schema (the IRC/Telegram/plain-text path). */
export function parseTextArgs(defs: CommandArgDef[], argText: string): ParsedArgs {
    const values: Record<string, ArgValue> = {};
    const tokens = argText.length > 0 ? argText.split(/\s+/) : [];
    let index = 0;

    for (const def of defs) {
        let rawValue: string | undefined;
        if (def.rest) {
            rawValue = tokens.slice(index).join(' ') || undefined;
            index = tokens.length;
        } else {
            rawValue = tokens[index];
            if (rawValue !== undefined) index++;
        }

        if (rawValue === undefined) {
            if (def.required) return { values, error: `Missing required argument <${def.name}>.` };
            continue;
        }

        const coerced = coerce(def, rawValue);
        if (coerced.error) return { values, error: coerced.error };
        const checked = checkChoices(def, coerced.value);
        if (checked) return { values, error: checked };
        values[def.name] = coerced.value;
    }

    return { values };
}

/** Merge structured native-invocation values (already typed by the platform) against the schema. */
export function parseStructuredArgs(
    defs: CommandArgDef[],
    options: Record<string, string | number | boolean>,
): ParsedArgs {
    const values: Record<string, ArgValue> = {};
    for (const def of defs) {
        const value = options[def.name];
        if (value === undefined) {
            if (def.required) return { values, error: `Missing required argument <${def.name}>.` };
            continue;
        }
        const checked = checkChoices(def, value);
        if (checked) return { values, error: checked };
        values[def.name] = value;
    }
    return { values };
}

function coerce(def: CommandArgDef, token: string): { value?: ArgValue; error?: string } {
    switch (def.type ?? 'string') {
        case 'integer': {
            const n = Number(token);
            if (!Number.isInteger(n)) return { error: `<${def.name}> must be an integer.` };
            return { value: n };
        }
        case 'number': {
            const n = Number(token);
            if (Number.isNaN(n)) return { error: `<${def.name}> must be a number.` };
            return { value: n };
        }
        case 'boolean': {
            const lower = token.toLowerCase();
            if (['true', 'yes', 'on', '1'].includes(lower)) return { value: true };
            if (['false', 'no', 'off', '0'].includes(lower)) return { value: false };
            return { error: `<${def.name}> must be true or false.` };
        }
        case 'user': {
            // Accept Discord mentions, @names, and raw ids.
            const mention = token.match(/^<@!?(\d+)>$/);
            if (mention) return { value: mention[1] };
            return { value: token.startsWith('@') ? token.slice(1) : token };
        }
        case 'channel': {
            const mention = token.match(/^<#(\d+)>$/);
            if (mention) return { value: mention[1] };
            return { value: token };
        }
        default:
            return { value: token };
    }
}

function checkChoices(def: CommandArgDef, value: ArgValue): string | undefined {
    if (!def.choices || def.choices.length === 0) return undefined;
    if (def.choices.some((c) => c.value === value)) return undefined;
    return `<${def.name}> must be one of: ${def.choices.map((c) => String(c.value)).join(', ')}.`;
}
