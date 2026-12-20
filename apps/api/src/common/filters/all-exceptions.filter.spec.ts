import { Writable } from 'node:stream';
import { BadRequestException, type ArgumentsHost } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@atlas/logger';
import { AllExceptionsFilter } from './all-exceptions.filter';

function createHostMock(url = '/ready', method = 'GET') {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ url, method }),
      getResponse: () => ({ status }),
    }),
  } as unknown as ArgumentsHost;

  return { host, status, json };
}

describe('AllExceptionsFilter', () => {
  it('sanitizes unexpected errors without leaking secrets or stack traces', () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const logger = createLogger({ service: 'api-test', level: 'info', destination });
    const filter = new AllExceptionsFilter(logger);
    const { host, status, json } = createHostMock('/api/test', 'POST');

    filter.catch(new Error('DB failed https://atlas:secret123@db.internal:8443/atlas'), host);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal server error',
        path: '/api/test',
      }),
    );
    const logOutput = chunks.join('');
    expect(logOutput).not.toContain('secret123');
    expect(logOutput).toContain('[REDACTED]');
  });

  it('preserves HttpException status codes and messages', () => {
    const logger = createLogger({ service: 'api-test', level: 'silent' });
    const filter = new AllExceptionsFilter(logger);
    const { host, status, json } = createHostMock('/health', 'GET');

    filter.catch(new BadRequestException('Invalid repository ID'), host);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: 'Invalid repository ID',
      }),
    );
  });
});
