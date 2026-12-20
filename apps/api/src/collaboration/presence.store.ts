import Redis from 'ioredis';
import type { AtlasLogger } from '@atlas/logger';
import type {
  CollaborationCommentTargetType,
  PresenceEntry,
  WorkspaceRole,
} from '@atlas/shared-types';

export const PRESENCE_STORE_PORT = Symbol('PRESENCE_STORE_PORT');

export interface UpsertPresenceInput {
  workspaceId: string;
  userId: string;
  socketId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  activeTargetType?: CollaborationCommentTargetType | null;
  activeTargetId?: string | null;
}

export interface PresenceStorePort {
  upsert(input: UpsertPresenceInput): Promise<void>;
  removeSocket(workspaceId: string, userId: string, socketId: string): Promise<void>;
  removeSocketFromAll(socketId: string): Promise<string[]>;
  removeUserFromWorkspace(workspaceId: string, userId: string): Promise<void>;
  getOnlineUsers(workspaceId: string): Promise<PresenceEntry[]>;
  close?(): Promise<void>;
}

interface StoredPresenceRecord {
  workspaceId: string;
  userId: string;
  socketId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  activeTargetType: CollaborationCommentTargetType | null;
  activeTargetId: string | null;
  lastSeenAt: string;
  expiresAtMs: number;
}

interface RedisMemberRef {
  u: string;
  s: string;
}

interface RedisSocketWorkspaceRef {
  w: string;
  u: string;
}

function isValidStoredPresenceRecord(
  value: unknown,
): value is Omit<StoredPresenceRecord, 'expiresAtMs'> {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.workspaceId === 'string' &&
    rec.workspaceId.length > 0 &&
    typeof rec.userId === 'string' &&
    rec.userId.length > 0 &&
    typeof rec.socketId === 'string' &&
    rec.socketId.length > 0 &&
    typeof rec.displayName === 'string' &&
    typeof rec.email === 'string' &&
    typeof rec.role === 'string' &&
    typeof rec.lastSeenAt === 'string'
  );
}

function aggregatePresenceRecords(records: readonly StoredPresenceRecord[]): PresenceEntry[] {
  const byUser = new Map<string, StoredPresenceRecord>();
  for (const record of records) {
    const existing = byUser.get(record.userId);
    if (!existing) {
      byUser.set(record.userId, record);
      continue;
    }

    const recordTime = Date.parse(record.lastSeenAt);
    const existingTime = Date.parse(existing.lastSeenAt);
    if (recordTime >= existingTime) {
      byUser.set(record.userId, {
        ...record,
        activeTargetType: record.activeTargetType ?? existing.activeTargetType,
        activeTargetId: record.activeTargetId ?? existing.activeTargetId,
      });
    } else if (existing.activeTargetId === null && record.activeTargetId !== null) {
      byUser.set(record.userId, {
        ...existing,
        activeTargetType: record.activeTargetType,
        activeTargetId: record.activeTargetId,
      });
    }
  }

  return Array.from(byUser.values())
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId))
    .map((record) => ({
      userId: record.userId,
      displayName: record.displayName,
      email: record.email,
      role: record.role,
      status: 'online',
      activeTargetType: record.activeTargetType,
      activeTargetId: record.activeTargetId,
      lastSeenAt: record.lastSeenAt,
    }));
}

/**
 * Single-instance / offline test presence store enforcing the same per-socket TTL
 * and automatic expiration pruning semantics as RedisPresenceStore.
 */
export class InMemoryPresenceStore implements PresenceStorePort {
  private readonly workspaces = new Map<string, Map<string, StoredPresenceRecord>>();
  private readonly socketIndex = new Map<string, Set<string>>();

