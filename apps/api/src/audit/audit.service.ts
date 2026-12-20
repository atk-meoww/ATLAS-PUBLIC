import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@atlas/database';
import { redactValue, type AtlasLogger } from '@atlas/logger';
import type { AuditLogEntry } from '@atlas/shared-types';

export const AUDIT_LOG_REPOSITORY = Symbol('AUDIT_LOG_REPOSITORY');

const SENSITIVE_METADATA_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'tokenhash',
  'rawtoken',
  'secret',
  'cookie',
  'authorization',
  'privatekey',
]);

export interface CreateAuditLogInput {
  workspaceId?: string | null;
  actorUserId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface AuditLogRepository {
  create(input: CreateAuditLogInput): Promise<AuditLogEntry>;
  listByWorkspace(workspaceId: string, limit: number): Promise<AuditLogEntry[]>;
}

function sanitizeMetadataValue(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return '[TRUNCATED]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetadataValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_METADATA_KEYS.has(key.toLowerCase())) {
        continue;
      }
      clean[key] = sanitizeMetadataValue(entryValue, depth + 1);
    }
    return redactValue(clean);
  }
  return redactValue(value);
}

/**
 * Strips sensitive keys and secrets before storing or logging audit metadata.
 */
export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata) {
    return null;
  }
  const sanitized = sanitizeMetadataValue(metadata);
  if (typeof sanitized !== 'object' || sanitized === null || Array.isArray(sanitized)) {
    return null;
  }
  return sanitized as Record<string, unknown>;
}

function toAuditLogEntry(record: {
  id: string;
  workspaceId: string | null;
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: unknown;
  createdAt: Date;
}): AuditLogEntry {
  const metadata =
    typeof record.metadata === 'object' &&
    record.metadata !== null &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : null;

  return {
    id: record.id,
    workspaceId: record.workspaceId,
    actorUserId: record.actorUserId,
    action: record.action,
    resourceType: record.resourceType,
    resourceId: record.resourceId,
    metadata,
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * Prisma-backed repository for persistent workspace and authentication audit logs.
 */
export class PrismaAuditLogRepository implements AuditLogRepository {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async create(input: CreateAuditLogInput): Promise<AuditLogEntry> {
    const prisma = this.getClient();
    const row = await prisma.auditLog.create({
      data: {
        workspaceId: input.workspaceId ?? null,
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId ?? null,
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    return toAuditLogEntry(row);
  }

  async listByWorkspace(workspaceId: string, limit: number): Promise<AuditLogEntry[]> {
    const prisma = this.getClient();
    const rows = await prisma.auditLog.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(toAuditLogEntry);
  }
}

/**
 * Records security-relevant authentication and workspace events without leaking secrets.
 */
@Injectable()
export class AuditService {
  constructor(
    @Inject(AUDIT_LOG_REPOSITORY) private readonly repository: AuditLogRepository,
    private readonly logger?: AtlasLogger,
  ) {}

  async record(input: CreateAuditLogInput): Promise<AuditLogEntry> {
    const sanitizedMetadata = sanitizeAuditMetadata(input.metadata);
    const entry = await this.repository.create({
      workspaceId: input.workspaceId ?? null,
      actorUserId: input.actorUserId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      metadata: sanitizedMetadata,
    });

    this.logger?.info(
      {
        auditId: entry.id,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        workspaceId: entry.workspaceId,
        actorUserId: entry.actorUserId,
      },
      'Audit event recorded',
    );

    return entry;
  }

  async listWorkspaceLogs(workspaceId: string, limit = 50): Promise<AuditLogEntry[]> {
    const boundedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    return this.repository.listByWorkspace(workspaceId, boundedLimit);
  }
}
