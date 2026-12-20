import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUEUE_LIMITS,
  healthCheckResponseSchema,
  parseQueueLimitsFromEnv,
  readinessCheckResponseSchema,
} from './index';

describe('contracts', () => {
  it('returns approved default queue limits when env is empty', () => {
    expect(parseQueueLimitsFromEnv({})).toEqual(DEFAULT_QUEUE_LIMITS);
  });

  it('parses valid queue limit overrides from env strings', () => {
    const parsed = parseQueueLimitsFromEnv({
      MAX_CONCURRENT_REPO_SYNCS: '4',
      MAX_INDEXING_WORKERS: '3',
      JOB_BACKOFF_BASE_MS: '2000',
      JOB_BACKOFF_MAX_MS: '60000',
    });

    expect(parsed.maxConcurrentRepoSyncs).toBe(4);
    expect(parsed.maxIndexingWorkers).toBe(3);
    expect(parsed.jobBackoffBaseMs).toBe(2000);
    expect(parsed.jobBackoffMaxMs).toBe(60000);
  });

  it('rejects negative, non-integer, and inverted backoff limits', () => {
    expect(() => parseQueueLimitsFromEnv({ MAX_CONCURRENT_REPO_SYNCS: '0' })).toThrow();
    expect(() => parseQueueLimitsFromEnv({ MAX_JOB_RETRIES: '1.5' })).toThrow();
    expect(() =>
      parseQueueLimitsFromEnv({
        JOB_BACKOFF_BASE_MS: '10000',
        JOB_BACKOFF_MAX_MS: '5000',
      }),
    ).toThrow();
  });

  it('validates health and readiness response schemas', () => {
    const liveness = healthCheckResponseSchema.parse({
      status: 'ok',
      service: 'api',
      timestamp: new Date().toISOString(),
      uptimeSeconds: 12.5,
    });
    expect(liveness.status).toBe('ok');

    const readiness = readinessCheckResponseSchema.parse({
      ...liveness,
      status: 'degraded',
      dependencies: {
        database: { status: 'unconfigured', message: 'DATABASE_URL not configured' },
        redis: { status: 'ok', latencyMs: 3 },
      },
    });
    expect(readiness.dependencies.database.status).toBe('unconfigured');
  });
});