  constructor(
    private readonly ttlSeconds: number,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  private socketCompositeKey(userId: string, socketId: string): string {
    return JSON.stringify([userId, socketId]);
  }

  private socketIndexEntry(workspaceId: string, userId: string): string {
    return JSON.stringify([workspaceId, userId]);
  }

  private pruneExpired(nowMs: number): void {
    for (const [workspaceId, entries] of this.workspaces.entries()) {
      for (const [key, record] of entries.entries()) {
        if (record.expiresAtMs <= nowMs) {
          entries.delete(key);
          const sockSet = this.socketIndex.get(record.socketId);
          if (sockSet) {
            sockSet.delete(this.socketIndexEntry(workspaceId, record.userId));
            if (sockSet.size === 0) {
              this.socketIndex.delete(record.socketId);
            }
          }
        }
      }
      if (entries.size === 0) {
        this.workspaces.delete(workspaceId);
      }
    }
  }

  async upsert(input: UpsertPresenceInput): Promise<void> {
    const nowMs = this.nowFn();
    this.pruneExpired(nowMs);

    const activeTargetType = input.activeTargetType ?? null;
    const activeTargetId = input.activeTargetId ?? null;
    const record: StoredPresenceRecord = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      socketId: input.socketId,
      displayName: input.displayName,
      email: input.email,
      role: input.role,
      activeTargetType,
      activeTargetId,
      lastSeenAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + this.ttlSeconds * 1000,
    };

    let wsMap = this.workspaces.get(input.workspaceId);
    if (!wsMap) {
      wsMap = new Map();
      this.workspaces.set(input.workspaceId, wsMap);
    }
    wsMap.set(this.socketCompositeKey(input.userId, input.socketId), record);

    let sockSet = this.socketIndex.get(input.socketId);
    if (!sockSet) {
      sockSet = new Set();
      this.socketIndex.set(input.socketId, sockSet);
    }
    sockSet.add(this.socketIndexEntry(input.workspaceId, input.userId));
  }

  async removeSocket(workspaceId: string, userId: string, socketId: string): Promise<void> {
    const wsMap = this.workspaces.get(workspaceId);
    if (wsMap) {
      wsMap.delete(this.socketCompositeKey(userId, socketId));
      if (wsMap.size === 0) {
        this.workspaces.delete(workspaceId);
      }
    }

    const sockSet = this.socketIndex.get(socketId);
    if (sockSet) {
      sockSet.delete(this.socketIndexEntry(workspaceId, userId));
      if (sockSet.size === 0) {
        this.socketIndex.delete(socketId);
      }
    }
  }

  async removeSocketFromAll(socketId: string): Promise<string[]> {
    const sockSet = this.socketIndex.get(socketId);
    if (!sockSet) {
      return [];
    }

    const affectedWorkspaces = new Set<string>();
    for (const encoded of Array.from(sockSet)) {
      const [workspaceId, userId] = JSON.parse(encoded) as [string, string];
      affectedWorkspaces.add(workspaceId);
      const wsMap = this.workspaces.get(workspaceId);
      if (wsMap) {
        wsMap.delete(this.socketCompositeKey(userId, socketId));
        if (wsMap.size === 0) {
          this.workspaces.delete(workspaceId);
        }
      }
    }

    this.socketIndex.delete(socketId);
    return Array.from(affectedWorkspaces);
  }

  async removeUserFromWorkspace(workspaceId: string, userId: string): Promise<void> {
    const wsMap = this.workspaces.get(workspaceId);
    if (!wsMap) {
      return;
    }

    for (const [key, record] of Array.from(wsMap.entries())) {
      if (record.userId === userId) {
        wsMap.delete(key);
        const sockSet = this.socketIndex.get(record.socketId);
        if (sockSet) {
          sockSet.delete(this.socketIndexEntry(workspaceId, userId));
          if (sockSet.size === 0) {
            this.socketIndex.delete(record.socketId);
          }
        }
      }
    }

    if (wsMap.size === 0) {
      this.workspaces.delete(workspaceId);
    }
  }

  async getOnlineUsers(workspaceId: string): Promise<PresenceEntry[]> {
    const nowMs = this.nowFn();
    this.pruneExpired(nowMs);

    const wsMap = this.workspaces.get(workspaceId);
    if (!wsMap) {
      return [];
    }
    return aggregatePresenceRecords(Array.from(wsMap.values()));
  }
}

