import { describe, expect, it } from 'vitest';
import { fetchApiStatus } from './api-health';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchApiStatus', () => {
  it('returns online when /health and /ready return 200 ok', async () => {
    const snapshot = await fetchApiStatus('http://127.0.0.1:4000/', async (input) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return jsonResponse({
          status: 'ok',
          service: 'api',
          timestamp: '2026-12-18T00:00:00.000Z',
          uptimeSeconds: 5,
        });
      }
      return jsonResponse({
        status: 'ok',
        service: 'api',
        timestamp: '2026-12-18T00:00:00.000Z',
        uptimeSeconds: 5,
        dependencies: {
          database: { status: 'ok', latencyMs: 2 },
          redis: { status: 'ok', latencyMs: 1 },
        },
      });
    });

    expect(snapshot.state).toBe('online');
    expect(snapshot.readiness?.dependencies.database.status).toBe('ok');
  });

  it('returns degraded when /ready returns 503', async () => {
    const snapshot = await fetchApiStatus('http://127.0.0.1:4000', async (input) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return jsonResponse({
          status: 'ok',
          service: 'api',
          timestamp: '2026-12-18T00:00:00.000Z',
          uptimeSeconds: 5,
        });
      }
      return jsonResponse(
        {
          status: 'degraded',
          service: 'api',
          timestamp: '2026-12-18T00:00:00.000Z',
          uptimeSeconds: 5,
          dependencies: {
            database: { status: 'unconfigured', message: 'DATABASE_URL is not configured' },
            redis: { status: 'error', message: 'Redis connection failed' },
          },
        },
        503,
      );
    });

    expect(snapshot.state).toBe('degraded');
    expect(snapshot.readiness?.dependencies.database.status).toBe('unconfigured');
  });

  it('returns offline when fetch fails or returns invalid payloads', async () => {
    const offlineNetwork = await fetchApiStatus('http://127.0.0.1:4000', async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(offlineNetwork.state).toBe('offline');
    expect(offlineNetwork.liveness).toBeNull();

    const invalidPayload = await fetchApiStatus('http://127.0.0.1:4000', async () =>
      jsonResponse({ unexpected: true }),
    );
    expect(invalidPayload.state).toBe('offline');
  });
});
