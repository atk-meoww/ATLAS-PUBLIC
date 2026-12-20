import { Inject, Injectable } from '@nestjs/common';
import { API_ENV_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

interface WindowBucket {
  timestamps: number[];
  windowMs: number;
  lastSeenAt: number;
}

const MAX_BUCKETS = 10_000;
const PRUNE_INTERVAL_MS = 60_000;
const COMMENT_WINDOW_MS = 60_000;

/**
 * Bounded sliding-window rate limiter enforcing per-user (cross-socket), per-socket,
 * and per-minute comment creation quotas across Socket.IO and REST endpoints.
 */
@Injectable()
export class CollaborationRateLimiter {
  private readonly buckets = new Map<string, WindowBucket>();
  private lastPrunedAt = 0;

  constructor(
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  private pruneStale(nowMs: number): void {
    const shouldPrune =
      this.buckets.size > MAX_BUCKETS || nowMs - this.lastPrunedAt >= PRUNE_INTERVAL_MS;
    if (!shouldPrune) {
      return;
    }

    this.lastPrunedAt = nowMs;
    for (const [key, bucket] of this.buckets.entries()) {
      const cutoff = nowMs - bucket.windowMs;
      while (bucket.timestamps.length > 0 && (bucket.timestamps[0] ?? 0) <= cutoff) {
        bucket.timestamps.shift();
      }
      if (bucket.timestamps.length === 0 && nowMs - bucket.lastSeenAt >= bucket.windowMs) {
        this.buckets.delete(key);
      }
    }

    while (this.buckets.size > MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }

  private trimBucket(bucket: WindowBucket, nowMs: number): void {
    const cutoff = nowMs - bucket.windowMs;
    while (bucket.timestamps.length > 0 && (bucket.timestamps[0] ?? 0) <= cutoff) {
      bucket.timestamps.shift();
    }
    bucket.lastSeenAt = nowMs;
  }

  private getOrCreateBucket(key: string, windowMs: number, nowMs: number): WindowBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [], windowMs, lastSeenAt: nowMs };
      this.buckets.set(key, bucket);
    } else {
      bucket.windowMs = windowMs;
      this.trimBucket(bucket, nowMs);
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private checkOnly(
    key: string,
    windowMs: number,
    maxEvents: number,
    nowMs: number,
  ): RateLimitResult {
    const bucket = this.getOrCreateBucket(key, windowMs, nowMs);
    if (bucket.timestamps.length >= maxEvents) {
      const oldest = bucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + windowMs - nowMs);
      return { allowed: false, retryAfterMs };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  private record(key: string, windowMs: number, nowMs: number): void {
    const bucket = this.getOrCreateBucket(key, windowMs, nowMs);
    bucket.timestamps.push(nowMs);
  }

  /**
   * Enforces sliding-window event rate limits keyed by BOTH `${userId}` (across all sockets
   * to prevent multi-tab bypass) AND `${userId}:${socketId}`.
   */
  consumeSocketEvent(userId: string, socketId: string): RateLimitResult {
    const nowMs = this.nowFn();
    this.pruneStale(nowMs);

    const windowMs = this.env.collaboration.rateLimitWindowMs;
    const maxEvents = this.env.collaboration.rateLimitMaxEvents;
    const userKey = `user:${userId}`;
    const socketKey = `sock:${userId}:${socketId}`;

    const userCheck = this.checkOnly(userKey, windowMs, maxEvents, nowMs);
    if (!userCheck.allowed) {
      return userCheck;
    }

    const socketCheck = this.checkOnly(socketKey, windowMs, maxEvents, nowMs);
    if (!socketCheck.allowed) {
      return socketCheck;
    }

    this.record(userKey, windowMs, nowMs);
    this.record(socketKey, windowMs, nowMs);
    return { allowed: true, retryAfterMs: 0 };
  }

  /**
   * Enforces per-minute comment creation quota keyed by `${workspaceId}:${userId}:comment`.
   */
  consumeCommentCreate(workspaceId: string, userId: string): RateLimitResult {
    const nowMs = this.nowFn();
    this.pruneStale(nowMs);

    const key = `${workspaceId}:${userId}:comment`;
    const maxComments = this.env.collaboration.commentMaxPerMinute;
    const check = this.checkOnly(key, COMMENT_WINDOW_MS, maxComments, nowMs);
    if (!check.allowed) {
      return check;
    }
    this.record(key, COMMENT_WINDOW_MS, nowMs);
    return { allowed: true, retryAfterMs: 0 };
  }

  reset(): void {
    this.buckets.clear();
    this.lastPrunedAt = 0;
  }
}
