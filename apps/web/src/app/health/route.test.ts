import { describe, expect, it } from 'vitest';
import { dynamic, GET } from './route';

describe('GET /health', () => {
  it('forces dynamic rendering and returns 200 ok health payload', async () => {
    expect(dynamic).toBe('force-dynamic');

    const response = GET();
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      status: string;
      service: string;
      timestamp: string;
    };

    expect(body.status).toBe('ok');
    expect(body.service).toBe('web');
    expect(typeof body.timestamp).toBe('string');
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  });
});
