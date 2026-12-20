import { createServer, type Server } from 'node:http';
import Redis from 'ioredis';
import type { AtlasLogger } from '@atlas/logger';
import type { DependencyHealth, QueueLimitsConfig, ServiceStatus } from '@atlas/shared-types';
import type { WorkerEnvConfig } from './config/env.schema';

export interface WorkerHealthPayload {
  status: ServiceStatus;
  service: 'worker';
  timestamp: string;
  uptimeSeconds: number;
  queueLimits: QueueLimitsConfig;
  dependencies: {
    redis: DependencyHealth;
  };
}

export type RedisChecker = () => Promise<DependencyHealth>;

export function createRedisChecker(
  redisUrl: string | undefined,
  logger: AtlasLogger,
): RedisChecker {
  return async (): Promise<DependencyHealth> => {
    if (!redisUrl) {
      return {
        status: 'unconfigured',
        message: 'REDIS_URL is not configured',
      };
    }

    const startedAt = Date.now();
    const redis = new Redis(redisUrl, {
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
      logger.warn({ err: error }, 'Worker Redis check failed');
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
  };
}

export interface WorkerHealthServer {
  server: Server;
  start: () => Promise<{ host: string; port: number }>;
  close: () => Promise<void>;
}

/**
 * Creates a loopback HTTP health server for the ATLAS background worker process.
 */
export function createWorkerHealthServer(options: {
  env: WorkerEnvConfig;
  logger: AtlasLogger;
  checkRedis?: RedisChecker;
}): WorkerHealthServer {
  const { env, logger } = options;
  const checkRedis = options.checkRedis ?? createRedisChecker(env.redisUrl, logger);

  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/health') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    void checkRedis()
      .then((redisHealth) => {
        const status: ServiceStatus = redisHealth.status === 'ok' ? 'ok' : 'degraded';
        const httpCode = redisHealth.status === 'error' ? 503 : 200;
        const payload: WorkerHealthPayload = {
          status,
          service: 'worker',
          timestamp: new Date().toISOString(),
          uptimeSeconds: Number(process.uptime().toFixed(2)),
          queueLimits: env.queueLimits,
          dependencies: { redis: redisHealth },
        };
        res.writeHead(httpCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Unexpected error in worker health handler');
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', service: 'worker' }));
      });
  });

  return {
    server,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(env.healthPort, env.healthHost, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const port = typeof addr === 'object' && addr !== null ? addr.port : env.healthPort;
          resolve({ host: env.healthHost, port });
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      }),
  };
}
