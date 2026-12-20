import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import {
  type GithubInstallationStatus,
  type IntegrationProvider,
  type IntegrationStatus,
  normalizeStringArray,
  type Prisma,
  PrismaClient,
  type SyncPolicyMode as PrismaSyncPolicyMode,
} from '@atlas/database';
import type { ListGithubRepositoriesQuery } from '@atlas/contracts';
import type {
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubRepositorySummary,
  PaginatedResponse,
  RepositorySyncPolicySummary,
  SyncPolicyMode,
} from '@atlas/shared-types';
import type { GithubRemoteRepository } from './github-client.service';

export const GITHUB_REPOSITORY_PORT = Symbol('GITHUB_REPOSITORY_PORT');

export interface IntegrationRecord {
  id: string;
  workspaceId: string;
  provider: IntegrationProvider;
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

export interface GithubInstallationRecord {
  id: string;
  workspaceId: string;
  integrationId: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  targetId: string;
  permissions: Record<string, unknown>;
  status: GithubInstallationStatus;
  encryptedToken: string | null;
  tokenExpiresAt: Date | null;
  keyVersion: string | null;
  suspendedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookInstallationRecord extends GithubInstallationRecord {
  integrationStatus: IntegrationStatus;
}

export interface UpsertGithubIntegrationResult {
  integration: IntegrationRecord;
  supersededIntegrations: Array<{
    id: string;
    encryptedAccessToken: string | null;
  }>;
  supersededInstallationIds: string[];
}

export interface GithubRepositoryWithContext {
  repository: GithubRepositorySummary;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

export interface WebhookEligibleRepository {
  id: string;
  workspaceId: string;
  installationRecordId: string;
  installationExternalId: string;
  githubRepoId: string;
  fullName: string;
  defaultBranch: string;
}

export interface UpsertGithubIntegrationInput {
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
  retentionDeleteAfter?: Date;
}

export interface UpsertGithubInstallationInput {
  workspaceId: string;
  integrationId: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  targetId: string;
  permissions: Record<string, unknown>;
  status: GithubInstallationStatus;
  suspendedAt: Date | null;
  encryptedToken?: string | null;
  tokenExpiresAt?: Date | null;
  keyVersion?: string | null;
}

export interface UpsertCatalogRepositoriesInput {
  workspaceId: string;
  installationRecordId: string;
  repositories: GithubRemoteRepository[];
}

export interface UpdateRepositorySelectionRecordInput {
  workspaceId: string;
  repositoryId: string;
  selected: boolean;
  actorUserId: string;
  now: Date;
  retentionDeleteAfter: Date | null;
}

export interface UpdateSyncPolicyRecordInput {
  workspaceId: string;
  repositoryId: string;
  mode: SyncPolicyMode;
  scheduleCron: string | null;
  autoSyncOnWebhook: boolean;
  updatedByUserId: string;
}

export interface CreateWebhookDeliveryInput {
  deliveryId: string;
  eventType: string;
  installationExternalId?: string | null;
  repositoryExternalId?: string | null;
  signatureValid: boolean;
  status: 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'REJECTED';
  reason?: string | null;
}

export interface GithubRepositoryPort {
  findActiveIntegration(workspaceId: string): Promise<IntegrationRecord | null>;
  findActiveIntegrations(workspaceId: string): Promise<IntegrationRecord[]>;
  findLatestIntegration(workspaceId: string): Promise<IntegrationRecord | null>;
  upsertGithubIntegration(
    input: UpsertGithubIntegrationInput,
  ): Promise<UpsertGithubIntegrationResult>;
  disconnectIntegration(
    workspaceId: string,
    integrationId: string,
    disconnectedAt: Date,
    retentionDeleteAfter?: Date,
  ): Promise<void>;

