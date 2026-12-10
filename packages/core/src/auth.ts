import type { Logger } from './logger';
import type { JsonStore } from './storage';
import type { ChatUser } from './types';

/**
 * Levels: 1 = everyone, 2 = trusted, 3 = admin.
 * Owners come from config (can't lock yourself out); everything else is a
 * persisted grant keyed by stable platform user id — so admins can add admins.
 */
export const MAX_LEVEL = 3;

export interface OwnerConfig {
    endpoint: string;
    /** Stable platform user id (Discord snowflake, Telegram id, lowercased IRC nick). */
    userId?: string;
    /** Platform-verified account (IRC services). Preferred over name. */
    account?: string;
    /** Display-name match. Spoofable on IRC — last resort. */
    name?: string;
}

export interface GrantRecord {
    level: number;
    grantedBy: string;
    at: string;
}

export interface Granter {
    user: ChatUser;
    level: number;
    isOwner: boolean;
}

export class AuthService {
    constructor(
        private readonly store: JsonStore,
        private readonly owners: OwnerConfig[],
        private readonly log: Logger,
    ) {}

    isOwner(endpointId: string, user: ChatUser): boolean {
        return this.owners.some((o) => {
            if (o.endpoint !== endpointId) return false;
            if (o.userId !== undefined) return o.userId === user.id;
            if (o.account !== undefined) return user.account !== undefined && o.account.toLowerCase() === user.account.toLowerCase();
            if (o.name !== undefined) return o.name.toLowerCase() === user.name.toLowerCase();
            return false;
        });
    }

    levelFor(endpointId: string, user: ChatUser): number {
        if (this.isOwner(endpointId, user)) return MAX_LEVEL;
        const grant = this.store.get<GrantRecord>(this.key(endpointId, user.id));
        return grant?.level ?? 1;
    }

    /** Highest level the granter may assign: owners can grant up to 3, others strictly below their own. */
    maxGrantable(granter: Granter): number {
        return granter.isOwner ? MAX_LEVEL : granter.level - 1;
    }

    grant(endpointId: string, targetUserId: string, level: number, granter: Granter): void {
        if (!Number.isInteger(level) || level < 1 || level > MAX_LEVEL) {
            throw new Error(`Level must be an integer between 1 and ${MAX_LEVEL}`);
        }
        const max = this.maxGrantable(granter);
        if (level > max) {
            throw new Error(`You can only grant levels up to ${max}`);
        }
        this.store.set(this.key(endpointId, targetUserId), {
            level,
            grantedBy: granter.user.id,
            at: new Date().toISOString(),
        } satisfies GrantRecord);
        this.log.info(`grant: ${endpointId}:${targetUserId} -> level ${level} (by ${granter.user.id})`);
    }

    revoke(endpointId: string, targetUserId: string, revoker: Granter): void {
        const key = this.key(endpointId, targetUserId);
        const existing = this.store.get<GrantRecord>(key);
        if (!existing) {
            throw new Error(`No grant exists for ${targetUserId} on ${endpointId}`);
        }
        if (!revoker.isOwner && existing.level >= revoker.level) {
            throw new Error('You can only revoke grants below your own level');
        }
        this.store.delete(key);
        this.log.info(`revoke: ${endpointId}:${targetUserId} (by ${revoker.user.id})`);
    }

    grants(endpointId?: string): Array<{ endpointId: string; userId: string; record: GrantRecord }> {
        return this.store
            .keys('grant:')
            .map((key) => {
                const [, ep, ...rest] = key.split(':');
                return { endpointId: ep, userId: rest.join(':'), record: this.store.get<GrantRecord>(key)! };
            })
            .filter((g) => !endpointId || g.endpointId === endpointId);
    }

    private key(endpointId: string, userId: string): string {
        return `grant:${endpointId}:${userId}`;
    }
}
