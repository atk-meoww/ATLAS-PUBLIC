import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ListLocalActionsQuery } from '@atlas/contracts';
import {
  type GithubInstallationStatus,
  type IntegrationStatus,
  type LocalActionStatus as PrismaLocalActionStatus,
  type LocalActionType as PrismaLocalActionType,
  type LocalDeviceStatus as PrismaLocalDeviceStatus,
  normalizeStringArray,
  PrismaClient,
  withSqliteBusyRetry,
} from '@atlas/database';
import type {
  LocalActionStatus,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceStatus,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
} from '@atlas/shared-types';

export const LOCAL_AGENT_REPOSITORY_PORT = Symbol('LOCAL_AGENT_REPOSITORY_PORT');

export function toConsumedConsentTokenHash(consentTokenHash: string): string {
  return `consumed:${consentTokenHash}`;
}

export interface LocalPairingRecord {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  deviceName: string;
  capabilities: LocalCapability[];
  expiresAt: Date;
  consumedAt: Date | null;
  deviceId: string | null;
  createdAt: Date;
}

export interface LocalDeviceAuthRecord {
  device: LocalDeviceSummary;
  status: LocalDeviceStatus;
  tokenExpiresAt: Date | null;
  revokedAt: Date | null;
}

export interface LocalAgentRepositoryContext {
  id: string;
  workspaceId: string;
  fullName: string;
  selected: boolean;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

export interface LocalActionWithContext {
  action: LocalAgentActionRequestSummary;
  deviceStatus: LocalDeviceStatus;
  deviceTokenExpiresAt: Date | null;
  devicePairedByUserId?: string;
  repository: LocalAgentRepositoryContext;
  hasActiveAllowlist: boolean;
}

export interface CreatePairingRecordInput {
  workspaceId: string;
  createdByUserId: string;
  deviceName: string;
  codeHash: string;
  capabilities: LocalCapability[];
  expiresAt: Date;
}

export interface ConsumePairingAndCreateDeviceInput {
  codeHash: string;
  deviceName?: string;
  platform: string;
  agentVersion: string;
  loopbackPort: number;
  tokenHash: string;
  tokenPrefix: string;
  tokenExpiresAt: Date;
  now: Date;
}

export type ConsumePairingResult =
  | { ok: true; device: LocalDeviceSummary }
  | { ok: false; reason: 'INVALID_CODE' | 'ALREADY_CONSUMED' | 'EXPIRED' };

export interface CreateAllowlistRecordInput {
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  localPath: string;
  approvedByUserId: string;
}

export interface CreateActionRequestRecordInput {
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  allowlistId?: string | null;
  approvedRoot?: string | null;
  requestedByUserId: string;
  actionType: LocalActionType;
  targetPath: string;
  previewTitle: string;
  previewDetail: string;
  previewSha256: string;
  commandArgs: string[];
  writeContent: string | null;
  expiresAt: Date;
}

export interface DecideActionRecordInput {
  workspaceId: string;
  actionId: string;
  decision: 'approve' | 'deny';
  actorUserId: string;
  consentTokenHash: string | null;
  now: Date;
}

export type DecideActionResult =
  | { ok: true; action: LocalAgentActionRequestSummary }
  | { ok: false; reason: 'NOT_FOUND' | 'EXPIRED' | 'INVALID_STATUS' | 'CONFLICT' };

export interface VerifyConsentRecordInput {
  workspaceId: string;
  deviceId: string;
  actionId: string;
  consentTokenHash: string;
  previewSha256: string;
  allowlistId?: string;
  approvedRoot?: string;
  now: Date;
}

export type VerifyConsentResult =
  | { ok: true; action: LocalAgentActionRequestSummary }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'DENIED'
        | 'NOT_APPROVED'
        | 'EXPIRED'
        | 'ALREADY_EXECUTED'
        | 'CONSENT_ALREADY_CONSUMED'
        | 'INVALID_CONSENT_TOKEN'
        | 'PREVIEW_MISMATCH'
        | 'DEVICE_INACTIVE'
        | 'REPO_UNSELECTED'
        | 'REPO_INACTIVE'
        | 'ALLOWLIST_MISSING';
    };

