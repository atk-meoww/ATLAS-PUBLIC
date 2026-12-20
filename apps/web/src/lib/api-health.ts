import { healthCheckResponseSchema, readinessCheckResponseSchema } from '@atlas/contracts';
import type { HealthCheckResponse, ReadinessCheckResponse } from '@atlas/shared-types';

export type ApiConnectionState = 'online' | 'degraded' | 'offline';

export interface ApiStatusSnapshot {
  state: ApiConnectionState;
  liveness: HealthCheckResponse | null;
  readiness: ReadinessCheckResponse | null;
  message: string;
}

export type FetchLike = typeof fetch;

/**
 * Queries the ATLAS API /health and /ready endpoints and validates responses strictly.
 */
export async function fetchApiStatus(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<ApiStatusSnapshot> {
  const normalizedBase = baseUrl.replace(/\/+$/, '');

  try {
    const [healthRes, readyRes] = await Promise.all([
      fetchImpl(`${normalizedBase}/health`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2000),
      }),
      fetchImpl(`${normalizedBase}/ready`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2000),
      }),
    ]);

    const healthJson: unknown = await healthRes.json();
    const readyJson: unknown = await readyRes.json();

    const liveness = healthCheckResponseSchema.parse(healthJson);
    const readiness = readinessCheckResponseSchema.parse(readyJson);

    if (readyRes.ok && readiness.status === 'ok') {
      return {
        state: 'online',
        liveness,
        readiness,
        message: 'API and all configured infrastructure dependencies are healthy.',
      };
    }

    return {
      state: 'degraded',
      liveness,
      readiness,
      message: 'API is reachable, but database or Redis is unconfigured or unavailable.',
    };
  } catch {
    return {
      state: 'offline',
      liveness: null,
      readiness: null,
      message: 'ATLAS API is currently unreachable. Start @atlas/api to inspect live readiness.',
    };
  }
}
