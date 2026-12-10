import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OwnerConfig } from './auth';
import type { LogLevel } from './logger';
import type { ModuleConfigEntry } from './module';

export interface EndpointEntry extends Record<string, unknown> {
    platform: string;
    id: string;
    commandPrefix?: string;
}

export interface AppConfig {
    logLevel?: LogLevel;
    storageDir?: string;
    owners?: OwnerConfig[];
    endpoints: EndpointEntry[];
    modules?: ModuleConfigEntry[];
}

export function loadConfig(file: string): AppConfig {
    const resolved = path.resolve(file);
    let text: string;
    try {
        text = fs.readFileSync(resolved, 'utf8');
    } catch {
        throw new Error(`Config file not found: ${resolved} (copy config.sample.v2.json to get started)`);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new Error(`Config file ${resolved} is not valid JSON: ${(err as Error).message}`);
    }

    return validateConfig(interpolateEnv(parsed, process.env, resolved), resolved);
}

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Replace `${NAME}` / `${NAME:-default}` in every string value with environment
 * variables, so secrets can live in the host's env (Docker, Dokploy, systemd)
 * instead of the config file. Unset variables without a default are an error.
 */
export function interpolateEnv<T>(value: T, env: Record<string, string | undefined> = process.env, source = 'config'): T {
    const missing = new Set<string>();
    const walk = (node: unknown): unknown => {
        if (typeof node === 'string') {
            return node.replace(ENV_REF, (_match, name: string, fallback: string | undefined) => {
                const found = env[name];
                if (found !== undefined && found !== '') return found;
                if (fallback !== undefined) return fallback;
                missing.add(name);
                return '';
            });
        }
        if (Array.isArray(node)) return node.map(walk);
        if (typeof node === 'object' && node !== null) {
            return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
        }
        return node;
    };
    const result = walk(value) as T;
    if (missing.size > 0) {
        throw new Error(`${source}: environment variable(s) not set: ${[...missing].join(', ')}`);
    }
    return result;
}

export function validateConfig(parsed: unknown, source = 'config'): AppConfig {
    if (typeof parsed !== 'object' || parsed === null) {
        throw new Error(`${source}: expected a JSON object at the top level`);
    }
    const cfg = parsed as Partial<AppConfig>;

    if (!Array.isArray(cfg.endpoints) || cfg.endpoints.length === 0) {
        throw new Error(`${source}: 'endpoints' must be a non-empty array`);
    }
    const seen = new Set<string>();
    for (const ep of cfg.endpoints) {
        if (typeof ep !== 'object' || ep === null || typeof ep.platform !== 'string' || typeof ep.id !== 'string') {
            throw new Error(`${source}: every endpoint needs string 'platform' and 'id' fields`);
        }
        if (seen.has(ep.id)) throw new Error(`${source}: duplicate endpoint id '${ep.id}'`);
        seen.add(ep.id);
    }

    if (cfg.modules !== undefined) {
        if (!Array.isArray(cfg.modules)) throw new Error(`${source}: 'modules' must be an array`);
        for (const mod of cfg.modules) {
            if (typeof mod !== 'object' || mod === null || typeof (mod as ModuleConfigEntry).name !== 'string') {
                throw new Error(`${source}: every module entry needs a string 'name'`);
            }
        }
    }

    if (cfg.owners !== undefined && !Array.isArray(cfg.owners)) {
        throw new Error(`${source}: 'owners' must be an array`);
    }

    return cfg as AppConfig;
}