  listInstallations(workspaceId: string): Promise<GithubInstallationRecord[]>;
  findInstallationByExternalId(
    workspaceId: string,
    installationId: string,
  ): Promise<GithubInstallationRecord | null>;
  upsertInstallation(input: UpsertGithubInstallationInput): Promise<GithubInstallationRecord>;
  disconnectInstallation(
    workspaceId: string,
    installationRecordId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void>;
  disconnectAllInstallationsForIntegration(
    workspaceId: string,
    integrationId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void>;
  disconnectAllInstallationsForWorkspace(
    workspaceId: string,
    retentionDeleteAfter?: Date,
  ): Promise<string[]>;
  countRemainingActiveOrSuspendedInstallations(
    workspaceId: string,
    integrationId: string,
  ): Promise<number>;

  upsertCatalogRepositories(input: UpsertCatalogRepositoriesInput): Promise<number>;
  listRepositories(
    workspaceId: string,
    query: ListGithubRepositoriesQuery,
  ): Promise<PaginatedResponse<GithubRepositorySummary>>;
  countRepositories(workspaceId: string): Promise<{ total: number; selected: number }>;
  findRepositoryWithContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<GithubRepositoryWithContext | null>;
  updateRepositorySelection(
    input: UpdateRepositorySelectionRecordInput,
  ): Promise<GithubRepositorySummary | null>;
  updateRepositorySyncPolicy(
    input: UpdateSyncPolicyRecordInput,
  ): Promise<RepositorySyncPolicySummary | null>;

  createWebhookDelivery(input: CreateWebhookDeliveryInput): Promise<{ id: string }>;
  updateWebhookDeliveryStatus(
    deliveryId: string,
    status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
    reason?: string | null,
  ): Promise<void>;
  deleteWebhookDelivery(deliveryId: string): Promise<void>;
  findInstallationsByExternalId(installationId: string): Promise<WebhookInstallationRecord[]>;
  updateInstallationStatusFromWebhook(
    workspaceId: string,
    installationRecordId: string,
    status: GithubInstallationStatus,
    timestamps: { suspendedAt?: Date | null; revokedAt?: Date | null },
    clearToken: boolean,
    options?: {
      allowedCurrentStatuses?: GithubInstallationStatus[];
      requireActiveIntegration?: boolean;
      retentionDeleteAfter?: Date;
    },
  ): Promise<boolean>;
  deselectRepositoriesRemovedFromInstallation(
    workspaceId: string,
    installationRecordId: string,
    githubRepoIds: string[],
    now: Date,
    retentionDeleteAfter: Date,
  ): Promise<string[]>;
  findEligibleRepositoriesForWebhookPush(
    githubRepoId: string,
  ): Promise<WebhookEligibleRepository[]>;
  updateRepositoryLastKnownCommit(
    workspaceId: string,
    repositoryId: string,
    commitSha: string,
  ): Promise<void>;
}

function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

export function mapPrismaSyncPolicyMode(mode: PrismaSyncPolicyMode): SyncPolicyMode {
  switch (mode) {
    case 'WEBHOOK':
      return 'webhook';
    case 'SCHEDULED':
      return 'scheduled';
    case 'MANUAL':
    default:
      return 'manual';
  }
}

export function toPrismaSyncPolicyMode(mode: SyncPolicyMode): PrismaSyncPolicyMode {
  switch (mode) {
    case 'webhook':
      return 'WEBHOOK';
    case 'scheduled':
      return 'SCHEDULED';
    case 'manual':
    default:
      return 'MANUAL';
  }
}

export function toIntegrationSummary(record: IntegrationRecord): GithubIntegrationSummary {
  if (record.provider !== 'GITHUB') {
    throw new Error(`Expected GITHUB integration provider, got ${record.provider}`);
  }
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    provider: 'GITHUB',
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

export function toInstallationSummary(record: GithubInstallationRecord): GithubInstallationSummary {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    integrationId: record.integrationId,
    installationId: record.installationId,
    accountLogin: record.accountLogin,
    accountType: record.accountType,
    targetId: record.targetId,
    permissions: record.permissions,
    status: record.status,
    suspendedAt: record.suspendedAt ? record.suspendedAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toIntegrationRecord(row: {
  id: string;
  workspaceId: string;
  provider: IntegrationProvider;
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
}): IntegrationRecord {
  return {
    ...row,
    scopes: normalizeStringArray(row.scopes),
  };
}

function normalizePermissions(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toInstallationRecord(row: {
  id: string;
  workspaceId: string;
  integrationId: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  targetId: string;
  permissions: unknown;
  status: GithubInstallationStatus;
  encryptedToken: string | null;
  tokenExpiresAt: Date | null;
  keyVersion: string | null;
  suspendedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): GithubInstallationRecord {
  return {
    ...row,
    permissions: normalizePermissions(row.permissions),
  };
}

function toRepositorySummary(row: {
  id: string;
  workspaceId: string;
  installationId: string;
  githubRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  selected: boolean;
  selectedByUserId: string | null;
  selectedAt: Date | null;
  deselectedAt: Date | null;
  retentionDeleteAfter: Date | null;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  syncPolicy: {
    mode: PrismaSyncPolicyMode;
    scheduleCron: string | null;
    autoSyncOnWebhook: boolean;
  } | null;
}): GithubRepositorySummary {
  const mode = row.syncPolicy ? mapPrismaSyncPolicyMode(row.syncPolicy.mode) : 'manual';
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    installationId: row.installationId,
    githubRepoId: row.githubRepoId,
    owner: row.owner,
    name: row.name,
    fullName: row.fullName,
    defaultBranch: row.defaultBranch,
    isPrivate: row.isPrivate,
    selected: row.selected,
    syncPolicyMode: mode,
    scheduleCron: row.syncPolicy?.scheduleCron ?? null,
    autoSyncOnWebhook: row.syncPolicy?.autoSyncOnWebhook ?? false,
    selectedByUserId: row.selectedByUserId,
    selectedAt: row.selectedAt ? row.selectedAt.toISOString() : null,
    deselectedAt: row.deselectedAt ? row.deselectedAt.toISOString() : null,
    retentionDeleteAfter: row.retentionDeleteAfter ? row.retentionDeleteAfter.toISOString() : null,
    lastKnownCommitSha: row.lastKnownCommitSha,
    lastIndexedCommitSha: row.lastIndexedCommitSha,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSyncPolicySummary(row: {
  id: string;
  workspaceId: string;
  repositoryId: string;
  mode: PrismaSyncPolicyMode;
  scheduleCron: string | null;
  autoSyncOnWebhook: boolean;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): RepositorySyncPolicySummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    mode: mapPrismaSyncPolicyMode(row.mode),
    scheduleCron: row.scheduleCron,
    autoSyncOnWebhook: row.autoSyncOnWebhook,
    updatedByUserId: row.updatedByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Prisma repository for GitHub integrations, installations, repository catalogs, sync policies,
 * and atomic webhook delivery deduplication.
 */
export class PrismaGithubRepository implements GithubRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  private defaultRetentionDeleteAfter(base: Date): Date {
    return new Date(base.getTime() + 30 * 24 * 60 * 60 * 1000);
  }

  async findActiveIntegration(workspaceId: string): Promise<IntegrationRecord | null> {
    const row = await this.getClient().integration.findFirst({
      where: { workspaceId, provider: 'GITHUB', status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? toIntegrationRecord(row) : null;
  }

  async findActiveIntegrations(workspaceId: string): Promise<IntegrationRecord[]> {
    const rows = await this.getClient().integration.findMany({
      where: { workspaceId, provider: 'GITHUB', status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map(toIntegrationRecord);
  }

  async findLatestIntegration(workspaceId: string): Promise<IntegrationRecord | null> {
    const active = await this.findActiveIntegration(workspaceId);
    if (active) {
      return active;
    }
    const row = await this.getClient().integration.findFirst({
      where: { workspaceId, provider: 'GITHUB' },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? toIntegrationRecord(row) : null;
  }

  async upsertGithubIntegration(
    input: UpsertGithubIntegrationInput,
  ): Promise<UpsertGithubIntegrationResult> {
    const prisma = this.getClient();
    const now = new Date();
    const retentionDeleteAfter =
      input.retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(now);
    return prisma.$transaction(async (tx) => {
      const priorIntegrations = await tx.integration.findMany({
        where: {
          workspaceId: input.workspaceId,
          provider: 'GITHUB',
          status: 'ACTIVE',
          providerAccountId: { not: input.providerAccountId },
        },
        select: {
          id: true,
          encryptedAccessToken: true,
        },
      });

      const priorInstallations = await tx.githubInstallation.findMany({
        where: {
          workspaceId: input.workspaceId,
          status: { in: ['ACTIVE', 'SUSPENDED'] },
          integration: {
            provider: 'GITHUB',
            providerAccountId: { not: input.providerAccountId },
          },
        },
        select: { id: true },
      });

      if (priorIntegrations.length > 0) {
        await tx.integration.updateMany({
          where: {
            workspaceId: input.workspaceId,
            provider: 'GITHUB',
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

      if (priorInstallations.length > 0) {
        const priorInstIds = priorInstallations.map((item) => item.id);
        await tx.githubInstallation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            id: { in: priorInstIds },
          },
          data: {
            status: 'DISCONNECTED',
            encryptedToken: null,
            tokenExpiresAt: null,
          },
        });

        await tx.githubRepository.updateMany({
          where: {
            workspaceId: input.workspaceId,
            installationId: { in: priorInstIds },
          },
          data: {
            selected: false,
            deselectedAt: now,
            retentionDeleteAfter,
          },
        });
      }

      const integration = await tx.integration.upsert({
        where: {
          workspaceId_provider_providerAccountId: {
            workspaceId: input.workspaceId,
            provider: 'GITHUB',
            providerAccountId: input.providerAccountId,
          },
        },
        create: {
          workspaceId: input.workspaceId,
          provider: 'GITHUB',
          providerAccountId: input.providerAccountId,
          providerLogin: input.providerLogin,
          status: 'ACTIVE',
          scopes: input.scopes,
          encryptedAccessToken: input.encryptedAccessToken,
          encryptedRefreshToken: input.encryptedRefreshToken,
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
          encryptedRefreshToken: input.encryptedRefreshToken,
          keyVersion: input.keyVersion,
          tokenExpiresAt: input.tokenExpiresAt,
          refreshTokenExpiresAt: input.refreshTokenExpiresAt,
          connectedByUserId: input.connectedByUserId,
          disconnectedAt: null,
        },
      });

      return {
        integration: toIntegrationRecord(integration),
        supersededIntegrations: priorIntegrations,
        supersededInstallationIds: priorInstallations.map((item) => item.id),
      };
    });
  }

  async disconnectIntegration(
    workspaceId: string,
    integrationId: string,
    disconnectedAt: Date,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const effectiveRetentionDeleteAfter =
      retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(disconnectedAt);
    await this.getClient().$transaction(async (tx) => {
      await tx.integration.updateMany({
        where: { id: integrationId, workspaceId, provider: 'GITHUB' },
        data: {
          status: 'DISCONNECTED',
          disconnectedAt,
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          tokenExpiresAt: null,
          refreshTokenExpiresAt: null,
        },
      });
      await tx.githubRepository.updateMany({
        where: {
          workspaceId,
          installation: { workspaceId, integrationId },
        },
        data: {
          selected: false,
          deselectedAt: disconnectedAt,
          retentionDeleteAfter: effectiveRetentionDeleteAfter,
        },
      });
    });
  }

  async listInstallations(workspaceId: string): Promise<GithubInstallationRecord[]> {
    const rows = await this.getClient().githubInstallation.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toInstallationRecord);
  }

  async findInstallationByExternalId(
    workspaceId: string,
    installationId: string,
  ): Promise<GithubInstallationRecord | null> {
    const row = await this.getClient().githubInstallation.findUnique({
      where: {
        workspaceId_installationId: { workspaceId, installationId },
      },
    });
    return row ? toInstallationRecord(row) : null;
  }

  async upsertInstallation(
    input: UpsertGithubInstallationInput,
  ): Promise<GithubInstallationRecord> {
    const row = await this.getClient().githubInstallation.upsert({
      where: {
        workspaceId_installationId: {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
        },
      },
      create: {
        workspaceId: input.workspaceId,
        integrationId: input.integrationId,
        installationId: input.installationId,
        accountLogin: input.accountLogin,
        accountType: input.accountType,
        targetId: input.targetId,
        permissions: input.permissions as Prisma.InputJsonValue,
        status: input.status,
        suspendedAt: input.suspendedAt,
        revokedAt: null,
        encryptedToken: input.encryptedToken ?? null,
        tokenExpiresAt: input.tokenExpiresAt ?? null,
        keyVersion: input.keyVersion ?? null,
      },
      update: {
        integrationId: input.integrationId,
        accountLogin: input.accountLogin,
        accountType: input.accountType,
        targetId: input.targetId,
        permissions: input.permissions as Prisma.InputJsonValue,
        status: input.status,
        suspendedAt: input.suspendedAt,
        revokedAt: null,
        ...(input.encryptedToken !== undefined ? { encryptedToken: input.encryptedToken } : {}),
        ...(input.tokenExpiresAt !== undefined ? { tokenExpiresAt: input.tokenExpiresAt } : {}),
        ...(input.keyVersion !== undefined ? { keyVersion: input.keyVersion } : {}),
      },
    });
    return toInstallationRecord(row);
  }

  async disconnectInstallation(
    workspaceId: string,
    installationRecordId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const now = new Date();
    const effectiveRetentionDeleteAfter =
      retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(now);
    await this.getClient().$transaction(async (tx) => {
      await tx.githubInstallation.updateMany({
        where: { id: installationRecordId, workspaceId },
        data: {
          status: 'DISCONNECTED',
          encryptedToken: null,
          tokenExpiresAt: null,
        },
      });
      await tx.githubRepository.updateMany({
        where: { workspaceId, installationId: installationRecordId },
        data: {
          selected: false,
          deselectedAt: now,
          retentionDeleteAfter: effectiveRetentionDeleteAfter,
        },
      });
    });
  }

  async disconnectAllInstallationsForIntegration(
    workspaceId: string,
    integrationId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const now = new Date();
    const effectiveRetentionDeleteAfter =
      retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(now);
    await this.getClient().$transaction(async (tx) => {
      await tx.githubInstallation.updateMany({
        where: { workspaceId, integrationId },
        data: {
          status: 'DISCONNECTED',
          encryptedToken: null,
          tokenExpiresAt: null,
        },
      });
      await tx.githubRepository.updateMany({
        where: {
          workspaceId,
          installation: { workspaceId, integrationId },
        },
        data: {
          selected: false,
          deselectedAt: now,
          retentionDeleteAfter: effectiveRetentionDeleteAfter,
        },
      });
    });
  }

  async disconnectAllInstallationsForWorkspace(
    workspaceId: string,
    retentionDeleteAfter?: Date,
  ): Promise<string[]> {
    const prisma = this.getClient();
    const now = new Date();
    const effectiveRetentionDeleteAfter =
      retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(now);

    return prisma.$transaction(async (tx) => {
      const matching = await tx.githubInstallation.findMany({
        where: {
          workspaceId,
          status: { in: ['ACTIVE', 'SUSPENDED'] },
        },
        select: { id: true },
      });

      const ids = matching.map((row) => row.id);
      if (ids.length > 0) {
        await tx.githubInstallation.updateMany({
          where: {
            workspaceId,
            id: { in: ids },
          },
          data: {
            status: 'DISCONNECTED',
            encryptedToken: null,
            tokenExpiresAt: null,
          },
        });
      }

      await tx.githubRepository.updateMany({
        where: { workspaceId },
        data: {
          selected: false,
          deselectedAt: now,
          retentionDeleteAfter: effectiveRetentionDeleteAfter,
        },
      });

      return ids;
    });
  }

  countRemainingActiveOrSuspendedInstallations(
    workspaceId: string,
    integrationId: string,
  ): Promise<number> {
    return this.getClient().githubInstallation.count({
      where: {
        workspaceId,
        integrationId,
        status: { in: ['ACTIVE', 'SUSPENDED'] },
      },
    });
  }

  async upsertCatalogRepositories(input: UpsertCatalogRepositoriesInput): Promise<number> {
    if (input.repositories.length === 0) {
      return 0;
    }

    const prisma = this.getClient();
    await prisma.$transaction(async (tx) => {
      for (const repo of input.repositories) {
        const upserted = await tx.githubRepository.upsert({
          where: {
            workspaceId_githubRepoId: {
              workspaceId: input.workspaceId,
              githubRepoId: repo.id,
            },
          },
          create: {
            workspaceId: input.workspaceId,
            installationId: input.installationRecordId,
            githubRepoId: repo.id,
            owner: repo.owner,
            name: repo.name,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            isPrivate: repo.isPrivate,
            selected: false,
          },
          update: {
            installationId: input.installationRecordId,
            owner: repo.owner,
            name: repo.name,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            isPrivate: repo.isPrivate,
          },
        });

        await tx.repositorySyncPolicy.upsert({
          where: { repositoryId: upserted.id, workspaceId: input.workspaceId },
          create: {
            workspaceId: input.workspaceId,
            repositoryId: upserted.id,
            mode: 'MANUAL',
            autoSyncOnWebhook: false,
          },
          update: {},
        });
      }
    });

    return input.repositories.length;
  }

  async listRepositories(
    workspaceId: string,
    query: ListGithubRepositoriesQuery,
  ): Promise<PaginatedResponse<GithubRepositorySummary>> {
    const prisma = this.getClient();
    const where: Prisma.GithubRepositoryWhereInput = {
      workspaceId,
      ...(query.selectedOnly ? { selected: true } : {}),
      ...(query.installationId
        ? {
            installation: {
              workspaceId,
              OR: [{ id: query.installationId }, { installationId: query.installationId }],
            },
          }
        : {}),
      ...(query.search
        ? {
            OR: [{ fullName: { contains: query.search } }, { name: { contains: query.search } }],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.perPage;
    const [total, rows] = await prisma.$transaction([
      prisma.githubRepository.count({ where }),
      prisma.githubRepository.findMany({
        where,
        include: { syncPolicy: true },
        orderBy: [{ selected: 'desc' }, { fullName: 'asc' }],
        skip,
        take: query.perPage,
      }),
    ]);

    return {
      items: rows.map(toRepositorySummary),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.perPage),
    };
  }

  async countRepositories(workspaceId: string): Promise<{ total: number; selected: number }> {
    const prisma = this.getClient();
    const [total, selected] = await prisma.$transaction([
      prisma.githubRepository.count({ where: { workspaceId } }),
      prisma.githubRepository.count({ where: { workspaceId, selected: true } }),
    ]);
    return { total, selected };
  }

  async findRepositoryWithContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<GithubRepositoryWithContext | null> {
    const row = await this.getClient().githubRepository.findFirst({
      where: { id: repositoryId, workspaceId },
      include: {
        syncPolicy: true,
        installation: {
          include: {
            integration: true,
          },
        },
      },
    });

    if (!row) {
      return null;
    }

    return {
      repository: toRepositorySummary(row),
      installationStatus: row.installation.status,
      integrationStatus: row.installation.integration.status,
    };
  }

  async updateRepositorySelection(
    input: UpdateRepositorySelectionRecordInput,
  ): Promise<GithubRepositorySummary | null> {
    const prisma = this.getClient();
    const updated = await prisma.githubRepository.updateMany({
      where: { id: input.repositoryId, workspaceId: input.workspaceId },
      data: input.selected
        ? {
            selected: true,
            selectedByUserId: input.actorUserId,
            selectedAt: input.now,
            deselectedAt: null,
            retentionDeleteAfter: null,
          }
        : {
            selected: false,
            deselectedAt: input.now,
            retentionDeleteAfter: input.retentionDeleteAfter,
          },
    });

    if (updated.count === 0) {
      return null;
    }

    const row = await prisma.githubRepository.findFirst({
      where: { id: input.repositoryId, workspaceId: input.workspaceId },
      include: { syncPolicy: true },
    });
    return row ? toRepositorySummary(row) : null;
  }

  async updateRepositorySyncPolicy(
    input: UpdateSyncPolicyRecordInput,
  ): Promise<RepositorySyncPolicySummary | null> {
    const prisma = this.getClient();
    const repo = await prisma.githubRepository.findFirst({
      where: { id: input.repositoryId, workspaceId: input.workspaceId },
      select: { id: true },
    });
    if (!repo) {
      return null;
    }

    const prismaMode = toPrismaSyncPolicyMode(input.mode);
    const row = await prisma.repositorySyncPolicy.upsert({
      where: { repositoryId: input.repositoryId, workspaceId: input.workspaceId },
      create: {
        workspaceId: input.workspaceId,
        repositoryId: input.repositoryId,
        mode: prismaMode,
        scheduleCron: input.scheduleCron,
        autoSyncOnWebhook: input.autoSyncOnWebhook,
        updatedByUserId: input.updatedByUserId,
      },
      update: {
        mode: prismaMode,
        scheduleCron: input.scheduleCron,
        autoSyncOnWebhook: input.autoSyncOnWebhook,
        updatedByUserId: input.updatedByUserId,
      },
    });

    return toSyncPolicySummary(row);
  }

  async createWebhookDelivery(input: CreateWebhookDeliveryInput): Promise<{ id: string }> {
    try {
      const created = await this.getClient().webhookDelivery.create({
        data: {
          deliveryId: input.deliveryId,
          provider: 'GITHUB',
          eventType: input.eventType,
          installationExternalId: input.installationExternalId ?? null,
          repositoryExternalId: input.repositoryExternalId ?? null,
          signatureValid: input.signatureValid,
          status: input.status,
          reason: input.reason ?? null,
        },
        select: { id: true },
      });
      return created;
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('Duplicate webhook delivery rejected');
      }
      throw error;
    }
  }

  async updateWebhookDeliveryStatus(
    deliveryId: string,
    status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
    reason?: string | null,
  ): Promise<void> {
    await this.getClient().webhookDelivery.update({
      where: { deliveryId },
      data: {
        status,
        reason: reason ?? null,
      },
    });
  }

  async deleteWebhookDelivery(deliveryId: string): Promise<void> {
    await this.getClient().webhookDelivery.deleteMany({
      where: { deliveryId },
    });
  }

  async findInstallationsByExternalId(
    installationId: string,
  ): Promise<WebhookInstallationRecord[]> {
    const rows = await this.getClient().githubInstallation.findMany({
      where: { installationId },
      include: {
        integration: {
          select: { status: true },
        },
      },
    });
    return rows.map((row) => ({
      ...toInstallationRecord(row),
      integrationStatus: row.integration.status,
    }));
  }

  async updateInstallationStatusFromWebhook(
    workspaceId: string,
    installationRecordId: string,
    status: GithubInstallationStatus,
    timestamps: { suspendedAt?: Date | null; revokedAt?: Date | null },
    clearToken: boolean,
    options?: {
      allowedCurrentStatuses?: GithubInstallationStatus[];
      requireActiveIntegration?: boolean;
      retentionDeleteAfter?: Date;
    },
  ): Promise<boolean> {
    const now = timestamps.revokedAt ?? new Date();
    const retentionDeleteAfter =
      options?.retentionDeleteAfter ?? this.defaultRetentionDeleteAfter(now);

    return this.getClient().$transaction(async (tx) => {
      const result = await tx.githubInstallation.updateMany({
        where: {
          id: installationRecordId,
          workspaceId,
          ...(options?.allowedCurrentStatuses
            ? { status: { in: options.allowedCurrentStatuses } }
            : {}),
          ...(options?.requireActiveIntegration
            ? { integration: { status: 'ACTIVE', provider: 'GITHUB' } }
            : {}),
        },
        data: {
          status,
          ...(timestamps.suspendedAt !== undefined ? { suspendedAt: timestamps.suspendedAt } : {}),
          ...(timestamps.revokedAt !== undefined ? { revokedAt: timestamps.revokedAt } : {}),
          ...(clearToken ? { encryptedToken: null, tokenExpiresAt: null } : {}),
        },
      });

      if (result.count > 0 && status === 'REVOKED') {
        await tx.githubRepository.updateMany({
          where: {
            workspaceId,
            installationId: installationRecordId,
          },
          data: {
            selected: false,
            deselectedAt: now,
            retentionDeleteAfter,
          },
        });
      }

      return result.count > 0;
    });
  }

  async deselectRepositoriesRemovedFromInstallation(
    workspaceId: string,
    installationRecordId: string,
    githubRepoIds: string[],
    now: Date,
    retentionDeleteAfter: Date,
  ): Promise<string[]> {
    if (githubRepoIds.length === 0) {
      return [];
    }

    const prisma = this.getClient();
    const matching = await prisma.githubRepository.findMany({
      where: {
        workspaceId,
        installationId: installationRecordId,
        githubRepoId: { in: githubRepoIds },
        selected: true,
      },
      select: { id: true },
    });

    if (matching.length === 0) {
      return [];
    }

    const ids = matching.map((row) => row.id);
    await prisma.githubRepository.updateMany({
      where: {
        workspaceId,
        id: { in: ids },
        selected: true,
      },
      data: {
        selected: false,
        deselectedAt: now,
        retentionDeleteAfter,
      },
    });

    return ids;
  }

  async findEligibleRepositoriesForWebhookPush(
    githubRepoId: string,
  ): Promise<WebhookEligibleRepository[]> {
    const rows = await this.getClient().githubRepository.findMany({
      where: {
        githubRepoId,
        selected: true,
        installation: {
          status: 'ACTIVE',
          integration: {
            status: 'ACTIVE',
            provider: 'GITHUB',
          },
        },
        syncPolicy: {
          mode: 'WEBHOOK',
        },
      },
      include: {
        installation: {
          select: {
            id: true,
            installationId: true,
          },
        },
      },
    });

    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      installationRecordId: row.installation.id,
      installationExternalId: row.installation.installationId,
      githubRepoId: row.githubRepoId,
      fullName: row.fullName,
      defaultBranch: row.defaultBranch,
    }));
  }

  async updateRepositoryLastKnownCommit(
    workspaceId: string,
    repositoryId: string,
    commitSha: string,
  ): Promise<void> {
    await this.getClient().githubRepository.updateMany({
      where: { id: repositoryId, workspaceId },
      data: { lastKnownCommitSha: commitSha },
    });
  }
}