export interface CompleteActionExecutionRecordInput {
  workspaceId: string;
  deviceId: string;
  actionId: string;
  consentTokenHash: string;
  previewSha256: string;
  executionStatus: 'EXECUTED' | 'FAILED';
  exitCode: number | null;
  executionSummary: string | null;
  now: Date;
}

export type CompleteActionExecutionResult =
  | { ok: true; action: LocalAgentActionRequestSummary }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'DENIED'
        | 'NOT_APPROVED'
        | 'EXPIRED'
        | 'ALREADY_EXECUTED'
        | 'INVALID_CONSENT_TOKEN'
        | 'PREVIEW_MISMATCH';
    };

export interface LocalAgentRepositoryPort {
  createPairing(input: CreatePairingRecordInput): Promise<LocalPairingRecord>;
  consumePairingAndCreateDevice(
    input: ConsumePairingAndCreateDeviceInput,
  ): Promise<ConsumePairingResult>;

  findDeviceByTokenHash(tokenHash: string): Promise<LocalDeviceAuthRecord | null>;
  touchDeviceLastSeen(workspaceId: string, deviceId: string, now: Date): Promise<void>;
  listDevices(workspaceId: string): Promise<LocalDeviceSummary[]>;
  findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null>;
  revokeDevice(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    now: Date,
  ): Promise<LocalDeviceSummary | null>;

  findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<LocalAgentRepositoryContext | null>;

  listAllowlists(workspaceId: string, deviceId: string): Promise<LocalDirectoryAllowlistSummary[]>;
  listActiveAllowlistsForDevice(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]>;
  findActiveAllowlistForRepo(
    workspaceId: string,
    deviceId: string,
    repositoryId: string,
  ): Promise<LocalDirectoryAllowlistSummary | null>;
  createAllowlist(input: CreateAllowlistRecordInput): Promise<LocalDirectoryAllowlistSummary>;
  revokeAllowlist(
    workspaceId: string,
    deviceId: string,
    entryId: string,
    now: Date,
  ): Promise<LocalDirectoryAllowlistSummary | null>;

  createActionRequest(
    input: CreateActionRequestRecordInput,
  ): Promise<LocalAgentActionRequestSummary>;
  listActionRequests(
    workspaceId: string,
    query: ListLocalActionsQuery,
  ): Promise<LocalAgentActionRequestSummary[]>;
  findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<LocalActionWithContext | null>;
  decideActionRequest(input: DecideActionRecordInput): Promise<DecideActionResult>;
  verifyAndConsumeConsent(input: VerifyConsentRecordInput): Promise<VerifyConsentResult>;
  completeActionExecution(
    input: CompleteActionExecutionRecordInput,
  ): Promise<CompleteActionExecutionResult>;
}

const VALID_CAPABILITIES = new Set<LocalCapability>([
  'read',
  'file_write',
  'run_tests',
  'install_package',
  'shell_command',
  'vm_manage',
]);

function normalizeCapabilities(raw: unknown): LocalCapability[] {
  const result: LocalCapability[] = [];
  for (const item of normalizeStringArray(raw)) {
    if (VALID_CAPABILITIES.has(item as LocalCapability)) {
      result.push(item as LocalCapability);
    }
  }
  return result.length > 0 ? result : ['read'];
}

function mapDeviceStatus(status: PrismaLocalDeviceStatus): LocalDeviceStatus {
  return status;
}

function mapActionType(actionType: PrismaLocalActionType): LocalActionType {
  return actionType;
}

function mapActionStatus(status: PrismaLocalActionStatus): LocalActionStatus {
  return status;
}

