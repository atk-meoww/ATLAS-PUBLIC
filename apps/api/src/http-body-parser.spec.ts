import 'reflect-metadata';
import { Body, Controller, HttpCode, HttpStatus, Module, Post, Req } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_JSON_BODY_LIMIT_BYTES, configureHttpBodyParsers } from './http-body-parser';

interface RawBodyRequestLike {
  rawBody?: Buffer;
  body?: unknown;
}

@Controller()
class TestBodyParserController {
  @Post('auth/login')
  @HttpCode(HttpStatus.OK)
  handleDefaultRoute(@Body() body: Record<string, unknown>, @Req() req: RawBodyRequestLike) {
    return {
      ok: true,
      keys: Object.keys(body ?? {}),
      hasRawBody: Buffer.isBuffer(req.rawBody),
    };
  }

  @Post('webhooks/github')
  @HttpCode(HttpStatus.OK)
  handleWebhook(@Body() body: Record<string, unknown>, @Req() req: RawBodyRequestLike) {
    return {
      ok: true,
      hasRawBody: Buffer.isBuffer(req.rawBody),
      rawBodyLength: req.rawBody?.length ?? 0,
      payloadLength: typeof body?.data === 'string' ? body.data.length : 0,
    };
  }
}

@Module({
  controllers: [TestBodyParserController],
})
class TestBodyParserModule {}

describe('configureHttpBodyParsers', () => {
  const testWebhookLimit = 2 * 1024 * 1024;
  let app: NestExpressApplication;
  let baseUrl: string;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(TestBodyParserModule, {
      logger: false,
      bodyParser: false,
      rawBody: true,
    });
    configureHttpBodyParsers(app, { githubWebhookMaxBytes: testWebhookLimit });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('accepts <= 1 MiB JSON on default routes and rejects > 1 MiB JSON with 413', async () => {
    const smallRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dev@atlas.local', password: 'secret' }),
    });
    expect(smallRes.status).toBe(200);
    await expect(smallRes.json()).resolves.toMatchObject({
      ok: true,
      keys: ['email', 'password'],
      hasRawBody: true,
    });

    const oversizedPayload = JSON.stringify({
      data: 'a'.repeat(DEFAULT_JSON_BODY_LIMIT_BYTES + 1024),
    });
    const largeRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizedPayload,
    });
    expect(largeRes.status).toBe(413);
  });

  it('allows > 1 MiB JSON on /webhooks/github with rawBody up to githubWebhookMaxBytes and rejects > limit with 413', async () => {
    const webhookPayload = JSON.stringify({ data: 'w'.repeat(1_500_000) });
    expect(Buffer.byteLength(webhookPayload, 'utf8')).toBeGreaterThan(
      DEFAULT_JSON_BODY_LIMIT_BYTES,
    );
    expect(Buffer.byteLength(webhookPayload, 'utf8')).toBeLessThan(testWebhookLimit);

    const okRes = await fetch(`${baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: webhookPayload,
    });
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toEqual({
      ok: true,
      hasRawBody: true,
      rawBodyLength: Buffer.byteLength(webhookPayload, 'utf8'),
      payloadLength: 1_500_000,
    });

    const tooLargeWebhookPayload = JSON.stringify({ data: 'w'.repeat(testWebhookLimit + 1024) });
    const tooLargeRes = await fetch(`${baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: tooLargeWebhookPayload,
    });
    expect(tooLargeRes.status).toBe(413);
  });

  it('rejects oversized urlencoded payloads (> 256kb) on default routes with 413', async () => {
    const okFormRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=dev%40atlas.local&password=secret',
    });
    expect(okFormRes.status).toBe(200);

    const oversizedFormRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `blob=${'x'.repeat(300 * 1024)}`,
    });
    expect(oversizedFormRes.status).toBe(413);
  });
});
