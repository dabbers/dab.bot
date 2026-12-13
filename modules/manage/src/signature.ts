import type { CommandArgDef } from '@dabbot/core';

export type DefaultValue = string | number | boolean;

export interface ParsedDefinition {
    name: string;
    /** Undefined when the definition has no parameter list at all. */
    args?: CommandArgDef[];
    defaults?: Record<string, DefaultValue>;
    code: string;
}

const TYPE_ALIASES: Record<string, NonNullable<CommandArgDef['type']>> = {
    string: 'string',
    str: 'string',
    text: 'string',
    int: 'integer',
    integer: 'integer',
    number: 'number',
    num: 'number',
    float: 'number',
    bool: 'boolean',
    boolean: 'boolean',
    user: 'user',
    channel: 'channel',
};

// Lowercase so the same name is valid as a Discord slash-command option.
const PARAM_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_VARIABLES = new Set(['bot', 'ctx', 'message', 'ui']);

/** The JS variable a parameter is bound to: `start-amount` -> `startAmount`. */
export function variableFor(paramName: string): string {
    return paramName.replace(/-+([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/-/g, '');
}

/**
 * Parse `name <code>` or `name(param, count:int=1, size:s|m|l?, ...rest) <code>`.
 *
 * Parameter forms: `name` (required string), `name?` (optional), `name:type`,
 * `name:a|b|c` (choices), `name=default` (optional with a default), `...name`
 * (rest of the line; must be last). The parameter list must touch the name so
 * `addcmd x (1 + 2)` still means "command x with body (1 + 2)".
 */
export function parseDefinition(text: string): ParsedDefinition | { error: string } {
    const head = text.match(/^([^\s(]+)(\()?/);
    if (!head) return { error: 'Usage: addcmd <name>[(params)] <javascript>' };
    const name = head[1].toLowerCase();

    if (!head[2]) {
        const code = text.slice(head[1].length).trim();
        if (!code) return { error: 'Usage: addcmd <name>[(params)] <javascript>' };
        return { name, code };
    }

    const close = text.indexOf(')', head[0].length);
    if (close === -1) return { error: 'Missing ")" after the parameter list.' };
    const code = text
        .slice(close + 1)
        .trim()
        .replace(/^=>\s*/, '');
    if (!code) return { error: 'Usage: addcmd <name>(params) <javascript>' };

    const args: CommandArgDef[] = [];
    const defaults: Record<string, DefaultValue> = {};
    const variables = new Set<string>();
    const list = text.slice(head[0].length, close).trim();
    const pieces = list.length > 0 ? list.split(',').map((p) => p.trim()) : [];

    for (const [index, piece] of pieces.entries()) {
        const m = piece.match(/^(\.\.\.)?([^\s?:=]+)(\?)?(?:\s*:\s*([^=?\s]+))?(\?)?(?:\s*=\s*(.*))?$/);
        if (!m) return { error: `Could not read parameter '${piece}'.` };
        const [, rest, rawName, optA, typeText, optB, defaultText] = m;
        const paramName = rawName.toLowerCase();

        if (!PARAM_NAME.test(paramName)) return { error: `Parameter names must match [a-z][a-z0-9_-]*: '${rawName}'.` };
        const variable = variableFor(paramName);
        if (RESERVED_VARIABLES.has(variable)) return { error: `'${variable}' is already in scope; pick another parameter name.` };
        if (variables.has(variable)) return { error: `Duplicate parameter '${paramName}'.` };
        variables.add(variable);
        if (rest && index !== pieces.length - 1) return { error: `...${paramName} must be the last parameter.` };

        const def: CommandArgDef = { name: paramName };
        if (typeText) {
            if (typeText.includes('|')) {
                const choices = typeText.split('|').filter((c) => c.length > 0);
                if (choices.length < 2) return { error: `'${paramName}' needs at least two choices.` };
                def.choices = choices.map((c) => ({ label: c, value: c }));
            } else {
                const type = TYPE_ALIASES[typeText.toLowerCase()];
                if (!type) return { error: `Unknown type '${typeText}' (string, int, number, bool, user, channel, or a|b|c).` };
                if (type !== 'string') def.type = type;
            }
        }
        if (rest) def.rest = true;

        if (defaultText !== undefined) {
            const value = coerceDefault(def, defaultText.trim().replace(/^(["'])(.*)\1$/, '$2'));
            if (value === undefined) return { error: `Default for '${paramName}' does not match its type.` };
            defaults[paramName] = value;
        } else if (!optA && !optB) {
            def.required = true;
        }

        // Discord rejects a required option after an optional one, and positional text can't skip one either.
        if (def.required && args.some((a) => !a.required)) {
            return { error: `Required parameter '${paramName}' cannot follow an optional one.` };
        }
        args.push(def);
    }

    return { name, args, defaults: Object.keys(defaults).length > 0 ? defaults : undefined, code };
}

function coerceDefault(def: CommandArgDef, text: string): DefaultValue | undefined {
    if (def.choices) return def.choices.some((c) => c.value === text) ? text : undefined;
    switch (def.type ?? 'string') {
        case 'integer': {
            const n = Number(text);
            return text !== '' && Number.isInteger(n) ? n : undefined;
        }
        case 'number': {
            const n = Number(text);
            return text !== '' && !Number.isNaN(n) ? n : undefined;
        }
        case 'boolean':
            return text === 'true' ? true : text === 'false' ? false : undefined;
        default:
            return text;
    }
}

/** Render a parameter list back in the syntax `parseDefinition` accepts. */
export function formatSignature(name: string, args?: CommandArgDef[], defaults?: Record<string, DefaultValue>): string {
    if (!args) return name;
    const parts = args.map((a) => {
        let out = `${a.rest ? '...' : ''}${a.name}`;
        if (a.choices && a.choices.length > 0) out += `:${a.choices.map((c) => String(c.value)).join('|')}`;
        else if (a.type && a.type !== 'string') out += `:${a.type === 'integer' ? 'int' : a.type === 'boolean' ? 'bool' : a.type}`;
        const fallback = defaults?.[a.name];
        if (fallback !== undefined) out += `=${String(fallback)}`;
        else if (!a.required) out += '?';
        return out;
    });
    return `${name}(${parts.join(', ')})`;
}
