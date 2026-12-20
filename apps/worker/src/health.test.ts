import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@atlas/logger';
import { loadWorkerEnv } from './config/env.schema';
import { createWorkerHealthServer, type WorkerHealthPayload } from './health';

describe('worker health server', () => {
  let closeServer: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  it('serves GET /health with queue limits and redis dependency status', async () => {
    const env = loadWorkerEnv({ WORKER_HEALTH_PORT: '0' });
    const logger = createLogger({ service: 'worker-test', level: 'silent' });
    const healthServer = createWorkerHealthServer({
      env,
      logger,
      checkRedis: async () => ({ status: 'ok', latencyMs: 2 }),
    });
    closeServer = healthServer.close;

    const { host, port } = await healthServer.start();
    const res = await fetch(`http://${host}:${port}/health`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as WorkerHealthPayload;
    expect(body.status).toBe('ok');
    expect(body.service).toBe('worker');
    expect(body.queueLimits.maxIndexingWorkers).toBe(2);
    expect(body.dependencies.redis.status).toBe('ok');
  });

  it('returns 404 for unknown endpoints', async () => {
    const env = loadWorkerEnv({ WORKER_HEALTH_PORT: '0' });
    const logger = createLogger({ service: 'worker-test', level: 'silent' });
    const healthServer = createWorkerHealthServer({ env, logger });
    closeServer = healthServer.close;

    const { host, port } = await healthServer.start();
    const res = await fetch(`http://${host}:${port}/unknown`);
    expect(res.status).toBe(404);
  });
});
