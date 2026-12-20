import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@atlas/logger';
import { loadApiEnv } from '../config/env.schema';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

describe('HealthController', () => {
  it('returns 200 liveness payload on /health', () => {
    const env = loadApiEnv({});
    const logger = createLogger({ service: 'api-test', level: 'silent' });
    const service = new HealthService(env, logger);
    const controller = new HealthController(service);

    const result = controller.getHealth();
    expect(result.status).toBe('ok');
    expect(result.service).toBe('api');
  });

  it('returns 503 degraded readiness when dependencies are unconfigured', async () => {
    const env = loadApiEnv({});
    const logger = createLogger({ service: 'api-test', level: 'silent' });
    const service = new HealthService(env, logger);
    const controller = new HealthController(service);
    const res = { status: vi.fn() };

    const result = await controller.getReady(res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(result.status).toBe('degraded');
    expect(result.dependencies.database.status).toBe('unconfigured');
    expect(result.dependencies.redis.status).toBe('unconfigured');
  });

  it('returns 200 when database and redis readiness checks pass', async () => {
    const env = loadApiEnv({});
    const logger = createLogger({ service: 'api-test', level: 'silent' });
    const service = new HealthService(env, logger, {
      $queryRawUnsafe: async () => [{ ok: 1 }],
    });
    vi.spyOn(
      service as unknown as { checkRedis: () => Promise<{ status: string; latencyMs: number }> },
      'checkRedis',
    ).mockResolvedValue({ status: 'ok', latencyMs: 1 });

    const controller = new HealthController(service);
    const res = { status: vi.fn() };

    const result = await controller.getReady(res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(result.status).toBe('ok');
    expect(result.dependencies.database.status).toBe('ok');
    expect(result.dependencies.redis.status).toBe('ok');
  });
});
