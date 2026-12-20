import { randomBytes } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import type { AtlasLogger } from '@atlas/logger';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';

export type AuthRateLimitAction = 'login' | 'register';
export type AuthRateLimitScope = 'ip' | 'account';

export type AuthRateLimitCheckResult =
  | {
      allowed: true;
      retryAfterMs: 0;
      retryAfterSeconds: 0;
    }
  | {
      allowed: false;
      scope: AuthRateLimitScope;
      retryAfterMs: number;
      retryAfterSeconds: number;
    };

export interface RedisEvalLike {
  status?: string;
  connect(): Promise<unknown>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface WindowBucket {
  timestamps: number[];
  windowMs: number;
  lastSeenAt: number;
}

const MAX_IN_MEMORY_KEYS = 10_000;
const PRUNE_INTERVAL_MS = 60_000;
const REDIS_RETRY_COOLDOWN_MS = 30_000;

const SLIDING_WINDOW_LUA = `
local ipKey = KEYS[1]
local acctKey = KEYS[2]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxAttempts = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - windowMs

redis.call('ZREMRANGEBYSCORE', ipKey, '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', acctKey, '-inf', cutoff)

local ipCount = redis.call('ZCARD', ipKey)
if ipCount >= maxAttempts then
  local oldest = redis.call('ZRANGE', ipKey, 0, 0, 'WITHSCORES')
  local oldestScore = tonumber(oldest[2]) or now
  local retryAfterMs = math.max(1, oldestScore + windowMs - now)
  return {0, 'ip', retryAfterMs}
end

local acctCount = redis.call('ZCARD', acctKey)
if acctCount >= maxAttempts then
  local oldest = redis.call('ZRANGE', acctKey, 0, 0, 'WITHSCORES')
  local oldestScore = tonumber(oldest[2]) or now
  local retryAfterMs = math.max(1, oldestScore + windowMs - now)
  return {0, 'account', retryAfterMs}
end

redis.call('ZADD', ipKey, now, member)
redis.call('PEXPIRE', ipKey, windowMs)
redis.call('ZADD', acctKey, now, member)
redis.call('PEXPIRE', acctKey, windowMs)
return {1, '', 0}
`;

export class AuthRateLimitException extends HttpException {
  constructor(
    public readonly retryAfterSeconds: number,
    message = 'Too many authentication attempts; please try again later',
  ) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        message,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * Sliding-window rate limiter for `/auth/login` and `/auth/register`, enforcing both
 * per-IP and per-lowercased-email quotas via atomic Redis ZSET/Lua when `REDIS_URL` is
 * configured, with a bounded in-memory sliding-window fallback when Redis is unset or unavailable.
 */
@Injectable()
export class AuthRateLimiterService implements OnModuleInit, OnModuleDestroy {
  private readonly buckets = new Map<string, WindowBucket>();
  private lastPrunedAt = 0;
  private redis: RedisEvalLike | null = null;
  private redisRetryAfterMs = 0;
  private destroyed = false;

