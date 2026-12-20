import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import {
  checkDatabaseHealth,
  createPrismaClient,
  initializeSqliteDatabase,
  type DatabaseHealthClient,
  type PrismaClient,
} from '@atlas/database';
import type { AtlasLogger } from '@atlas/logger';
import type {
  DependencyHealth,
  HealthCheckResponse,
  ReadinessCheckResponse,
} from '@atlas/shared-types';
import type { ApiEnvConfig } from '../config/env.schema';

@Injectable()
export class HealthService implements OnModuleInit, OnModuleDestroy {
  private readonly prismaClient?: PrismaClient;

  constructor(
    private readonly env: ApiEnvConfig,
    private readonly logger: AtlasLogger,
    private readonly dbClientOverride?: DatabaseHealthClient,
  ) {
    if (!dbClientOverride && env.databaseUrl) {
      this.prismaClient = createPrismaClient(env.databaseUrl);
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.prismaClient) {
      await initializeSqliteDatabase(this.prismaClient);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.prismaClient) {
      await this.prismaClient.$disconnect();
    }
  }

  getLiveness(): HealthCheckResponse {
    return {
      status: 'ok',
      service: 'api',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Number(process.uptime().toFixed(2)),
    };
  }

  async getReadiness(): Promise<ReadinessCheckResponse> {
    const [database, redis] = await Promise.all([this.checkDatabase(), this.checkRedis()]);
    const allOk = database.status === 'ok' && redis.status === 'ok';

    return {
      status: allOk ? 'ok' : 'degraded',
      service: 'api',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Number(process.uptime().toFixed(2)),
      dependencies: {
        database,
        redis,
      },
    };
  }

  private async checkDatabase(): Promise<DependencyHealth> {
    const client = this.dbClientOverride ?? this.prismaClient;
    if (!client) {
      return {
        status: 'unconfigured',
        message: 'DATABASE_URL is not configured',
      };
    }
    return checkDatabaseHealth(client, 1500);
  }

  private async checkRedis(): Promise<DependencyHealth> {
    if (!this.env.redisUrl) {
      return {
        status: 'unconfigured',
        message: 'REDIS_URL is not configured',
      };
    }

    const startedAt = Date.now();
    const redis = new Redis(this.env.redisUrl, {
      lazyConnect: true,
      connectTimeout: 1500,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
    });
    redis.on('error', () => {
    });

    try {
      await redis.connect();
      await redis.ping();
      return {
        status: 'ok',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      this.logger.warn({ err: error }, 'Redis readiness check failed');
      return {
        status: 'error',
        latencyMs: Date.now() - startedAt,
        message: 'Redis connection failed',
      };
    } finally {
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    }
  }
}
