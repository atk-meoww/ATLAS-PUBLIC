import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { PrismaClient } from '@atlas/database';

export const AUTH_REPOSITORY = Symbol('AUTH_REPOSITORY');

export interface AuthUserRecord {
  id: string;
  email: string;
  passwordHash: string;
  displayName: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
}

export interface SessionWithUserRecord {
  session: AuthSessionRecord;
  user: AuthUserRecord;
}

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  displayName: string;
}

export interface CreateSessionInput {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export interface AuthRepository {
  findUserByEmail(email: string): Promise<AuthUserRecord | null>;
  findUserById(id: string): Promise<AuthUserRecord | null>;
  createUser(input: CreateUserInput): Promise<AuthUserRecord>;
  createSession(input: CreateSessionInput): Promise<AuthSessionRecord>;
  findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null>;
  findSessionById(sessionId: string): Promise<SessionWithUserRecord | null>;
  revokeSession(sessionId: string, revokedAt: Date): Promise<void>;
}

function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Prisma-backed repository for user credentials and opaque server-side sessions.
 */
export class PrismaAuthRepository implements AuthRepository {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    return this.getClient().user.findUnique({ where: { email } });
  }

  findUserById(id: string): Promise<AuthUserRecord | null> {
    return this.getClient().user.findUnique({ where: { id } });
  }

  async createUser(input: CreateUserInput): Promise<AuthUserRecord> {
    try {
      return await this.getClient().user.create({
        data: {
          email: input.email,
          passwordHash: input.passwordHash,
          displayName: input.displayName,
        },
      });
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('An account with this email already exists');
      }
      throw error;
    }
  }

  createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    return this.getClient().session.create({
      data: {
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        userAgent: input.userAgent ?? null,
        ipAddress: input.ipAddress ?? null,
      },
    });
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null> {
    const row = await this.getClient().session.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!row) {
      return null;
    }

    const { user, ...session } = row;
    return { session, user };
  }

  async findSessionById(sessionId: string): Promise<SessionWithUserRecord | null> {
    const row = await this.getClient().session.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });
    if (!row) {
      return null;
    }

    const { user, ...session } = row;
    return { session, user };
  }

  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    await this.getClient().session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt },
    });
  }
}
