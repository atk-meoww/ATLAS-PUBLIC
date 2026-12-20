import { describe, expect, it } from 'vitest';
import { checkDatabaseHealth } from './index';

describe('@atlas/database health check', () => {
  it('returns ok when SELECT 1 resolves', async () => {
    const result = await checkDatabaseHealth({
      $queryRawUnsafe: async () => [{ '1': 1 }],
    });

    expect(result.status).toBe('ok');
    expect(typeof result.latencyMs).toBe('number');
  });

  it('returns sanitized error message when query fails with sensitive path or credentials in error text', async () => {
    const result = await checkDatabaseHealth({
      $queryRawUnsafe: async () => {
        throw new Error('Can not open file://atlas:secretPassword@127.0.0.1/data/atlas.db');
      },
    });

    expect(result.status).toBe('error');
    expect(result.message).toBe('Database connection failed');
    expect(result.message).not.toContain('secretPassword');
  });

  it('returns timeout error when query exceeds timeoutMs', async () => {
    const result = await checkDatabaseHealth(
      {
        $queryRawUnsafe: () => new Promise(() => undefined),
      },
      25,
    );

    expect(result.status).toBe('error');
    expect(result.message).toBe('Database health check timed out');
  });
});
