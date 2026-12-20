import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Module,
  UnauthorizedException,
} from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type { AuditLogEntry } from '@atlas/shared-types';
import {
  AUDIT_LOG_REPOSITORY,
  AuditService,
  type AuditLogRepository,
  type CreateAuditLogInput,
} from '../audit/audit.service';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv } from '../config/env.schema';
import { AuthController } from './auth.controller';
import { AuthRateLimiterService, type RedisEvalLike } from './auth-rate-limiter';
import {
  AUTH_REPOSITORY,
  type AuthRepository,
  type AuthSessionRecord,
  type AuthUserRecord,
  type CreateSessionInput,
  type CreateUserInput,
  type SessionWithUserRecord,
} from './auth.repository';
import { AuthService, hashSessionToken } from './auth.service';
import { buildClearSessionCookie, buildSessionCookie, parseCookieHeader } from './cookie.util';
import { PasswordService } from './password.service';

/**
 * In-memory test double for AuthRepository (no live SQLite required).
 */
class InMemoryAuthRepository implements AuthRepository {
  readonly users = new Map<string, AuthUserRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  private seq = 0;

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    for (const user of this.users.values()) {
      if (user.email === email) {
        return user;
      }
    }
    return null;
  }

  async findUserById(id: string): Promise<AuthUserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async createUser(input: CreateUserInput): Promise<AuthUserRecord> {
    const existing = await this.findUserByEmail(input.email);
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }
    const now = new Date();
    const user: AuthUserRecord = {
      id: `user_${++this.seq}`,
      email: input.email,
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, user);
    return user;
  }

  async createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    const session: AuthSessionRecord = {
      id: `sess_${++this.seq}`,
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      userAgent: input.userAgent ?? null,
      ipAddress: input.ipAddress ?? null,
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) {
        const user = this.users.get(session.userId);
        return user ? { session, user } : null;
      }
    }
    return null;
  }

  async findSessionById(sessionId: string): Promise<SessionWithUserRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    const user = this.users.get(session.userId);
    return user ? { session, user } : null;
  }

  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && session.revokedAt === null) {
      session.revokedAt = revokedAt;
    }
  }
}

/**
 * In-memory test double for AuditLogRepository.
 */
class InMemoryAuditLogRepository implements AuditLogRepository {
  readonly entries: AuditLogEntry[] = [];
  private seq = 0;

