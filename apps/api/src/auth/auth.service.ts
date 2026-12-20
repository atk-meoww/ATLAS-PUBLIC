import { createHash, randomBytes } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { LoginRequest, RegisterRequest } from '@atlas/contracts';
import type { AuthSessionInfo, UserSummary } from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { RealtimeEventsService } from '../collaboration/realtime-events.service';
import type { ApiEnvConfig } from '../config/env.schema';
import { API_ENV_TOKEN } from '../common/tokens';
import {
  AUTH_REPOSITORY,
  type AuthRepository,
  type AuthSessionRecord,
  type AuthUserRecord,
} from './auth.repository';
import { PasswordService } from './password.service';
import {
  AuthRateLimitException,
  AuthRateLimiterService,
  type AuthRateLimitAction,
} from './auth-rate-limiter';

const SESSION_TOKEN_BYTES = 32;
const DUMMY_SCRYPT_HASH = `scrypt$16384$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`;

export interface RequestClientContext {
  userAgent?: string | null;
  ipAddress?: string | null;
}

export interface AuthSessionResult {
  authSession: AuthSessionInfo;
  rawToken: string;
}

export interface AuthenticatedContext {
  userId: string;
  email: string;
  displayName: string;
  sessionId: string;
  sessionExpiresAt: number;
}

export interface ValidatedSession {
  auth: AuthenticatedContext;
  sessionInfo: AuthSessionInfo;
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

function toUserSummary(user: AuthUserRecord): UserSummary {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    createdAt: user.createdAt.toISOString(),
  };
}

function toAuthSessionInfo(session: AuthSessionRecord, user: AuthUserRecord): AuthSessionInfo {
  return {
    sessionId: session.id,
    user: toUserSummary(user),
    expiresAt: session.expiresAt.toISOString(),
  };
}

/**
 * Handles user registration, password login, opaque cookie sessions, and logout.
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(AUTH_REPOSITORY) private readonly repository: AuthRepository,
    @Inject(PasswordService) private readonly passwordService: PasswordService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional()
    @Inject(RealtimeEventsService)
    private readonly realtimeEvents?: RealtimeEventsService,
    @Optional()
    @Inject(AuthRateLimiterService)
    private readonly rateLimiter?: AuthRateLimiterService,
  ) {}

  private async enforceRateLimit(
    action: AuthRateLimitAction,
    emailNormalized: string,
    clientContext: RequestClientContext,
  ): Promise<void> {
    if (!this.rateLimiter) {
      return;
    }

    const clientIp = clientContext.ipAddress?.trim() || 'unknown';
    const check = await this.rateLimiter.consumeAttempt(action, clientIp, emailNormalized);
    if (check.allowed) {
      return;
    }

    await this.auditService.record({
      actorUserId: null,
      action: action === 'login' ? 'auth.login.rate_limited' : 'auth.register.rate_limited',
      resourceType: 'auth_rate_limit',
      resourceId: null,
      metadata: {
        clientIp,
        emailNormalized,
        scope: check.scope,
        retryAfterSeconds: check.retryAfterSeconds,
      },
    });

    throw new AuthRateLimitException(check.retryAfterSeconds);
  }

  async register(
    input: RegisterRequest,
    clientContext: RequestClientContext = {},
  ): Promise<AuthSessionResult> {
    const email = input.email.trim().toLowerCase();
    const displayName = input.displayName.trim();

    await this.enforceRateLimit('register', email, clientContext);

    const existing = await this.repository.findUserByEmail(email);
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await this.passwordService.hashPassword(input.password);
    const user = await this.repository.createUser({
      email,
      passwordHash,
      displayName,
    });

    const result = await this.issueSession(user, clientContext);

    await this.auditService.record({
      actorUserId: user.id,
      action: 'auth.register',
      resourceType: 'user',
      resourceId: user.id,
      metadata: { sessionId: result.authSession.sessionId },
    });

    return result;
  }

  async login(
    input: LoginRequest,
    clientContext: RequestClientContext = {},
  ): Promise<AuthSessionResult> {
    const email = input.email.trim().toLowerCase();
    await this.enforceRateLimit('login', email, clientContext);

    const user = await this.repository.findUserByEmail(email);

    const hashToCheck = user ? user.passwordHash : DUMMY_SCRYPT_HASH;
    const passwordMatches = await this.passwordService.verifyPassword(input.password, hashToCheck);

    if (!user || !passwordMatches) {
      await this.auditService.record({
        actorUserId: user?.id ?? null,
        action: 'auth.login.failed',
        resourceType: 'user',
        resourceId: user?.id ?? null,
        metadata: { reason: 'invalid_credentials' },
      });
      throw new UnauthorizedException('Invalid email or password');
    }

    const result = await this.issueSession(user, clientContext);

    await this.auditService.record({
      actorUserId: user.id,
      action: 'auth.login.success',
      resourceType: 'session',
      resourceId: result.authSession.sessionId,
      metadata: { sessionId: result.authSession.sessionId },
    });

    return result;
  }

  async validateSession(rawToken: string | undefined): Promise<ValidatedSession | null> {
    if (!rawToken || rawToken.trim().length === 0) {
      return null;
    }

    const tokenHash = hashSessionToken(rawToken);
    const record = await this.repository.findSessionByTokenHash(tokenHash);
    if (!record) {
      return null;
    }

    if (record.session.revokedAt !== null) {
      return null;
    }

    if (record.session.expiresAt.getTime() <= Date.now()) {
      return null;
    }

    return {
      auth: {
        userId: record.user.id,
        email: record.user.email,
        displayName: record.user.displayName,
        sessionId: record.session.id,
        sessionExpiresAt: record.session.expiresAt.getTime(),
      },
      sessionInfo: toAuthSessionInfo(record.session, record.user),
    };
  }

  async getSessionInfo(sessionId: string): Promise<AuthSessionInfo | null> {
    const record = await this.repository.findSessionById(sessionId);
    if (
      !record ||
      record.session.revokedAt !== null ||
      record.session.expiresAt.getTime() <= Date.now()
    ) {
      return null;
    }
    return toAuthSessionInfo(record.session, record.user);
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken || rawToken.trim().length === 0) {
      return;
    }

    const tokenHash = hashSessionToken(rawToken);
    const record = await this.repository.findSessionByTokenHash(tokenHash);
    if (!record || record.session.revokedAt !== null) {
      return;
    }

    await this.repository.revokeSession(record.session.id, new Date());
    if (this.realtimeEvents) {
      try {
        await this.realtimeEvents.evictSession(record.session.id);
      } catch {
      }
    }

    await this.auditService.record({
      actorUserId: record.user.id,
      action: 'auth.logout',
      resourceType: 'session',
      resourceId: record.session.id,
      metadata: { sessionId: record.session.id },
    });
  }

  private async issueSession(
    user: AuthUserRecord,
    clientContext: RequestClientContext,
  ): Promise<AuthSessionResult> {
    const rawToken = generateSessionToken();
    const tokenHash = hashSessionToken(rawToken);
    const expiresAt = new Date(Date.now() + this.env.sessionTtlHours * 60 * 60 * 1000);

    const session = await this.repository.createSession({
      userId: user.id,
      tokenHash,
      expiresAt,
      userAgent: clientContext.userAgent ? clientContext.userAgent.slice(0, 256) : null,
      ipAddress: clientContext.ipAddress ? clientContext.ipAddress.slice(0, 64) : null,
    });

    return {
      authSession: toAuthSessionInfo(session, user),
      rawToken,
    };
  }
}