/**
 * Distributed Redis-backed presence store using ioredis TTL keys per
 * (workspaceId, userId, socketId) and automatic stale-member pruning on reads.
 */
export class RedisPresenceStore implements PresenceStorePort {
  private readonly redis: Redis;

  constructor(
    redisUrl: string,
    private readonly ttlSeconds: number,
    private readonly logger?: AtlasLogger,
  ) {
    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      connectTimeout: 5000,
      lazyConnect: true,
    });
    this.redis.on('error', (error: Error) => {
      this.logger?.warn({ errorMessage: error.message }, 'RedisPresenceStore client error');
    });
  }

  private socketKey(workspaceId: string, userId: string, socketId: string): string {
    return `atlas:presence:ws:${workspaceId}:u:${userId}:s:${socketId}`;
  }

  private workspaceSetKey(workspaceId: string): string {
    return `atlas:presence:ws:${workspaceId}:members`;
  }

  private socketSetKey(socketId: string): string {
    return `atlas:presence:sock:${socketId}`;
  }

  async upsert(input: UpsertPresenceInput): Promise<void> {
    const nowIso = new Date().toISOString();
    const record: Omit<StoredPresenceRecord, 'expiresAtMs'> = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      socketId: input.socketId,
      displayName: input.displayName,
      email: input.email,
      role: input.role,
      activeTargetType: input.activeTargetType ?? null,
      activeTargetId: input.activeTargetId ?? null,
      lastSeenAt: nowIso,
    };

    const sKey = this.socketKey(input.workspaceId, input.userId, input.socketId);
    const wsKey = this.workspaceSetKey(input.workspaceId);
    const sockKey = this.socketSetKey(input.socketId);
    const memberRef = JSON.stringify({
      u: input.userId,
      s: input.socketId,
    } satisfies RedisMemberRef);
    const sockRef = JSON.stringify({
      w: input.workspaceId,
      u: input.userId,
    } satisfies RedisSocketWorkspaceRef);

    const pipeline = this.redis.pipeline();
    pipeline.set(sKey, JSON.stringify(record), 'EX', this.ttlSeconds);
    pipeline.sadd(wsKey, memberRef);
    pipeline.expire(wsKey, this.ttlSeconds * 2);
    pipeline.sadd(sockKey, sockRef);
    pipeline.expire(sockKey, this.ttlSeconds * 2);
    await pipeline.exec();
  }

  async removeSocket(workspaceId: string, userId: string, socketId: string): Promise<void> {
    const sKey = this.socketKey(workspaceId, userId, socketId);
    const wsKey = this.workspaceSetKey(workspaceId);
    const sockKey = this.socketSetKey(socketId);
    const memberRef = JSON.stringify({ u: userId, s: socketId } satisfies RedisMemberRef);
    const sockRef = JSON.stringify({ w: workspaceId, u: userId } satisfies RedisSocketWorkspaceRef);

    const pipeline = this.redis.pipeline();
    pipeline.del(sKey);
    pipeline.srem(wsKey, memberRef);
    pipeline.srem(sockKey, sockRef);
    await pipeline.exec();
  }

  async removeSocketFromAll(socketId: string): Promise<string[]> {
    const sockKey = this.socketSetKey(socketId);
    const refs = await this.redis.smembers(sockKey);
    if (refs.length === 0) {
      await this.redis.del(sockKey);
      return [];
    }

    const affectedWorkspaces = new Set<string>();
    const pipeline = this.redis.pipeline();

    for (const raw of refs) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          parsed &&
          typeof parsed === 'object' &&
          'w' in parsed &&
          'u' in parsed &&
          typeof (parsed as { w: unknown }).w === 'string' &&
          typeof (parsed as { u: unknown }).u === 'string' &&
          (parsed as { w: string }).w.length > 0 &&
          (parsed as { u: string }).u.length > 0
        ) {
          const ref = parsed as RedisSocketWorkspaceRef;
          affectedWorkspaces.add(ref.w);
          pipeline.del(this.socketKey(ref.w, ref.u, socketId));
          pipeline.srem(
            this.workspaceSetKey(ref.w),
            JSON.stringify({ u: ref.u, s: socketId } satisfies RedisMemberRef),
          );
        }
      } catch {
      }
    }

    pipeline.del(sockKey);
    await pipeline.exec();
    return Array.from(affectedWorkspaces);
  }

  async removeUserFromWorkspace(workspaceId: string, userId: string): Promise<void> {
    const wsKey = this.workspaceSetKey(workspaceId);
    const members = await this.redis.smembers(wsKey);
    if (members.length === 0) {
      return;
    }

    const pipeline = this.redis.pipeline();
    let changed = false;

    for (const raw of members) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          parsed &&
          typeof parsed === 'object' &&
          'u' in parsed &&
          's' in parsed &&
          typeof (parsed as { u: unknown }).u === 'string' &&
          typeof (parsed as { s: unknown }).s === 'string' &&
          (parsed as { u: string }).u === userId &&
          (parsed as { s: string }).s.length > 0
        ) {
          const ref = parsed as RedisMemberRef;
          changed = true;
          pipeline.del(this.socketKey(workspaceId, ref.u, ref.s));
          pipeline.srem(wsKey, raw);
          pipeline.srem(
            this.socketSetKey(ref.s),
            JSON.stringify({ w: workspaceId, u: ref.u } satisfies RedisSocketWorkspaceRef),
          );
        }
      } catch {
        changed = true;
        pipeline.srem(wsKey, raw);
      }
    }

    if (changed) {
      await pipeline.exec();
    }
  }

  async getOnlineUsers(workspaceId: string): Promise<PresenceEntry[]> {
    const wsKey = this.workspaceSetKey(workspaceId);
    const members = await this.redis.smembers(wsKey);
    if (members.length === 0) {
      return [];
    }

    const parsedRefs: Array<{ raw: string; ref: RedisMemberRef }> = [];
    const staleRaws: string[] = [];

    for (const raw of members) {
      try {
        const ref = JSON.parse(raw) as unknown;
        if (
          ref &&
          typeof ref === 'object' &&
          'u' in ref &&
          's' in ref &&
          typeof (ref as { u: unknown }).u === 'string' &&
          typeof (ref as { s: unknown }).s === 'string' &&
          (ref as { u: string }).u.length > 0 &&
          (ref as { s: string }).s.length > 0
        ) {
          parsedRefs.push({ raw, ref: ref as RedisMemberRef });
        } else {
          staleRaws.push(raw);
        }
      } catch {
        staleRaws.push(raw);
      }
    }

    const keys = parsedRefs.map((item) => this.socketKey(workspaceId, item.ref.u, item.ref.s));
    const values = keys.length > 0 ? await this.redis.mget(...keys) : [];
    const activeRecords: StoredPresenceRecord[] = [];
    const staleSocketKeys: string[] = [];

    for (let i = 0; i < parsedRefs.length; i += 1) {
      const val = values[i];
      const item = parsedRefs[i];
      if (!item) {
        continue;
      }
      if (!val) {
        staleRaws.push(item.raw);
        continue;
      }
      try {
        const parsed = JSON.parse(val) as unknown;
        if (isValidStoredPresenceRecord(parsed)) {
          activeRecords.push({
            ...parsed,
            expiresAtMs: Date.now() + this.ttlSeconds * 1000,
          });
        } else {
          staleRaws.push(item.raw);
          staleSocketKeys.push(this.socketKey(workspaceId, item.ref.u, item.ref.s));
        }
      } catch {
        staleRaws.push(item.raw);
        staleSocketKeys.push(this.socketKey(workspaceId, item.ref.u, item.ref.s));
      }
    }

    if (staleRaws.length > 0) {
      await this.redis.srem(wsKey, ...staleRaws);
    }
    if (staleSocketKeys.length > 0) {
      await this.redis.del(...staleSocketKeys);
    }

    return aggregatePresenceRecords(activeRecords);
  }

  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}