  async create(input: CreateAuditLogInput): Promise<AuditLogEntry> {
    const entry: AuditLogEntry = {
      id: `audit_${++this.seq}`,
      workspaceId: input.workspaceId ?? null,
      actorUserId: input.actorUserId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      metadata: input.metadata ?? null,
      createdAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  async listByWorkspace(workspaceId: string, limit: number): Promise<AuditLogEntry[]> {
    return this.entries
      .filter((entry) => entry.workspaceId === workspaceId)
      .slice(-limit)
      .reverse();
  }
}

function createAuthHarness(
  envOverrides: Record<string, string | undefined> = {},
  nowFn: () => number = () => Date.now(),
) {
  const authRepo = new InMemoryAuthRepository();
  const auditRepo = new InMemoryAuditLogRepository();
  const logger = createLogger({ service: 'api-auth-test', level: 'silent' });
  const auditService = new AuditService(auditRepo, logger);
  const passwordService = new PasswordService();
  const env = loadApiEnv({
    NODE_ENV: 'test',
    SESSION_COOKIE_NAME: 'atlas_session',
    ...envOverrides,
  });
  const rateLimiter = new AuthRateLimiterService(env, logger, nowFn);
  const authService = new AuthService(
    authRepo,
    passwordService,
    auditService,
    env,
    undefined,
    rateLimiter,
  );
  const controller = new AuthController(authService, env);
  return { authRepo, auditRepo, authService, controller, rateLimiter, passwordService, env };
}

describe('AuthService & cookie utilities', () => {
  it('registers users with lowercased email, hashed password, SHA-256 tokenHash, and rejects duplicates', async () => {
    const { authRepo, auditRepo, authService } = createAuthHarness();

    const registered = await authService.register({
      email: '  Alice@Example.COM ',
      password: 'CorrectHorseBattery99!',
      displayName: '  Alice Developer ',
    });

    expect(registered.authSession.user.email).toBe('alice@example.com');
    expect(registered.authSession.user.displayName).toBe('Alice Developer');
    expect(Buffer.from(registered.rawToken, 'base64url').length).toBe(32);

    const storedUser = await authRepo.findUserByEmail('alice@example.com');
    expect(storedUser).not.toBeNull();
    expect(storedUser?.passwordHash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(storedUser?.passwordHash).not.toContain('CorrectHorseBattery99!');

    const storedSession = authRepo.sessions.get(registered.authSession.sessionId);
    expect(storedSession?.tokenHash).toBe(hashSessionToken(registered.rawToken));
    expect(storedSession?.tokenHash).not.toBe(registered.rawToken);

    expect(auditRepo.entries).toHaveLength(1);
    expect(auditRepo.entries[0]?.action).toBe('auth.register');
    expect(JSON.stringify(auditRepo.entries)).not.toContain('CorrectHorseBattery99!');
    expect(JSON.stringify(auditRepo.entries)).not.toContain(registered.rawToken);

    await expect(
      authService.register({
        email: 'alice@example.com',
        password: 'AnotherPassword123!',
        displayName: 'Alice Clone',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('authenticates valid credentials and audits failed logins without user enumeration', async () => {
    const { auditRepo, authService } = createAuthHarness();

    await authService.register({
      email: 'bob@example.com',
      password: 'ValidPassword123!',
      displayName: 'Bob',
    });

    const loginResult = await authService.login({
      email: 'BOB@example.com',
      password: 'ValidPassword123!',
    });
    expect(loginResult.authSession.user.email).toBe('bob@example.com');

    let wrongPassError: unknown;
    try {
      await authService.login({ email: 'bob@example.com', password: 'WrongPassword!' });
    } catch (error) {
      wrongPassError = error;
    }

    let unknownUserError: unknown;
    try {
      await authService.login({ email: 'nobody@example.com', password: 'WrongPassword!' });
    } catch (error) {
      unknownUserError = error;
    }

    expect(wrongPassError).toBeInstanceOf(UnauthorizedException);
    expect(unknownUserError).toBeInstanceOf(UnauthorizedException);
    expect((wrongPassError as UnauthorizedException).message).toBe(
      (unknownUserError as UnauthorizedException).message,
    );

    const failedLogs = auditRepo.entries.filter((entry) => entry.action === 'auth.login.failed');
    expect(failedLogs).toHaveLength(2);
    expect(JSON.stringify(failedLogs)).not.toContain('WrongPassword!');
  });

  it('validates active sessions and rejects missing, expired, or revoked sessions', async () => {
    const { authRepo, auditRepo, authService } = createAuthHarness();

    const { authSession, rawToken } = await authService.register({
      email: 'carol@example.com',
      password: 'CarolPassword123!',
      displayName: 'Carol',
    });

    const active = await authService.validateSession(rawToken);
    expect(active?.auth.userId).toBe(authSession.user.id);
    expect(active?.auth.sessionId).toBe(authSession.sessionId);
    expect(active?.auth.sessionExpiresAt).toBe(
      authRepo.sessions.get(authSession.sessionId)!.expiresAt.getTime(),
    );

    await expect(authService.validateSession(undefined)).resolves.toBeNull();
    await expect(authService.validateSession('invalid-token')).resolves.toBeNull();

    const stored = authRepo.sessions.get(authSession.sessionId)!;
    stored.expiresAt = new Date(Date.now() - 1000);
    await expect(authService.validateSession(rawToken)).resolves.toBeNull();

    stored.expiresAt = new Date(Date.now() + 60_000);
    await authService.logout(rawToken);
    await expect(authService.validateSession(rawToken)).resolves.toBeNull();
    expect(auditRepo.entries.some((entry) => entry.action === 'auth.logout')).toBe(true);
  });

  it('parses cookies safely and builds hardened Set-Cookie headers', () => {
    const parsed = parseCookieHeader(
      'foo=bar; atlas_session=tok%3D123; __proto__=evil; bad=%E0%A4%A',
    );
    expect(parsed.foo).toBe('bar');
    expect(parsed.atlas_session).toBe('tok=123');
    expect(parsed.bad).toBe('%E0%A4%A');
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);

    const setCookie = buildSessionCookie({
      name: 'atlas_session',
      value: 'abc123',
      maxAgeSeconds: 3600,
      secure: true,
    });
    expect(setCookie).toBe(
      'atlas_session=abc123; HttpOnly; Path=/; SameSite=Lax; Max-Age=3600; Secure',
    );

    const clearCookie = buildClearSessionCookie({ name: 'atlas_session', secure: false });
    expect(clearCookie).toContain('atlas_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
    expect(clearCookie).not.toContain('Secure');
  });

  it('rejects malformed payloads with 400 BadRequestException at AuthController boundary', async () => {
    const { controller } = createAuthHarness();
    const res = { setHeader: () => undefined };

    await expect(
      controller.register(
        { email: 'not-an-email', password: 'short', displayName: '' },
        { headers: {} },
        res,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      controller.login({ email: 'not-an-email', password: '' }, { headers: {} }, res),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enforces per-IP login rate limit across different emails, skips password verification, sets Retry-After, and audits without password', async () => {
    const { auditRepo, controller, passwordService } = createAuthHarness({
      AUTH_LOGIN_RATE_LIMIT_MAX: '3',
      AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    const verifySpy = vi.spyOn(passwordService, 'verifyPassword');

    for (let i = 0; i < 3; i += 1) {
      const res = { setHeader: vi.fn() };
      await expect(
        controller.login(
          { email: `user${i}@example.com`, password: 'WrongPassword123!' },
          { headers: {}, ip: '203.0.113.10' },
          res,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(verifySpy).toHaveBeenCalledTimes(3);

    const headers: Record<string, string | string[]> = {};
    const throttledRes = {
      setHeader: (name: string, value: string | string[]) => {
        headers[name] = value;
      },
    };

    let rateLimitErr: unknown;
    try {
      await controller.login(
        { email: 'different@example.com', password: 'SuperSecretAttemptPassword!' },
        { headers: {}, socket: { remoteAddress: '203.0.113.10' } },
        throttledRes,
      );
    } catch (error) {
      rateLimitErr = error;
    }

    expect(rateLimitErr).toBeInstanceOf(HttpException);
    expect((rateLimitErr as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(Number(headers['Retry-After'])).toBeGreaterThanOrEqual(1);
    expect(verifySpy).toHaveBeenCalledTimes(3);

    const rateLimitAudits = auditRepo.entries.filter((e) => e.action === 'auth.login.rate_limited');
    expect(rateLimitAudits).toHaveLength(1);
    expect(rateLimitAudits[0]).toMatchObject({
      resourceType: 'auth_rate_limit',
      resourceId: null,
      metadata: {
        clientIp: '203.0.113.10',
        emailNormalized: 'different@example.com',
        scope: 'ip',
      },
    });
    expect(JSON.stringify(auditRepo.entries)).not.toContain('SuperSecretAttemptPassword!');
  });

  it('enforces per-account login rate limit across different IPs and mixed-case emails, then recovers after window', async () => {
    let fakeNow = 1_000_000;
    const { auditRepo, controller, passwordService, authService } = createAuthHarness(
      {
        AUTH_LOGIN_RATE_LIMIT_MAX: '3',
        AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      },
      () => fakeNow,
    );

    await authService.register({
      email: 'target@example.com',
      password: 'ValidTargetPassword123!',
      displayName: 'Target',
    });

    const verifySpy = vi.spyOn(passwordService, 'verifyPassword');
    const emailVariants = ['Target@Example.COM', 'target@example.com', '  TARGET@EXAMPLE.COM '];

    for (let i = 0; i < 3; i += 1) {
      const res = { setHeader: vi.fn() };
      await expect(
        controller.login(
          { email: emailVariants[i], password: 'WrongPassword123!' },
          { headers: {}, ip: `198.51.100.${i + 1}` },
          res,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(verifySpy).toHaveBeenCalledTimes(3);

    const headers: Record<string, string | string[]> = {};
    let throttledErr: unknown;
    try {
      await controller.login(
        { email: 'tArGeT@example.com', password: 'ValidTargetPassword123!' },
        { headers: {}, ip: '198.51.100.99' },
        {
          setHeader: (name: string, value: string | string[]) => {
            headers[name] = value;
          },
        },
      );
    } catch (error) {
      throttledErr = error;
    }

    expect(throttledErr).toBeInstanceOf(HttpException);
    expect((throttledErr as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(Number(headers['Retry-After'])).toBeGreaterThanOrEqual(1);
    expect(verifySpy).toHaveBeenCalledTimes(3);

    const rateLimitAudits = auditRepo.entries.filter((e) => e.action === 'auth.login.rate_limited');
    expect(rateLimitAudits).toHaveLength(1);
    expect(rateLimitAudits[0]?.metadata).toMatchObject({
      clientIp: '198.51.100.99',
      emailNormalized: 'target@example.com',
      scope: 'account',
    });
    expect(JSON.stringify(rateLimitAudits)).not.toContain('ValidTargetPassword123!');

    fakeNow += 60_001;
    const okRes = { setHeader: vi.fn() };
    const session = await controller.login(
      { email: 'Target@Example.COM', password: 'ValidTargetPassword123!' },
      { headers: {}, ip: '198.51.100.99' },
      okRes,
    );
    expect(session.user.email).toBe('target@example.com');
  });

  it('enforces POST /auth/register rate limit over HTTP independently of login limits and skips hashPassword when throttled', async () => {
    const authRepo = new InMemoryAuthRepository();
    const auditRepo = new InMemoryAuditLogRepository();
    const logger = createLogger({ service: 'api-auth-http-test', level: 'silent' });
    const env = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_REGISTER_RATE_LIMIT_MAX: '2',
      AUTH_REGISTER_RATE_LIMIT_WINDOW_MS: '60000',
      AUTH_LOGIN_RATE_LIMIT_MAX: '5',
      AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    @Module({
      controllers: [AuthController],
      providers: [
        { provide: API_ENV_TOKEN, useValue: env },
        { provide: API_LOGGER_TOKEN, useValue: logger },
        { provide: AUDIT_LOG_REPOSITORY, useValue: auditRepo },
        {
          provide: AuditService,
          inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
          useFactory: (repo: AuditLogRepository, log: AtlasLogger) => new AuditService(repo, log),
        },
        PasswordService,
        AuthRateLimiterService,
        { provide: AUTH_REPOSITORY, useValue: authRepo },
        AuthService,
      ],
    })
    class AuthHttpTestModule {}

    const app = await NestFactory.create(AuthHttpTestModule, { logger: false });
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const passwordService = app.get(PasswordService);
    const hashSpy = vi.spyOn(passwordService, 'hashPassword');

    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${baseUrl}/auth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            email: `reg${i}@example.com`,
            password: 'StrongPassword123!',
            displayName: `Reg ${i}`,
          }),
        });
        expect(res.status).toBe(201);
      }
      expect(hashSpy).toHaveBeenCalledTimes(2);

      const blockedRes = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'reg2@example.com',
          password: 'RegisterBlockedSecret99!',
          displayName: 'Reg 2',
        }),
      });
      expect(blockedRes.status).toBe(429);
      const retryAfter = blockedRes.headers.get('retry-after');
      expect(retryAfter).toBeTruthy();
      expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
      expect(hashSpy).toHaveBeenCalledTimes(2);

      const registerAudits = auditRepo.entries.filter(
        (e) => e.action === 'auth.register.rate_limited',
      );
      expect(registerAudits).toHaveLength(1);
      expect(registerAudits[0]?.metadata).toMatchObject({
        emailNormalized: 'reg2@example.com',
        scope: 'ip',
      });
      expect(JSON.stringify(registerAudits)).not.toContain('RegisterBlockedSecret99!');

      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'reg0@example.com',
          password: 'StrongPassword123!',
        }),
      });
      expect(loginRes.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('supports Redis ZSET/Lua sliding-window evaluation and falls back cleanly to in-memory when Redis errors', async () => {
    const logger = createLogger({ service: 'api-auth-rl-test', level: 'silent' });
    const env = loadApiEnv({
      NODE_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:6379',
      AUTH_LOGIN_RATE_LIMIT_MAX: '2',
      AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    let evalCalls = 0;
    let shouldFail = false;
    const fakeRedis: RedisEvalLike = {
      status: 'ready',
      connect: async () => undefined,
      eval: async () => {
        evalCalls += 1;
        if (shouldFail) {
          throw new Error('ECONNREFUSED');
        }
        return evalCalls <= 2 ? [1, '', 0] : [0, 'ip', 45_000];
      },
      quit: async () => 'OK',
      disconnect: () => undefined,
      on: () => fakeRedis,
    };

    const limiter = new AuthRateLimiterService(env, logger, () => 2_000_000);
    (limiter as unknown as { redis: RedisEvalLike }).redis = fakeRedis;

    expect(await limiter.consumeAttempt('login', '10.0.0.1', 'a@example.com')).toMatchObject({
      allowed: true,
    });
    expect(await limiter.consumeAttempt('login', '10.0.0.1', 'b@example.com')).toMatchObject({
      allowed: true,
    });
    expect(await limiter.consumeAttempt('login', '10.0.0.1', 'c@example.com')).toEqual({
      allowed: false,
      scope: 'ip',
      retryAfterMs: 45_000,
      retryAfterSeconds: 45,
    });

    shouldFail = true;
    expect(await limiter.consumeAttempt('login', '10.0.0.2', 'd@example.com')).toMatchObject({
      allowed: true,
    });
    expect(await limiter.consumeAttempt('login', '10.0.0.2', 'e@example.com')).toMatchObject({
      allowed: true,
    });
    expect(await limiter.consumeAttempt('login', '10.0.0.2', 'f@example.com')).toMatchObject({
      allowed: false,
      scope: 'ip',
    });

    await limiter.onModuleDestroy();
  });
});