function toLocalDeviceSummary(row: {
  id: string;
  workspaceId: string;
  pairedByUserId: string;
  deviceName: string;
  platform: string;
  agentVersion: string;
  loopbackPort: number;
  status: PrismaLocalDeviceStatus;
  tokenPrefix: string | null;
  tokenExpiresAt: Date | null;
  capabilities: unknown;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): LocalDeviceSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pairedByUserId: row.pairedByUserId,
    deviceName: row.deviceName,
    platform: row.platform,
    agentVersion: row.agentVersion,
    loopbackPort: row.loopbackPort,
    status: mapDeviceStatus(row.status),
    tokenPrefix: row.tokenPrefix,
    tokenExpiresAt: row.tokenExpiresAt ? row.tokenExpiresAt.toISOString() : null,
    capabilities: normalizeCapabilities(row.capabilities),
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokedByUserId: row.revokedByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAllowlistSummary(row: {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  localPath: string;
  approvedByUserId: string;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): LocalDirectoryAllowlistSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    deviceId: row.deviceId,
    repositoryId: row.repositoryId,
    localPath: row.localPath,
    approvedByUserId: row.approvedByUserId,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toActionRequestSummary(row: {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  allowlistId: string | null;
  approvedRoot: string | null;
  requestedByUserId: string;
  actionType: PrismaLocalActionType;
  targetPath: string;
  previewTitle: string;
  previewDetail: string;
  previewSha256: string;
  commandArgs: unknown;
  writeContent: string | null;
  status: PrismaLocalActionStatus;
  consentedByUserId: string | null;
  consentedAt: Date | null;
  expiresAt: Date;
  executedAt: Date | null;
  executionExitCode: number | null;
  executionSummary: string | null;
  createdAt: Date;
  updatedAt: Date;
}): LocalAgentActionRequestSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    deviceId: row.deviceId,
    repositoryId: row.repositoryId,
    allowlistId: row.allowlistId ?? null,
    approvedRoot: row.approvedRoot ?? null,
    requestedByUserId: row.requestedByUserId,
    actionType: mapActionType(row.actionType),
    targetPath: row.targetPath,
    previewTitle: row.previewTitle,
    previewDetail: row.previewDetail,
    previewSha256: row.previewSha256,
    commandArgs: normalizeStringArray(row.commandArgs),
    writeContent: row.writeContent,
    status: mapActionStatus(row.status),
    consentedByUserId: row.consentedByUserId,
    consentedAt: row.consentedAt ? row.consentedAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
    executedAt: row.executedAt ? row.executedAt.toISOString() : null,
    executionExitCode: row.executionExitCode,
    executionSummary: row.executionSummary,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Prisma-backed repository for Local Agent pairing codes, scoped devices, repo-tied directory
 * allowlists, and explicit consent-gated action requests.
 * All workspace operations filter strictly by `workspaceId`, and hashes are never returned.
 */
export class PrismaLocalAgentRepository implements LocalAgentRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async createPairing(input: CreatePairingRecordInput): Promise<LocalPairingRecord> {
    const row = await this.getClient().localAgentPairing.create({
      data: {
        workspaceId: input.workspaceId,
        createdByUserId: input.createdByUserId,
        deviceName: input.deviceName,
        codeHash: input.codeHash,
        capabilities: input.capabilities,
        expiresAt: input.expiresAt,
      },
    });

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      createdByUserId: row.createdByUserId,
      deviceName: row.deviceName,
      capabilities: normalizeCapabilities(row.capabilities),
      expiresAt: row.expiresAt,
      consumedAt: row.consumedAt,
      deviceId: row.deviceId,
      createdAt: row.createdAt,
    };
  }

  async consumePairingAndCreateDevice(
    input: ConsumePairingAndCreateDeviceInput,
  ): Promise<ConsumePairingResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const pairing = await tx.localAgentPairing.findUnique({
        where: { codeHash: input.codeHash },
      });
      if (!pairing) {
        return { ok: false, reason: 'INVALID_CODE' };
      }
      if (pairing.consumedAt !== null) {
        return { ok: false, reason: 'ALREADY_CONSUMED' };
      }
      if (pairing.expiresAt <= input.now) {
        return { ok: false, reason: 'EXPIRED' };
      }

      const consumed = await tx.localAgentPairing.updateMany({
        where: {
          id: pairing.id,
          workspaceId: pairing.workspaceId,
          consumedAt: null,
          expiresAt: { gt: input.now },
        },
        data: {
          consumedAt: input.now,
        },
      });
      if (consumed.count !== 1) {
        return { ok: false, reason: 'ALREADY_CONSUMED' };
      }

      const device = await tx.localDevice.create({
        data: {
          workspaceId: pairing.workspaceId,
          pairedByUserId: pairing.createdByUserId,
          deviceName: input.deviceName ?? pairing.deviceName,
          platform: input.platform,
          agentVersion: input.agentVersion,
          loopbackPort: input.loopbackPort,
          status: 'ACTIVE',
          tokenHash: input.tokenHash,
          tokenPrefix: input.tokenPrefix,
          tokenExpiresAt: input.tokenExpiresAt,
          capabilities: normalizeCapabilities(pairing.capabilities),
          lastSeenAt: input.now,
        },
      });

      await tx.localAgentPairing.updateMany({
        where: {
          id: pairing.id,
          workspaceId: pairing.workspaceId,
        },
        data: {
          deviceId: device.id,
        },
      });

      return { ok: true, device: toLocalDeviceSummary(device) };
    });
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<LocalDeviceAuthRecord | null> {
    const row = await this.getClient().localDevice.findUnique({
      where: { tokenHash },
    });
    if (!row) {
      return null;
    }
    return {
      device: toLocalDeviceSummary(row),
      status: mapDeviceStatus(row.status),
      tokenExpiresAt: row.tokenExpiresAt,
      revokedAt: row.revokedAt,
    };
  }

  async touchDeviceLastSeen(workspaceId: string, deviceId: string, now: Date): Promise<void> {
    await this.getClient().localDevice.updateMany({
      where: { id: deviceId, workspaceId, status: 'ACTIVE' },
      data: { lastSeenAt: now },
    });
  }

  async listDevices(workspaceId: string): Promise<LocalDeviceSummary[]> {
    const rows = await this.getClient().localDevice.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toLocalDeviceSummary);
  }

  async findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null> {
    const row = await this.getClient().localDevice.findFirst({
      where: { id: deviceId, workspaceId },
    });
    return row ? toLocalDeviceSummary(row) : null;
  }

  async revokeDevice(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    now: Date,
  ): Promise<LocalDeviceSummary | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.localDevice.findFirst({
        where: { id: deviceId, workspaceId },
      });
      if (!existing) {
        return null;
      }

      await tx.localDevice.updateMany({
        where: { id: deviceId, workspaceId },
        data: {
          status: 'REVOKED',
          revokedAt: now,
          revokedByUserId: actorUserId,
          tokenHash: null,
          tokenPrefix: null,
        },
      });

      await tx.localDirectoryAllowlist.updateMany({
        where: { workspaceId, deviceId, revokedAt: null },
        data: { revokedAt: now },
      });

      await tx.localAgentActionRequest.updateMany({
        where: {
          workspaceId,
          deviceId,
          status: { in: ['PENDING_CONSENT', 'APPROVED'] },
          executedAt: null,
        },
        data: {
          status: 'EXPIRED',
          consentTokenHash: null,
        },
      });

      const updated = await tx.localDevice.findFirst({
        where: { id: deviceId, workspaceId },
      });
      return updated ? toLocalDeviceSummary(updated) : null;
    });
  }

  async findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<LocalAgentRepositoryContext | null> {
    const row = await this.getClient().githubRepository.findFirst({
      where: { id: repositoryId, workspaceId },
      include: {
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
      id: row.id,
      workspaceId: row.workspaceId,
      fullName: row.fullName,
      selected: row.selected,
      installationStatus: row.installation.status,
      integrationStatus: row.installation.integration.status,
    };
  }

  async listAllowlists(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    const rows = await this.getClient().localDirectoryAllowlist.findMany({
      where: { workspaceId, deviceId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toAllowlistSummary);
  }

  async listActiveAllowlistsForDevice(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    const rows = await this.getClient().localDirectoryAllowlist.findMany({
      where: {
        workspaceId,
        deviceId,
        revokedAt: null,
        repository: {
          workspaceId,
          selected: true,
          installation: {
            workspaceId,
            status: 'ACTIVE',
            integration: {
              workspaceId,
              status: 'ACTIVE',
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toAllowlistSummary);
  }

  async findActiveAllowlistForRepo(
    workspaceId: string,
    deviceId: string,
    repositoryId: string,
  ): Promise<LocalDirectoryAllowlistSummary | null> {
    const row = await this.getClient().localDirectoryAllowlist.findFirst({
      where: {
        workspaceId,
        deviceId,
        repositoryId,
        revokedAt: null,
        repository: {
          workspaceId,
          selected: true,
          installation: {
            workspaceId,
            status: 'ACTIVE',
            integration: {
              workspaceId,
              status: 'ACTIVE',
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return row ? toAllowlistSummary(row) : null;
  }

  async createAllowlist(
    input: CreateAllowlistRecordInput,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const prisma = this.getClient();
    return withSqliteBusyRetry(() =>
      prisma.$transaction(async (tx) => {
        await tx.localDevice.updateMany({
          where: { id: input.deviceId, workspaceId: input.workspaceId },
          data: { updatedAt: new Date() },
        });

        const activeForRepo = await tx.localDirectoryAllowlist.findFirst({
          where: {
            workspaceId: input.workspaceId,
            deviceId: input.deviceId,
            repositoryId: input.repositoryId,
            revokedAt: null,
          },
        });
        if (activeForRepo) {
          throw new ConflictException(
            'An active allowlist directory already exists for this repository on this device; remove it first',
          );
        }

        const existing = await tx.localDirectoryAllowlist.findFirst({
          where: {
            workspaceId: input.workspaceId,
            deviceId: input.deviceId,
            localPath: input.localPath,
          },
        });

        if (existing) {
          if (existing.revokedAt === null) {
            throw new ConflictException(
              'Local directory path is already allowlisted for this device',
            );
          }
          if (existing.repositoryId !== input.repositoryId) {
            throw new ConflictException(
              'This local path was previously bound to another repository on this device; choose a new path',
            );
          }
          const reactivated = await tx.localDirectoryAllowlist.update({
            where: { id: existing.id, workspaceId: input.workspaceId },
            data: {
              approvedByUserId: input.approvedByUserId,
              revokedAt: null,
            },
          });
          return toAllowlistSummary(reactivated);
        }

        const created = await tx.localDirectoryAllowlist.create({
          data: {
            workspaceId: input.workspaceId,
            deviceId: input.deviceId,
            repositoryId: input.repositoryId,
            localPath: input.localPath,
            approvedByUserId: input.approvedByUserId,
          },
        });
        return toAllowlistSummary(created);
      }),
    );
  }

  async revokeAllowlist(
    workspaceId: string,
    deviceId: string,
    entryId: string,
    now: Date,
  ): Promise<LocalDirectoryAllowlistSummary | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.localDirectoryAllowlist.findFirst({
        where: { id: entryId, workspaceId, deviceId },
      });
      if (!existing) {
        return null;
      }

      if (existing.revokedAt === null) {
        await tx.localDirectoryAllowlist.updateMany({
          where: { id: entryId, workspaceId, deviceId, revokedAt: null },
          data: { revokedAt: now },
        });
      }

      const updated = await tx.localDirectoryAllowlist.findFirst({
        where: { id: entryId, workspaceId, deviceId },
      });
      return updated ? toAllowlistSummary(updated) : null;
    });
  }

  async createActionRequest(
    input: CreateActionRequestRecordInput,
  ): Promise<LocalAgentActionRequestSummary> {
    const row = await this.getClient().localAgentActionRequest.create({
      data: {
        workspaceId: input.workspaceId,
        deviceId: input.deviceId,
        repositoryId: input.repositoryId,
        allowlistId: input.allowlistId ?? null,
        approvedRoot: input.approvedRoot ?? null,
        requestedByUserId: input.requestedByUserId,
        actionType: input.actionType,
        targetPath: input.targetPath,
        previewTitle: input.previewTitle,
        previewDetail: input.previewDetail,
        previewSha256: input.previewSha256,
        commandArgs: input.commandArgs,
        writeContent: input.writeContent,
        status: 'PENDING_CONSENT',
        expiresAt: input.expiresAt,
      },
    });
    return toActionRequestSummary(row);
  }

  async listActionRequests(
    workspaceId: string,
    query: ListLocalActionsQuery,
  ): Promise<LocalAgentActionRequestSummary[]> {
    const rows = await this.getClient().localAgentActionRequest.findMany({
      where: {
        workspaceId,
        ...(query.deviceId ? { deviceId: query.deviceId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });
    return rows.map(toActionRequestSummary);
  }

  async findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<LocalActionWithContext | null> {
    const prisma = this.getClient();
    const row = await prisma.localAgentActionRequest.findFirst({
      where: { id: actionId, workspaceId },
      include: {
        device: true,
        repository: {
          include: {
            installation: {
              include: {
                integration: true,
              },
            },
          },
        },
      },
    });
    if (!row) {
      return null;
    }

    const activeAllowlist = row.allowlistId
      ? await prisma.localDirectoryAllowlist.findFirst({
          where: {
            id: row.allowlistId,
            workspaceId,
            deviceId: row.deviceId,
            repositoryId: row.repositoryId,
            revokedAt: null,
          },
        })
      : null;

    return {
      action: toActionRequestSummary(row),
      deviceStatus: mapDeviceStatus(row.device.status),
      deviceTokenExpiresAt: row.device.tokenExpiresAt,
      devicePairedByUserId: row.device.pairedByUserId,
      repository: {
        id: row.repository.id,
        workspaceId: row.repository.workspaceId,
        fullName: row.repository.fullName,
        selected: row.repository.selected,
        installationStatus: row.repository.installation.status,
        integrationStatus: row.repository.installation.integration.status,
      },
      hasActiveAllowlist: activeAllowlist !== null,
    };
  }

  async decideActionRequest(input: DecideActionRecordInput): Promise<DecideActionResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.localAgentActionRequest.findFirst({
        where: { id: input.actionId, workspaceId: input.workspaceId },
      });
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.status !== 'PENDING_CONSENT') {
        return { ok: false, reason: 'INVALID_STATUS' };
      }
      if (existing.expiresAt <= input.now) {
        await tx.localAgentActionRequest.updateMany({
          where: {
            id: input.actionId,
            workspaceId: input.workspaceId,
            status: 'PENDING_CONSENT',
          },
          data: {
            status: 'EXPIRED',
            consentTokenHash: null,
          },
        });
        return { ok: false, reason: 'EXPIRED' };
      }

      const nextStatus: PrismaLocalActionStatus =
        input.decision === 'approve' ? 'APPROVED' : 'DENIED';
      const updatedCount = await tx.localAgentActionRequest.updateMany({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
          status: 'PENDING_CONSENT',
          expiresAt: { gt: input.now },
        },
        data: {
          status: nextStatus,
          consentedByUserId: input.actorUserId,
          consentedAt: input.now,
          consentTokenHash: input.decision === 'approve' ? input.consentTokenHash : null,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'CONFLICT' };
      }

      const updated = await tx.localAgentActionRequest.findFirst({
        where: { id: input.actionId, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      return { ok: true, action: toActionRequestSummary(updated) };
    });
  }

  async verifyAndConsumeConsent(input: VerifyConsentRecordInput): Promise<VerifyConsentResult> {
    const prisma = this.getClient();
    const consumedHash = toConsumedConsentTokenHash(input.consentTokenHash);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.localAgentActionRequest.findFirst({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
        },
        include: {
          device: true,
          repository: {
            include: {
              installation: {
                include: {
                  integration: true,
                },
              },
            },
          },
        },
      });

      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      if (
        existing.device.status !== 'ACTIVE' ||
        existing.device.revokedAt !== null ||
        existing.device.tokenExpiresAt === null ||
        existing.device.tokenExpiresAt <= input.now
      ) {
        return { ok: false, reason: 'DEVICE_INACTIVE' };
      }

      if (existing.status === 'DENIED') {
        return { ok: false, reason: 'DENIED' };
      }
      if (existing.status === 'PENDING_CONSENT') {
        return { ok: false, reason: 'NOT_APPROVED' };
      }
      if (existing.status === 'EXECUTED' || existing.status === 'FAILED' || existing.executedAt) {
        return { ok: false, reason: 'ALREADY_EXECUTED' };
      }
      if (existing.status === 'EXPIRED' || existing.expiresAt <= input.now) {
        if (existing.status === 'APPROVED' && existing.expiresAt <= input.now) {
          await tx.localAgentActionRequest.updateMany({
            where: { id: existing.id, workspaceId: input.workspaceId, status: 'APPROVED' },
            data: { status: 'EXPIRED', consentTokenHash: null },
          });
        }
        return { ok: false, reason: 'EXPIRED' };
      }

      if (existing.previewSha256 !== input.previewSha256) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }

      if (input.allowlistId !== undefined && existing.allowlistId !== input.allowlistId) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }
      if (input.approvedRoot !== undefined && existing.approvedRoot !== input.approvedRoot) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }

      if (existing.consentTokenHash === consumedHash) {
        return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
      }
      if (existing.consentTokenHash !== input.consentTokenHash) {
        return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
      }

      if (!existing.repository.selected) {
        return { ok: false, reason: 'REPO_UNSELECTED' };
      }
      if (
        existing.repository.installation.status !== 'ACTIVE' ||
        existing.repository.installation.integration.status !== 'ACTIVE'
      ) {
        return { ok: false, reason: 'REPO_INACTIVE' };
      }

      if (!existing.allowlistId) {
        return { ok: false, reason: 'ALLOWLIST_MISSING' };
      }
      const activeAllowlist = await tx.localDirectoryAllowlist.findFirst({
        where: {
          id: existing.allowlistId,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
          repositoryId: existing.repositoryId,
          revokedAt: null,
        },
      });
      if (!activeAllowlist) {
        return { ok: false, reason: 'ALLOWLIST_MISSING' };
      }

      const updatedCount = await tx.localAgentActionRequest.updateMany({
        where: {
          id: existing.id,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
          status: 'APPROVED',
          consentTokenHash: input.consentTokenHash,
          previewSha256: input.previewSha256,
          expiresAt: { gt: input.now },
          executedAt: null,
        },
        data: {
          consentTokenHash: consumedHash,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
      }

      const updated = await tx.localAgentActionRequest.findFirst({
        where: { id: existing.id, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      return { ok: true, action: toActionRequestSummary(updated) };
    });
  }

  async completeActionExecution(
    input: CompleteActionExecutionRecordInput,
  ): Promise<CompleteActionExecutionResult> {
    const prisma = this.getClient();
    const consumedHash = toConsumedConsentTokenHash(input.consentTokenHash);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.localAgentActionRequest.findFirst({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
        },
      });

      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.status === 'DENIED') {
        return { ok: false, reason: 'DENIED' };
      }
      if (existing.status === 'PENDING_CONSENT') {
        return { ok: false, reason: 'NOT_APPROVED' };
      }
      if (existing.status === 'EXECUTED' || existing.status === 'FAILED' || existing.executedAt) {
        return { ok: false, reason: 'ALREADY_EXECUTED' };
      }
      if (existing.status === 'EXPIRED') {
        return { ok: false, reason: 'EXPIRED' };
      }

      if (existing.previewSha256 !== input.previewSha256) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }

      const isPreVerified = existing.consentTokenHash === consumedHash;
      const isDirectToken = existing.consentTokenHash === input.consentTokenHash;
      if (!isPreVerified && !isDirectToken) {
        return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
      }

      if (isDirectToken && existing.expiresAt <= input.now) {
        await tx.localAgentActionRequest.updateMany({
          where: { id: existing.id, workspaceId: input.workspaceId, status: 'APPROVED' },
          data: { status: 'EXPIRED', consentTokenHash: null },
        });
        return { ok: false, reason: 'EXPIRED' };
      }

      const updatedCount = await tx.localAgentActionRequest.updateMany({
        where: {
          id: existing.id,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
          status: 'APPROVED',
          previewSha256: input.previewSha256,
          consentTokenHash: { in: [input.consentTokenHash, consumedHash] },
          executedAt: null,
        },
        data: {
          status: input.executionStatus,
          executedAt: input.now,
          executionExitCode: input.exitCode,
          executionSummary: input.executionSummary,
          consentTokenHash: null,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'ALREADY_EXECUTED' };
      }

      const updated = await tx.localAgentActionRequest.findFirst({
        where: { id: existing.id, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      return { ok: true, action: toActionRequestSummary(updated) };
    });
  }
}
