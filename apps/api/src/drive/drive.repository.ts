import { ServiceUnavailableException } from '@nestjs/common';
import { redactSensitiveContent } from '@atlas/ai-sdk';
import {
  type DriveItemKind,
  type DriveSyncStatus,
  type IntegrationStatus,
  normalizeStringArray,
  type Prisma,
  PrismaClient,
} from '@atlas/database';
import type { ListDriveItemsQuery, SelectDriveItemInput } from '@atlas/contracts';
import type {
  DriveDocumentChunkSummary,
  DriveIntegrationSummary,
  DriveItemSummary,
  PaginatedResponse,
} from '@atlas/shared-types';

export const DRIVE_REPOSITORY_PORT = Symbol('DRIVE_REPOSITORY_PORT');

export interface DriveIntegrationRecord {
  id: string;
  workspaceId: string;
  provider: 'GOOGLE_DRIVE';
  providerAccountId: string;
  providerLogin: string;
  status: IntegrationStatus;
  scopes: string[];
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  keyVersion: string;
  tokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  connectedByUserId: string | null;
  disconnectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertDriveIntegrationInput {
  workspaceId: string;
  providerAccountId: string;
  providerLogin: string;
  scopes: string[];
  encryptedAccessToken: string;
  encryptedRefreshToken: string | null;
  keyVersion: string;
  tokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  connectedByUserId: string;
}

export interface UpsertDriveIntegrationResult {
  integration: DriveIntegrationRecord;
  supersededIntegrations: Array<{
    id: string;
    encryptedAccessToken: string | null;
    encryptedRefreshToken: string | null;
  }>;
}

export interface DriveItemWithIntegrationContext {
  item: DriveItemSummary;
  integrationStatus: IntegrationStatus;
}

export interface UpsertSelectedDriveItemsInput {
  workspaceId: string;
  integrationId: string;
  actorUserId: string;
  now: Date;
  items: SelectDriveItemInput[];
}

export interface UpdateDriveItemSelectionRecordInput {
  workspaceId: string;
  itemId: string;
  selected: boolean;
  actorUserId: string;
  now: Date;
}

export interface DriveDisconnectRecordResult {
  disconnectedCount: number;
  tokensToRevoke: Array<{
    encryptedAccessToken: string | null;
    encryptedRefreshToken: string | null;
  }>;
}

export interface DriveRepositoryPort {
  findActiveIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null>;
  findLatestIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null>;
  upsertDriveIntegration(input: UpsertDriveIntegrationInput): Promise<UpsertDriveIntegrationResult>;
  updateAccessToken(
    workspaceId: string,
    integrationId: string,
    input: {
      encryptedAccessToken: string;
      encryptedRefreshToken?: string | null;
      keyVersion: string;
      tokenExpiresAt: Date | null;
    },
  ): Promise<void>;
  countDriveItems(workspaceId: string): Promise<{ total: number; selected: number }>;
  findItemsByExternalIds(
    workspaceId: string,
    externalFileIds: string[],
  ): Promise<DriveItemSummary[]>;
  listDriveItems(
    workspaceId: string,
    query: ListDriveItemsQuery,
  ): Promise<PaginatedResponse<DriveItemSummary>>;
  findDriveItemWithContext(
    workspaceId: string,
    itemId: string,
  ): Promise<DriveItemWithIntegrationContext | null>;
  upsertSelectedItems(input: UpsertSelectedDriveItemsInput): Promise<DriveItemSummary[]>;
  updateDriveItemSelection(
    input: UpdateDriveItemSelectionRecordInput,
  ): Promise<DriveItemSummary | null>;
  listDriveItemChunks(
    workspaceId: string,
    itemId: string,
    limit: number,
  ): Promise<{ chunks: DriveDocumentChunkSummary[]; total: number }>;
  disconnectDriveIntegration(workspaceId: string, now: Date): Promise<DriveDisconnectRecordResult>;
}

export function toDriveIntegrationSummary(record: DriveIntegrationRecord): DriveIntegrationSummary {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    provider: 'GOOGLE_DRIVE',
    providerAccountId: record.providerAccountId,
    providerLogin: record.providerLogin,
    status: record.status,
    scopes: record.scopes,
    connectedByUserId: record.connectedByUserId,
    disconnectedAt: record.disconnectedAt ? record.disconnectedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export function toDriveItemSummary(row: {
  id: string;
  workspaceId: string;
  integrationId: string;
  externalFileId: string;
  parentExternalId: string | null;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  webViewLink: string | null;
  modifiedTime: Date | null;
  md5Checksum: string | null;
  sizeBytes: number | null;
  selected: boolean;
  selectedByUserId: string | null;
  selectedAt: Date | null;
  deselectedAt: Date | null;
  syncStatus: DriveSyncStatus;
  contentHash: string | null;
  extractedTextPreview: string | null;
  errorMessage: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): DriveItemSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    integrationId: row.integrationId,
    externalFileId: row.externalFileId,
    parentExternalId: row.parentExternalId,
    name: row.name,
    mimeType: row.mimeType,
    kind: row.kind,
    sourceTag: 'document',
    sourceType: 'GOOGLE_DRIVE_DOCUMENT',
    webViewLink: row.webViewLink,
    modifiedTime: row.modifiedTime ? row.modifiedTime.toISOString() : null,
    md5Checksum: row.md5Checksum,
    sizeBytes: row.sizeBytes,
    selected: row.selected,
    selectedByUserId: row.selectedByUserId,
    selectedAt: row.selectedAt ? row.selectedAt.toISOString() : null,
    deselectedAt: row.deselectedAt ? row.deselectedAt.toISOString() : null,
    syncStatus: row.syncStatus,
    contentHash: row.contentHash,
    extractedTextPreview: row.extractedTextPreview
      ? redactSensitiveContent(row.extractedTextPreview)
      : null,
    errorMessage: row.errorMessage ? redactSensitiveContent(row.errorMessage) : null,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toDriveDocumentChunkSummary(row: {
  id: string;
  workspaceId: string;
  driveItemId: string;
  chunkIndex: number;
  content: string;
  contentHash: string;
  byteSize: number;
  createdAt: Date;
}): DriveDocumentChunkSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    driveItemId: row.driveItemId,
    sourceTag: 'document',
    sourceType: 'GOOGLE_DRIVE_DOCUMENT',
    chunkIndex: row.chunkIndex,
    content: redactSensitiveContent(row.content),
    contentHash: row.contentHash,
    byteSize: row.byteSize,
    createdAt: row.createdAt.toISOString(),
  };
}

function toDriveIntegrationRecord(row: {
  id: string;
  workspaceId: string;
  provider: string;
  providerAccountId: string;
  providerLogin: string;
  status: IntegrationStatus;
  scopes: unknown;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  keyVersion: string;
  tokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  connectedByUserId: string | null;
  disconnectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): DriveIntegrationRecord {
  if (row.provider !== 'GOOGLE_DRIVE') {
    throw new Error(`Expected GOOGLE_DRIVE integration provider, got ${row.provider}`);
  }
  return {
    ...row,
    provider: 'GOOGLE_DRIVE',
    scopes: normalizeStringArray(row.scopes),
  };
}

function parseOptionalModifiedTime(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Prisma repository for workspace-scoped Google Drive integrations, explicit document selections,
 * and non-code document chunks (`drive_items` and `drive_document_chunks` only; never `code_files`/`code_chunks`).
 */
export class PrismaDriveRepository implements DriveRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async findActiveIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null> {
    const row = await this.getClient().integration.findFirst({
      where: { workspaceId, provider: 'GOOGLE_DRIVE', status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? toDriveIntegrationRecord(row) : null;
  }

  async findLatestIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null> {
    const active = await this.findActiveIntegration(workspaceId);
    if (active) {
      return active;
    }
    const row = await this.getClient().integration.findFirst({
      where: { workspaceId, provider: 'GOOGLE_DRIVE' },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? toDriveIntegrationRecord(row) : null;
  }

  async upsertDriveIntegration(
    input: UpsertDriveIntegrationInput,
  ): Promise<UpsertDriveIntegrationResult> {
    const prisma = this.getClient();
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const priorIntegrations = await tx.integration.findMany({
        where: {
          workspaceId: input.workspaceId,
          provider: 'GOOGLE_DRIVE',
          status: 'ACTIVE',
          providerAccountId: { not: input.providerAccountId },
        },
        select: {
          id: true,
          encryptedAccessToken: true,
          encryptedRefreshToken: true,
        },
      });

      if (priorIntegrations.length > 0) {
        await tx.integration.updateMany({
          where: {
            workspaceId: input.workspaceId,
            provider: 'GOOGLE_DRIVE',
            id: { in: priorIntegrations.map((item) => item.id) },
          },
          data: {
            status: 'DISCONNECTED',
            encryptedAccessToken: null,
            encryptedRefreshToken: null,
            tokenExpiresAt: null,
            refreshTokenExpiresAt: null,
            disconnectedAt: now,
          },
        });
      }

      const existingSameAccount = await tx.integration.findUnique({
        where: {
          workspaceId_provider_providerAccountId: {
            workspaceId: input.workspaceId,
            provider: 'GOOGLE_DRIVE',
            providerAccountId: input.providerAccountId,
          },
        },
        select: { encryptedRefreshToken: true },
      });

      const refreshTokenToStore =
        input.encryptedRefreshToken ?? existingSameAccount?.encryptedRefreshToken ?? null;

      const integrationRow = await tx.integration.upsert({
        where: {
          workspaceId_provider_providerAccountId: {
            workspaceId: input.workspaceId,
            provider: 'GOOGLE_DRIVE',
            providerAccountId: input.providerAccountId,
          },
        },
        create: {
          workspaceId: input.workspaceId,
          provider: 'GOOGLE_DRIVE',
          providerAccountId: input.providerAccountId,
          providerLogin: input.providerLogin,
          status: 'ACTIVE',
          scopes: input.scopes,
          encryptedAccessToken: input.encryptedAccessToken,
          encryptedRefreshToken: refreshTokenToStore,
          keyVersion: input.keyVersion,
          tokenExpiresAt: input.tokenExpiresAt,
          refreshTokenExpiresAt: input.refreshTokenExpiresAt,
          connectedByUserId: input.connectedByUserId,
          disconnectedAt: null,
        },
        update: {
          providerLogin: input.providerLogin,
          status: 'ACTIVE',
          scopes: input.scopes,
          encryptedAccessToken: input.encryptedAccessToken,
          encryptedRefreshToken: refreshTokenToStore,
          keyVersion: input.keyVersion,
          tokenExpiresAt: input.tokenExpiresAt,
          refreshTokenExpiresAt: input.refreshTokenExpiresAt,
          connectedByUserId: input.connectedByUserId,
          disconnectedAt: null,
        },
      });

      return {
        integration: toDriveIntegrationRecord(integrationRow),
        supersededIntegrations: priorIntegrations,
      };
    });
  }

  async updateAccessToken(
    workspaceId: string,
    integrationId: string,
    input: {
      encryptedAccessToken: string;
      encryptedRefreshToken?: string | null;
      keyVersion: string;
      tokenExpiresAt: Date | null;
    },
  ): Promise<void> {
    await this.getClient().integration.updateMany({
      where: {
        id: integrationId,
        workspaceId,
        provider: 'GOOGLE_DRIVE',
        status: 'ACTIVE',
      },
      data: {
        encryptedAccessToken: input.encryptedAccessToken,
        ...(input.encryptedRefreshToken !== undefined
          ? { encryptedRefreshToken: input.encryptedRefreshToken }
          : {}),
        keyVersion: input.keyVersion,
        tokenExpiresAt: input.tokenExpiresAt,
      },
    });
  }

  async countDriveItems(workspaceId: string): Promise<{ total: number; selected: number }> {
    const prisma = this.getClient();
    const [total, selected] = await prisma.$transaction([
      prisma.driveItem.count({ where: { workspaceId } }),
      prisma.driveItem.count({ where: { workspaceId, selected: true } }),
    ]);
    return { total, selected };
  }

  async findItemsByExternalIds(
    workspaceId: string,
    externalFileIds: string[],
  ): Promise<DriveItemSummary[]> {
    if (externalFileIds.length === 0) {
      return [];
    }
    const rows = await this.getClient().driveItem.findMany({
      where: {
        workspaceId,
        externalFileId: { in: externalFileIds },
      },
    });
    return rows.map(toDriveItemSummary);
  }

  async listDriveItems(
    workspaceId: string,
    query: ListDriveItemsQuery,
  ): Promise<PaginatedResponse<DriveItemSummary>> {
    const prisma = this.getClient();
    const where: Prisma.DriveItemWhereInput = {
      workspaceId,
      ...(query.selectedOnly ? { selected: true } : {}),
      ...(query.search
        ? {
            name: { contains: query.search },
          }
        : {}),
    };

    const skip = (query.page - 1) * query.perPage;
    const [total, rows] = await prisma.$transaction([
      prisma.driveItem.count({ where }),
      prisma.driveItem.findMany({
        where,
        orderBy: [{ selected: 'desc' }, { kind: 'desc' }, { name: 'asc' }],
        skip,
        take: query.perPage,
      }),
    ]);

    return {
      items: rows.map(toDriveItemSummary),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.perPage),
    };
  }

  async findDriveItemWithContext(
    workspaceId: string,
    itemId: string,
  ): Promise<DriveItemWithIntegrationContext | null> {
    const row = await this.getClient().driveItem.findFirst({
      where: { id: itemId, workspaceId },
      include: {
        integration: {
          select: { provider: true, status: true },
        },
      },
    });

    if (!row || row.integration.provider !== 'GOOGLE_DRIVE') {
      return null;
    }

    return {
      item: toDriveItemSummary(row),
      integrationStatus: row.integration.status,
    };
  }

  async upsertSelectedItems(input: UpsertSelectedDriveItemsInput): Promise<DriveItemSummary[]> {
    if (input.items.length === 0) {
      return [];
    }

    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const results: DriveItemSummary[] = [];

      for (const item of input.items) {
        const existing = await tx.driveItem.findUnique({
          where: {
            workspaceId_externalFileId: {
              workspaceId: input.workspaceId,
              externalFileId: item.externalFileId,
            },
          },
          select: { syncStatus: true },
        });

        const modifiedTime = parseOptionalModifiedTime(item.modifiedTime);
        const resetStatus = existing?.syncStatus === 'DISCONNECTED' ? 'PENDING' : undefined;

        const row = await tx.driveItem.upsert({
          where: {
            workspaceId_externalFileId: {
              workspaceId: input.workspaceId,
              externalFileId: item.externalFileId,
            },
          },
          create: {
            workspaceId: input.workspaceId,
            integrationId: input.integrationId,
            externalFileId: item.externalFileId,
            parentExternalId: item.parentExternalId ?? null,
            name: item.name,
            mimeType: item.mimeType,
            kind: item.kind ?? 'FILE',
            sourceTag: 'document',
            webViewLink: item.webViewLink ?? null,
            modifiedTime,
            md5Checksum: item.md5Checksum ?? null,
            sizeBytes: item.sizeBytes ?? null,
            selected: true,
            selectedByUserId: input.actorUserId,
            selectedAt: input.now,
            deselectedAt: null,
            syncStatus: 'PENDING',
          },
          update: {
            integrationId: input.integrationId,
            parentExternalId: item.parentExternalId ?? null,
            name: item.name,
            mimeType: item.mimeType,
            kind: item.kind ?? 'FILE',
            sourceTag: 'document',
            webViewLink: item.webViewLink ?? null,
            modifiedTime,
            md5Checksum: item.md5Checksum ?? null,
            sizeBytes: item.sizeBytes ?? null,
            selected: true,
            selectedByUserId: input.actorUserId,
            selectedAt: input.now,
            deselectedAt: null,
            ...(resetStatus ? { syncStatus: resetStatus, errorMessage: null } : {}),
          },
        });

        results.push(toDriveItemSummary(row));
      }

      return results;
    });
  }

  async updateDriveItemSelection(
    input: UpdateDriveItemSelectionRecordInput,
  ): Promise<DriveItemSummary | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.driveItem.findFirst({
        where: { id: input.itemId, workspaceId: input.workspaceId },
      });
      if (!existing) {
        return null;
      }

      const updated = await tx.driveItem.update({
        where: { id: existing.id, workspaceId: input.workspaceId },
        data: input.selected
          ? {
              selected: true,
              selectedByUserId: input.actorUserId,
              selectedAt: input.now,
              deselectedAt: null,
              ...(existing.syncStatus === 'DISCONNECTED'
                ? { syncStatus: 'PENDING', errorMessage: null }
                : {}),
            }
          : {
              selected: false,
              deselectedAt: input.now,
            },
      });

      if (!input.selected) {
        await tx.driveDocumentChunk.deleteMany({
          where: {
            workspaceId: input.workspaceId,
            driveItemId: existing.id,
          },
        });
      }

      return toDriveItemSummary(updated);
    });
  }

  async listDriveItemChunks(
    workspaceId: string,
    itemId: string,
    limit: number,
  ): Promise<{ chunks: DriveDocumentChunkSummary[]; total: number }> {
    const prisma = this.getClient();
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const where: Prisma.DriveDocumentChunkWhereInput = {
      workspaceId,
      driveItemId: itemId,
      driveItem: {
        workspaceId,
        selected: true,
        integration: {
          workspaceId,
          provider: 'GOOGLE_DRIVE',
          status: 'ACTIVE',
        },
      },
    };

    const [total, rows] = await prisma.$transaction([
      prisma.driveDocumentChunk.count({ where }),
      prisma.driveDocumentChunk.findMany({
        where,
        orderBy: { chunkIndex: 'asc' },
        take: boundedLimit,
      }),
    ]);

    return {
      chunks: rows.map(toDriveDocumentChunkSummary),
      total,
    };
  }

  async disconnectDriveIntegration(
    workspaceId: string,
    now: Date,
  ): Promise<DriveDisconnectRecordResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existingIntegrations = await tx.integration.findMany({
        where: {
          workspaceId,
          provider: 'GOOGLE_DRIVE',
          status: { not: 'DISCONNECTED' },
        },
        select: {
          id: true,
          encryptedAccessToken: true,
          encryptedRefreshToken: true,
        },
      });

      const updatedIntegrations = await tx.integration.updateMany({
        where: {
          workspaceId,
          provider: 'GOOGLE_DRIVE',
        },
        data: {
          status: 'DISCONNECTED',
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          tokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          disconnectedAt: now,
        },
      });

      await tx.driveItem.updateMany({
        where: { workspaceId },
        data: {
          selected: false,
          deselectedAt: now,
          syncStatus: 'DISCONNECTED',
        },
      });

      await tx.driveDocumentChunk.deleteMany({
        where: { workspaceId },
      });

      return {
        disconnectedCount: existingIntegrations.length || updatedIntegrations.count,
        tokensToRevoke: existingIntegrations.map((item) => ({
          encryptedAccessToken: item.encryptedAccessToken,
          encryptedRefreshToken: item.encryptedRefreshToken,
        })),
      };
    });
  }
}