  constructor(
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  async onModuleInit(): Promise<void> {
    const redisUrl = this.env.redisUrl?.trim();
    if (!redisUrl) {
      return;
    }

    await this.tryConnectRedis(redisUrl);
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    const client = this.redis;
    this.redis = null;
    if (client) {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }
  }

  private async tryConnectRedis(redisUrl: string): Promise<RedisEvalLike | null> {
    if (this.destroyed) {
      return null;
    }

    const nowMs = this.nowFn();
    if (this.redis && this.redis.status === 'ready') {
      return this.redis;
    }
    if (nowMs < this.redisRetryAfterMs) {
      return null;
    }

    try {
      if (!this.redis) {
        const client = new Redis(redisUrl, {
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
          lazyConnect: true,
          enableOfflineQueue: false,
          retryStrategy: () => null,
        });
        client.on('error', (error: unknown) => {
          this.logger?.warn(
            { errorMessage: error instanceof Error ? error.message : String(error) },
            'AuthRateLimiterService Redis client error',
          );
        });
        this.redis = client;
      }

      if (this.redis.status !== 'ready') {
        await this.redis.connect();
      }
      return this.redis;
    } catch (error) {
      this.redisRetryAfterMs = nowMs + REDIS_RETRY_COOLDOWN_MS;
      const failedClient = this.redis;
      this.redis = null;
      if (failedClient) {
        try {
          failedClient.disconnect();
        } catch {
        }
      }
      this.logger?.warn(
        { errorMessage: error instanceof Error ? error.message : String(error) },
        'AuthRateLimiterService Redis unavailable; using bounded in-memory limiter',
      );
      return null;
    }
  }

  private getLimits(action: AuthRateLimitAction): { maxAttempts: number; windowMs: number } {
    if (action === 'register') {
      return {
        maxAttempts: this.env.authRateLimit.registerMax,
        windowMs: this.env.authRateLimit.registerWindowMs,
      };
    }
    return {
      maxAttempts: this.env.authRateLimit.loginMax,
      windowMs: this.env.authRateLimit.loginWindowMs,
    };
  }

  async consumeAttempt(
    action: AuthRateLimitAction,
    clientIp: string,
    email: string,
  ): Promise<AuthRateLimitCheckResult> {
    const safeIp = clientIp.trim() || 'unknown';
    const normalizedEmail = email.trim().toLowerCase();
    const { maxAttempts, windowMs } = this.getLimits(action);
    const nowMs = this.nowFn();

    const ipKey = `${action}:ip:${safeIp}`;
    const acctKey = `${action}:acct:${normalizedEmail}`;

    const redisUrl = this.env.redisUrl?.trim();
    if (redisUrl || this.redis) {
      const client =
        this.redis?.status === 'ready' ? this.redis : await this.tryConnectRedis(redisUrl ?? '');
      if (client) {
        try {
          const member = `${nowMs}:${randomBytes(8).toString('hex')}`;
          const rawResult = await client.eval(
            SLIDING_WINDOW_LUA,
            2,
            `atlas:auth-rl:${ipKey}`,
            `atlas:auth-rl:${acctKey}`,
            String(nowMs),
            String(windowMs),
            String(maxAttempts),
            member,
          );
          if (Array.isArray(rawResult) && rawResult.length >= 3) {
            const allowed = Number(rawResult[0]) === 1;
            if (allowed) {
              return { allowed: true, retryAfterMs: 0, retryAfterSeconds: 0 };
            }
            const scope: AuthRateLimitScope = rawResult[1] === 'account' ? 'account' : 'ip';
            const retryAfterMs = Math.max(1, Number(rawResult[2]) || windowMs);
            const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
            return { allowed: false, scope, retryAfterMs, retryAfterSeconds };
          }
        } catch (error) {
          this.redisRetryAfterMs = nowMs + REDIS_RETRY_COOLDOWN_MS;
          this.logger?.warn(
            { errorMessage: error instanceof Error ? error.message : String(error) },
            'AuthRateLimiterService Redis eval failed; falling back to in-memory limiter',
          );
        }
      }
    }

    return this.consumeInMemory(ipKey, acctKey, maxAttempts, windowMs, nowMs);
  }

  private pruneStale(nowMs: number): void {
    const shouldPrune =
      this.buckets.size > MAX_IN_MEMORY_KEYS || nowMs - this.lastPrunedAt >= PRUNE_INTERVAL_MS;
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

    while (this.buckets.size > MAX_IN_MEMORY_KEYS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }

  private getOrCreateBucket(key: string, windowMs: number, nowMs: number): WindowBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [], windowMs, lastSeenAt: nowMs };
      this.buckets.set(key, bucket);
    } else {
      bucket.windowMs = windowMs;
      const cutoff = nowMs - windowMs;
      while (bucket.timestamps.length > 0 && (bucket.timestamps[0] ?? 0) <= cutoff) {
        bucket.timestamps.shift();
      }
      bucket.lastSeenAt = nowMs;
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private consumeInMemory(
    ipKey: string,
    acctKey: string,
    maxAttempts: number,
    windowMs: number,
    nowMs: number,
  ): AuthRateLimitCheckResult {
    this.pruneStale(nowMs);

    const ipBucket = this.getOrCreateBucket(ipKey, windowMs, nowMs);
    if (ipBucket.timestamps.length >= maxAttempts) {
      const oldest = ipBucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + windowMs - nowMs);
      return {
        allowed: false,
        scope: 'ip',
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    const acctBucket = this.getOrCreateBucket(acctKey, windowMs, nowMs);
    if (acctBucket.timestamps.length >= maxAttempts) {
      const oldest = acctBucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + windowMs - nowMs);
      return {
        allowed: false,
        scope: 'account',
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    ipBucket.timestamps.push(nowMs);
    acctBucket.timestamps.push(nowMs);

    while (this.buckets.size > MAX_IN_MEMORY_KEYS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.buckets.delete(oldestKey);
    }

    return { allowed: true, retryAfterMs: 0, retryAfterSeconds: 0 };
  }

  resetInMemory(): void {
    this.buckets.clear();
    this.lastPrunedAt = 0;
  }
}
