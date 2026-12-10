import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthService, JsonStore, Logger, type ChatUser, type Granter } from '@dabbot/core';

const log = new Logger('test', 'error');
let dir: string;
let auth: AuthService;

const owner: ChatUser = { id: 'owner-id', name: 'dab', account: 'dab' };
const alice: ChatUser = { id: 'alice-id', name: 'alice' };
const bob: ChatUser = { id: 'bob-id', name: 'bob' };

function granter(user: ChatUser, level: number, isOwner = false): Granter {
    return { user, level, isOwner };
}

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabbot-auth-'));
    const store = new JsonStore(path.join(dir, 'auth.json'), log);
    await store.load();
    auth = new AuthService(
        store,
        [
            { endpoint: 'discord', userId: 'owner-id' },
            { endpoint: 'irc', account: 'dab' },
        ],
        log,
    );
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('AuthService', () => {
    it('owners are level 3 from config, everyone else defaults to 1', () => {
        expect(auth.levelFor('discord', owner)).toBe(3);
        expect(auth.levelFor('discord', alice)).toBe(1);
    });

    it('matches owners by verified account', () => {
        expect(auth.levelFor('irc', { id: 'whatever', name: 'dab2', account: 'DAB' })).toBe(3);
        expect(auth.levelFor('irc', { id: 'dab', name: 'dab' })).toBe(1); // no account = no owner match
    });

    it('admins can add other admins (owner grants level 3)', () => {
        auth.grant('discord', alice.id, 3, granter(owner, 3, true));
        expect(auth.levelFor('discord', alice)).toBe(3);

        // alice (granted 3, not an owner) can grant up to level 2
        auth.grant('discord', bob.id, 2, granter(alice, 3));
        expect(auth.levelFor('discord', bob)).toBe(2);
    });

    it('non-owners cannot grant at or above their own level', () => {
        auth.grant('discord', alice.id, 2, granter(owner, 3, true));
        expect(() => auth.grant('discord', bob.id, 2, granter(alice, 2))).toThrow(/up to 1/);
        expect(() => auth.grant('discord', bob.id, 3, granter(alice, 2))).toThrow(/up to 1/);
    });

    it('rejects out-of-range levels', () => {
        expect(() => auth.grant('discord', alice.id, 0, granter(owner, 3, true))).toThrow();
        expect(() => auth.grant('discord', alice.id, 4, granter(owner, 3, true))).toThrow();
        expect(() => auth.grant('discord', alice.id, 1.5, granter(owner, 3, true))).toThrow();
    });

    it('revoke removes grants, respecting level rules', () => {
        auth.grant('discord', alice.id, 3, granter(owner, 3, true));
        auth.grant('discord', bob.id, 2, granter(owner, 3, true));

        expect(() => auth.revoke('discord', alice.id, granter(bob, 2))).toThrow();
        auth.revoke('discord', bob.id, granter(alice, 3));
        expect(auth.levelFor('discord', bob)).toBe(1);
    });

    it('grants are scoped per endpoint', () => {
        auth.grant('discord', alice.id, 2, granter(owner, 3, true));
        expect(auth.levelFor('discord', alice)).toBe(2);
        expect(auth.levelFor('irc', alice)).toBe(1);
    });

    it('lists grants', () => {
        auth.grant('discord', alice.id, 2, granter(owner, 3, true));
        const grants = auth.grants('discord');
        expect(grants).toHaveLength(1);
        expect(grants[0]).toMatchObject({ endpointId: 'discord', userId: 'alice-id' });
    });
});
