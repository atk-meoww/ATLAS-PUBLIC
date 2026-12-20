import { timingSafeEqual } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ListVirtualLabActionsQuery, ListVirtualLabPlansQuery } from '@atlas/contracts';
import {
  type LocalDeviceStatus as PrismaLocalDeviceStatus,
  normalizeStringArray,
  PrismaClient,
  type VirtualLabActionStatus as PrismaVirtualLabActionStatus,
  type VirtualLabActionType as PrismaVirtualLabActionType,
  type VirtualLabNetworkMode as PrismaVirtualLabNetworkMode,
  type VirtualLabVmStatus as PrismaVirtualLabVmStatus,
} from '@atlas/database';
import type {
  LocalCapability,
  LocalDeviceStatus,
  LocalDeviceSummary,
  VirtualLabActionRequestSummary,
  VirtualLabActionType,
  VirtualLabNetworkMode,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  VirtualLabVmStatus,
} from '@atlas/shared-types';

export const VIRTUAL_LAB_REPOSITORY_PORT = Symbol('VIRTUAL_LAB_REPOSITORY_PORT');

export function toConsumedVirtualLabConsentTokenHash(consentTokenHash: string): string {
  return `consumed:${consentTokenHash}`;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function isPrismaUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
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

export interface VirtualLabActionWithContext {
  action: VirtualLabActionRequestSummary;
  plan: VirtualLabVmPlanSummary;
  snapshotCount: number;
  deviceStatus: LocalDeviceStatus;
  deviceTokenExpiresAt: Date | null;
  deviceRevokedAt: Date | null;
  deviceCapabilities: LocalCapability[];
}

export interface CreateVirtualLabPlanRecordInput {
  workspaceId: string;
  createdByUserId: string;
  name: string;
  vmName: string;
  guestOs: string;
  cpuCount: number;
  memoryMb: number;
  diskGb: number;
  networkMode: VirtualLabNetworkMode;
  notes: string | null;
}

export interface ConfirmVirtualLabBridgedRecordInput {
  workspaceId: string;
  planId: string;
  actorUserId: string;
  now: Date;
}

export type ConfirmVirtualLabBridgedResult =
  { ok: true; plan: VirtualLabVmPlanSummary } | { ok: false; reason: 'NOT_FOUND' | 'PLAN_DELETED' };

export interface CreateVirtualLabSnapshotRecordInput {
  workspaceId: string;
  planId: string;
  snapshotName: string;
  description: string | null;
  createdByUserId: string;
  actionRequestId: string | null;
}

export interface CreateVirtualLabActionRecordInput {
  workspaceId: string;
  planId: string;
  deviceId: string;
  requestedByUserId: string;
  actionType: VirtualLabActionType;
  commandArgs: string[];
  previewText: string;
  previewSha256: string;
  consentExpiresAt: Date;
}

export interface DecideVirtualLabActionRecordInput {
  workspaceId: string;
  actionId: string;
  decision: 'approve' | 'deny';
  actorUserId: string;
  decisionReason: string | null;
  consentTokenHash: string | null;
  now: Date;
}

export type DecideVirtualLabActionResult =
  | { ok: true; action: VirtualLabActionRequestSummary }
  | { ok: false; reason: 'NOT_FOUND' | 'EXPIRED' | 'INVALID_STATUS' | 'CONFLICT' };

export interface VerifyVirtualLabConsentRecordInput {
  workspaceId: string;
  deviceId: string;
  actionId: string;
  consentTokenHash: string;
  previewSha256: string;
  now: Date;
}

export type VerifyVirtualLabConsentResult =
  | {
      ok: true;
      action: VirtualLabActionRequestSummary;
      plan: VirtualLabVmPlanSummary;
      snapshotCount: number;
    }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'DEVICE_MISMATCH'
        | 'DEVICE_INACTIVE'
        | 'MISSING_CAPABILITY'
        | 'DENIED'
        | 'NOT_APPROVED'
        | 'EXPIRED'
        | 'ALREADY_EXECUTED'
        | 'CONSENT_ALREADY_CONSUMED'
        | 'INVALID_CONSENT_TOKEN'
        | 'PREVIEW_MISMATCH'
        | 'PLAN_DELETED'
        | 'SNAPSHOT_REQUIRED'
        | 'BRIDGED_CONFIRMATION_REQUIRED';
    };

export interface CompleteVirtualLabActionRecordInput {
  workspaceId: string;
  deviceId: string;
  actionId: string;
  consentTokenHash: string;
  previewSha256: string;
  executionStatus: 'EXECUTED' | 'FAILED';
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  errorMessage: string | null;
  snapshotId: string | null;
  now: Date;
}

export type CompleteVirtualLabActionResult =
  | { ok: true; action: VirtualLabActionRequestSummary; plan: VirtualLabVmPlanSummary }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'DEVICE_MISMATCH'
        | 'DENIED'
        | 'NOT_APPROVED'
        | 'EXPIRED'
        | 'ALREADY_EXECUTED'
        | 'INVALID_CONSENT_TOKEN'
        | 'PREVIEW_MISMATCH';
    };

export interface VirtualLabRepositoryPort {
  createPlan(input: CreateVirtualLabPlanRecordInput): Promise<VirtualLabVmPlanSummary>;
  listPlans(
    workspaceId: string,
    query: ListVirtualLabPlansQuery,
  ): Promise<VirtualLabVmPlanSummary[]>;
  findPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanSummary | null>;
  getPlanDetail(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail | null>;
  confirmBridged(
    input: ConfirmVirtualLabBridgedRecordInput,
  ): Promise<ConfirmVirtualLabBridgedResult>;

  listSnapshots(workspaceId: string, planId: string): Promise<VirtualLabSnapshotSummary[]>;
  countSnapshots(workspaceId: string, planId: string): Promise<number>;
  createSnapshot(input: CreateVirtualLabSnapshotRecordInput): Promise<VirtualLabSnapshotSummary>;

  findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null>;

  createActionRequest(
    input: CreateVirtualLabActionRecordInput,
  ): Promise<VirtualLabActionRequestSummary>;
  listActionRequests(
    workspaceId: string,
    query: ListVirtualLabActionsQuery,
  ): Promise<VirtualLabActionRequestSummary[]>;
  findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<VirtualLabActionWithContext | null>;
  decideActionRequest(
    input: DecideVirtualLabActionRecordInput,
  ): Promise<DecideVirtualLabActionResult>;
  verifyAndConsumeConsent(
    input: VerifyVirtualLabConsentRecordInput,
  ): Promise<VerifyVirtualLabConsentResult>;
  completeActionExecution(
    input: CompleteVirtualLabActionRecordInput,
  ): Promise<CompleteVirtualLabActionResult>;
}

function toPlanSummary(row: {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  name: string;
  vmName: string;
  guestOs: string;
  cpuCount: number;
  memoryMb: number;
  diskGb: number;
  networkMode: PrismaVirtualLabNetworkMode;
  status: PrismaVirtualLabVmStatus;
  bridgedWarningAccepted: boolean;
  bridgedConfirmedByUserId: string | null;
  bridgedConfirmedAt: Date | null;
  lastHypervisorCheckAt: Date | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}): VirtualLabVmPlanSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    createdByUserId: row.createdByUserId,
    name: row.name,
    vmName: row.vmName,
    guestOs: row.guestOs,
    cpuCount: row.cpuCount,
    memoryMb: row.memoryMb,
    diskGb: row.diskGb,
    networkMode: row.networkMode,
    status: row.status,
    bridgedWarningAccepted: row.bridgedWarningAccepted,
    bridgedConfirmedByUserId: row.bridgedConfirmedByUserId,
    bridgedConfirmedAt: row.bridgedConfirmedAt ? row.bridgedConfirmedAt.toISOString() : null,
    lastHypervisorCheckAt: row.lastHypervisorCheckAt
      ? row.lastHypervisorCheckAt.toISOString()
      : null,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSnapshotSummary(row: {
  id: string;
  workspaceId: string;
  planId: string;
  snapshotName: string;
  description: string | null;
  createdByUserId: string;
  actionRequestId: string | null;
  createdAt: Date;
}): VirtualLabSnapshotSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    planId: row.planId,
    snapshotName: row.snapshotName,
    description: row.description,
    createdByUserId: row.createdByUserId,
    actionRequestId: row.actionRequestId,
    createdAt: row.createdAt.toISOString(),
  };
}

function toActionSummary(row: {
  id: string;
  workspaceId: string;
  planId: string;
  deviceId: string;
  requestedByUserId: string;
  actionType: PrismaVirtualLabActionType;
  status: PrismaVirtualLabActionStatus;
  commandArgs: unknown;
  previewText: string;
  previewSha256: string;
  consentExpiresAt: Date | null;
  decidedByUserId: string | null;
  decidedAt: Date | null;
  decisionReason: string | null;
  executedAt: Date | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  errorMessage: string | null;
  snapshotId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): VirtualLabActionRequestSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    planId: row.planId,
    deviceId: row.deviceId,
    requestedByUserId: row.requestedByUserId,
    actionType: row.actionType,
    status: row.status,
    commandArgs: normalizeStringArray(row.commandArgs),
    previewText: row.previewText,
    previewSha256: row.previewSha256,
    consentExpiresAt: row.consentExpiresAt ? row.consentExpiresAt.toISOString() : null,
    decidedByUserId: row.decidedByUserId,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    decisionReason: row.decisionReason,
    executedAt: row.executedAt ? row.executedAt.toISOString() : null,
    exitCode: row.exitCode,
    stdout: row.stdout,
    stderr: row.stderr,
    errorMessage: row.errorMessage,
    snapshotId: row.snapshotId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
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
    status: row.status,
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

export function extractRequestedNetworkModeFromArgs(
  actionType: VirtualLabActionType,
  commandArgs: readonly string[],
  planNetworkMode: VirtualLabNetworkMode,
): VirtualLabNetworkMode {
  if (actionType !== 'MODIFY_VM') {
    return planNetworkMode;
  }
  for (let i = 0; i < commandArgs.length - 1; i += 1) {
    if (commandArgs[i] === '--nic1') {
      const modeArg = commandArgs[i + 1];
      if (modeArg === 'nat') return 'NAT';
      if (modeArg === 'hostonly') return 'HOST_ONLY';
      if (modeArg === 'intnet') return 'INTERNAL';
      if (modeArg === 'bridged') return 'BRIDGED';
    }
  }
  return planNetworkMode;
}

export function extractModifyPlanUpdatesFromArgs(commandArgs: readonly string[]): {
  cpuCount?: number;
  memoryMb?: number;
  networkMode?: VirtualLabNetworkMode;
} {
  const updates: {
    cpuCount?: number;
    memoryMb?: number;
    networkMode?: VirtualLabNetworkMode;
  } = {};

  for (let i = 0; i < commandArgs.length - 1; i += 1) {
    const flag = commandArgs[i];
    const value = commandArgs[i + 1];
    if (flag === '--cpus' && value) {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 16) {
        updates.cpuCount = parsed;
      }
    } else if (flag === '--memory' && value) {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 512 && parsed <= 65536) {
        updates.memoryMb = parsed;
      }
    } else if (flag === '--nic1' && value) {
      if (value === 'nat') updates.networkMode = 'NAT';
      else if (value === 'hostonly') updates.networkMode = 'HOST_ONLY';
      else if (value === 'intnet') updates.networkMode = 'INTERNAL';
      else if (value === 'bridged') updates.networkMode = 'BRIDGED';
    }
  }

  return updates;
}

export function extractSnapshotNameFromArgs(commandArgs: readonly string[]): string | null {
  if (
    commandArgs.length >= 5 &&
    commandArgs[1] === 'snapshot' &&
    commandArgs[3] === 'take' &&
    commandArgs[4]
  ) {
    return commandArgs[4];
  }
  return null;
}

export function deriveNextPlanStatusAfterExecution(
  actionType: VirtualLabActionType,
  currentStatus: VirtualLabVmStatus,
): VirtualLabVmStatus {
  switch (actionType) {
    case 'CREATE_VM':
      return 'READY';
    case 'START_VM':
      return 'RUNNING';
    case 'STOP_VM':
      return 'STOPPED';
    case 'DELETE_VM':
      return 'DELETED';
    case 'CREATE_SNAPSHOT':
    case 'MODIFY_VM':
      return currentStatus;
  }
}

/**
 * Prisma-backed repository for P2 Virtual Lab VM plans, snapshots, and consent-gated VM action requests.
 * All workspace operations filter strictly by `workspaceId`, and `consentTokenHash` is never returned.
 */
export class PrismaVirtualLabRepository implements VirtualLabRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async createPlan(input: CreateVirtualLabPlanRecordInput): Promise<VirtualLabVmPlanSummary> {
    try {
      const row = await this.getClient().virtualLabVmPlan.create({
        data: {
          workspaceId: input.workspaceId,
          createdByUserId: input.createdByUserId,
          name: input.name,
          vmName: input.vmName,
          guestOs: input.guestOs,
          cpuCount: input.cpuCount,
          memoryMb: input.memoryMb,
          diskGb: input.diskGb,
          networkMode: input.networkMode,
          status: 'DRAFT',
          bridgedWarningAccepted: false,
          notes: input.notes,
        },
      });
      return toPlanSummary(row);
    } catch (error) {
      if (isPrismaUniqueConstraintError(error)) {
        throw new ConflictException(
          'A Virtual Lab VM plan with this vmName already exists in this workspace',
        );
      }
      throw error;
    }
  }

  async listPlans(
    workspaceId: string,
    query: ListVirtualLabPlansQuery,
  ): Promise<VirtualLabVmPlanSummary[]> {
    const rows = await this.getClient().virtualLabVmPlan.findMany({
      where: {
        workspaceId,
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });
    return rows.map(toPlanSummary);
  }

  async findPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanSummary | null> {
    const row = await this.getClient().virtualLabVmPlan.findFirst({
      where: { id: planId, workspaceId },
    });
    return row ? toPlanSummary(row) : null;
  }

  async getPlanDetail(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail | null> {
    const prisma = this.getClient();
    const plan = await prisma.virtualLabVmPlan.findFirst({
      where: { id: planId, workspaceId },
    });
    if (!plan) {
      return null;
    }

    const [snapshots, actions] = await Promise.all([
      prisma.virtualLabSnapshot.findMany({
        where: { workspaceId, planId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.virtualLabActionRequest.findMany({
        where: { workspaceId, planId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);

    return {
      plan: toPlanSummary(plan),
      snapshots: snapshots.map(toSnapshotSummary),
      actions: actions.map(toActionSummary),
    };
  }

  async confirmBridged(
    input: ConfirmVirtualLabBridgedRecordInput,
  ): Promise<ConfirmVirtualLabBridgedResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.virtualLabVmPlan.findFirst({
        where: { id: input.planId, workspaceId: input.workspaceId },
      });
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.status === 'DELETED') {
        return { ok: false, reason: 'PLAN_DELETED' };
      }

      const updatedCount = await tx.virtualLabVmPlan.updateMany({
        where: {
          id: input.planId,
          workspaceId: input.workspaceId,
          status: { not: 'DELETED' },
        },
        data: {
          networkMode: 'BRIDGED',
          bridgedWarningAccepted: true,
          bridgedConfirmedByUserId: input.actorUserId,
          bridgedConfirmedAt: input.now,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'PLAN_DELETED' };
      }

      const updated = await tx.virtualLabVmPlan.findFirst({
        where: { id: input.planId, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      return { ok: true, plan: toPlanSummary(updated) };
    });
  }

  async listSnapshots(workspaceId: string, planId: string): Promise<VirtualLabSnapshotSummary[]> {
    const rows = await this.getClient().virtualLabSnapshot.findMany({
      where: { workspaceId, planId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toSnapshotSummary);
  }

  async countSnapshots(workspaceId: string, planId: string): Promise<number> {
    return this.getClient().virtualLabSnapshot.count({
      where: { workspaceId, planId },
    });
  }

  async createSnapshot(
    input: CreateVirtualLabSnapshotRecordInput,
  ): Promise<VirtualLabSnapshotSummary> {
    try {
      const row = await this.getClient().virtualLabSnapshot.create({
        data: {
          workspaceId: input.workspaceId,
          planId: input.planId,
          snapshotName: input.snapshotName,
          description: input.description,
          createdByUserId: input.createdByUserId,
          actionRequestId: input.actionRequestId,
        },
      });
      return toSnapshotSummary(row);
    } catch (error) {
      if (isPrismaUniqueConstraintError(error)) {
        throw new ConflictException(
          'A snapshot with this snapshotName already exists for this VM plan',
        );
      }
      throw error;
    }
  }

  async findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null> {
    const row = await this.getClient().localDevice.findFirst({
      where: { id: deviceId, workspaceId },
    });
    return row ? toLocalDeviceSummary(row) : null;
  }

  async createActionRequest(
    input: CreateVirtualLabActionRecordInput,
  ): Promise<VirtualLabActionRequestSummary> {
    const row = await this.getClient().virtualLabActionRequest.create({
      data: {
        workspaceId: input.workspaceId,
        planId: input.planId,
        deviceId: input.deviceId,
        requestedByUserId: input.requestedByUserId,
        actionType: input.actionType,
        status: 'PENDING_CONSENT',
        commandArgs: input.commandArgs,
        previewText: input.previewText,
        previewSha256: input.previewSha256,
        consentExpiresAt: input.consentExpiresAt,
      },
    });
    return toActionSummary(row);
  }

  async listActionRequests(
    workspaceId: string,
    query: ListVirtualLabActionsQuery,
  ): Promise<VirtualLabActionRequestSummary[]> {
    const rows = await this.getClient().virtualLabActionRequest.findMany({
      where: {
        workspaceId,
        ...(query.planId ? { planId: query.planId } : {}),
        ...(query.deviceId ? { deviceId: query.deviceId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });
    return rows.map(toActionSummary);
  }

  async findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<VirtualLabActionWithContext | null> {
    const prisma = this.getClient();
    const row = await prisma.virtualLabActionRequest.findFirst({
      where: { id: actionId, workspaceId },
      include: {
        plan: true,
        device: true,
      },
    });
    if (!row) {
      return null;
    }

    const snapshotCount = await prisma.virtualLabSnapshot.count({
      where: { workspaceId, planId: row.planId },
    });

    return {
      action: toActionSummary(row),
      plan: toPlanSummary(row.plan),
      snapshotCount,
      deviceStatus: row.device.status,
      deviceTokenExpiresAt: row.device.tokenExpiresAt,
      deviceRevokedAt: row.device.revokedAt,
      deviceCapabilities: normalizeCapabilities(row.device.capabilities),
    };
  }

  async decideActionRequest(
    input: DecideVirtualLabActionRecordInput,
  ): Promise<DecideVirtualLabActionResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.virtualLabActionRequest.findFirst({
        where: { id: input.actionId, workspaceId: input.workspaceId },
      });
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.status !== 'PENDING_CONSENT') {
        return { ok: false, reason: 'INVALID_STATUS' };
      }
      if (existing.consentExpiresAt && existing.consentExpiresAt <= input.now) {
        await tx.virtualLabActionRequest.updateMany({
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

      const nextStatus: PrismaVirtualLabActionStatus =
        input.decision === 'approve' ? 'APPROVED' : 'DENIED';
      const updatedCount = await tx.virtualLabActionRequest.updateMany({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
          status: 'PENDING_CONSENT',
          ...(existing.consentExpiresAt ? { consentExpiresAt: { gt: input.now } } : {}),
        },
        data: {
          status: nextStatus,
          decidedByUserId: input.actorUserId,
          decidedAt: input.now,
          decisionReason: input.decisionReason,
          consentTokenHash: input.decision === 'approve' ? input.consentTokenHash : null,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'CONFLICT' };
      }

      const updated = await tx.virtualLabActionRequest.findFirst({
        where: { id: input.actionId, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      return { ok: true, action: toActionSummary(updated) };
    });
  }

  async verifyAndConsumeConsent(
    input: VerifyVirtualLabConsentRecordInput,
  ): Promise<VerifyVirtualLabConsentResult> {
    const prisma = this.getClient();
    const consumedHash = toConsumedVirtualLabConsentTokenHash(input.consentTokenHash);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.virtualLabActionRequest.findFirst({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
        },
        include: {
          device: true,
          plan: true,
        },
      });

      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.deviceId !== input.deviceId) {
        return { ok: false, reason: 'DEVICE_MISMATCH' };
      }

      if (
        existing.device.status !== 'ACTIVE' ||
        existing.device.revokedAt !== null ||
        existing.device.tokenExpiresAt === null ||
        existing.device.tokenExpiresAt <= input.now
      ) {
        return { ok: false, reason: 'DEVICE_INACTIVE' };
      }

      const capabilities = normalizeCapabilities(existing.device.capabilities);
      if (!capabilities.includes('vm_manage')) {
        return { ok: false, reason: 'MISSING_CAPABILITY' };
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
      if (
        existing.status === 'EXPIRED' ||
        (existing.consentExpiresAt !== null && existing.consentExpiresAt <= input.now)
      ) {
        if (
          existing.status === 'APPROVED' &&
          existing.consentExpiresAt !== null &&
          existing.consentExpiresAt <= input.now
        ) {
          await tx.virtualLabActionRequest.updateMany({
            where: { id: existing.id, workspaceId: input.workspaceId, status: 'APPROVED' },
            data: { status: 'EXPIRED', consentTokenHash: null },
          });
        }
        return { ok: false, reason: 'EXPIRED' };
      }

      if (!timingSafeEqualHex(existing.previewSha256.toLowerCase(), input.previewSha256)) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }

      if (
        existing.consentTokenHash !== null &&
        timingSafeEqualHex(existing.consentTokenHash, consumedHash)
      ) {
        return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
      }
      if (
        existing.consentTokenHash === null ||
        !timingSafeEqualHex(existing.consentTokenHash, input.consentTokenHash)
      ) {
        return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
      }

      if (existing.plan.status === 'DELETED') {
        return { ok: false, reason: 'PLAN_DELETED' };
      }

      const snapshotCount = await tx.virtualLabSnapshot.count({
        where: { workspaceId: input.workspaceId, planId: existing.planId },
      });
      if (
        (existing.actionType === 'MODIFY_VM' || existing.actionType === 'DELETE_VM') &&
        snapshotCount < 1
      ) {
        return { ok: false, reason: 'SNAPSHOT_REQUIRED' };
      }

      const effectiveNetworkMode = extractRequestedNetworkModeFromArgs(
        existing.actionType,
        normalizeStringArray(existing.commandArgs),
        existing.plan.networkMode,
      );
      if (
        effectiveNetworkMode === 'BRIDGED' &&
        (!existing.plan.bridgedWarningAccepted || existing.plan.networkMode !== 'BRIDGED')
      ) {
        return { ok: false, reason: 'BRIDGED_CONFIRMATION_REQUIRED' };
      }

      const updatedCount = await tx.virtualLabActionRequest.updateMany({
        where: {
          id: existing.id,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
          status: 'APPROVED',
          consentTokenHash: input.consentTokenHash,
          previewSha256: existing.previewSha256,
          ...(existing.consentExpiresAt ? { consentExpiresAt: { gt: input.now } } : {}),
          executedAt: null,
        },
        data: {
          consentTokenHash: consumedHash,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
      }

      const updated = await tx.virtualLabActionRequest.findFirst({
        where: { id: existing.id, workspaceId: input.workspaceId },
      });
      if (!updated) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      return {
        ok: true,
        action: toActionSummary(updated),
        plan: toPlanSummary(existing.plan),
        snapshotCount,
      };
    });
  }

  async completeActionExecution(
    input: CompleteVirtualLabActionRecordInput,
  ): Promise<CompleteVirtualLabActionResult> {
    const prisma = this.getClient();
    const consumedHash = toConsumedVirtualLabConsentTokenHash(input.consentTokenHash);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.virtualLabActionRequest.findFirst({
        where: {
          id: input.actionId,
          workspaceId: input.workspaceId,
        },
        include: {
          plan: true,
        },
      });

      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.deviceId !== input.deviceId) {
        return { ok: false, reason: 'DEVICE_MISMATCH' };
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

      if (!timingSafeEqualHex(existing.previewSha256.toLowerCase(), input.previewSha256)) {
        return { ok: false, reason: 'PREVIEW_MISMATCH' };
      }

      const isPreVerified =
        existing.consentTokenHash !== null &&
        timingSafeEqualHex(existing.consentTokenHash, consumedHash);
      const isDirectToken =
        existing.consentTokenHash !== null &&
        timingSafeEqualHex(existing.consentTokenHash, input.consentTokenHash);
      if (!isPreVerified && !isDirectToken) {
        return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
      }

      if (
        isDirectToken &&
        existing.consentExpiresAt !== null &&
        existing.consentExpiresAt <= input.now
      ) {
        await tx.virtualLabActionRequest.updateMany({
          where: { id: existing.id, workspaceId: input.workspaceId, status: 'APPROVED' },
          data: { status: 'EXPIRED', consentTokenHash: null },
        });
        return { ok: false, reason: 'EXPIRED' };
      }

      let resolvedSnapshotId = input.snapshotId;
      if (input.executionStatus === 'EXECUTED' && existing.actionType === 'CREATE_SNAPSHOT') {
        const snapshotName = extractSnapshotNameFromArgs(
          normalizeStringArray(existing.commandArgs),
        );
        if (snapshotName && !resolvedSnapshotId) {
          const existingSnap = await tx.virtualLabSnapshot.findFirst({
            where: {
              workspaceId: input.workspaceId,
              planId: existing.planId,
              snapshotName,
            },
          });
          if (existingSnap) {
            resolvedSnapshotId = existingSnap.id;
          } else {
            const createdSnap = await tx.virtualLabSnapshot.create({
              data: {
                workspaceId: input.workspaceId,
                planId: existing.planId,
                snapshotName,
                description: 'Captured via consented Virtual Lab snapshot action',
                createdByUserId: existing.requestedByUserId,
                actionRequestId: existing.id,
              },
            });
            resolvedSnapshotId = createdSnap.id;
          }
        }
      }

      const updatedCount = await tx.virtualLabActionRequest.updateMany({
        where: {
          id: existing.id,
          workspaceId: input.workspaceId,
          deviceId: input.deviceId,
          status: 'APPROVED',
          previewSha256: existing.previewSha256,
          consentTokenHash: { in: [input.consentTokenHash, consumedHash] },
          executedAt: null,
        },
        data: {
          status: input.executionStatus,
          executedAt: input.now,
          exitCode: input.exitCode,
          stdout: input.stdout,
          stderr: input.stderr,
          errorMessage: input.errorMessage,
          snapshotId: resolvedSnapshotId,
          consentTokenHash: null,
        },
      });
      if (updatedCount.count !== 1) {
        return { ok: false, reason: 'ALREADY_EXECUTED' };
      }

      let updatedPlan = existing.plan;
      if (input.executionStatus === 'EXECUTED') {
        const nextPlanStatus = deriveNextPlanStatusAfterExecution(
          existing.actionType,
          existing.plan.status,
        );
        const modifyUpdates =
          existing.actionType === 'MODIFY_VM'
            ? extractModifyPlanUpdatesFromArgs(normalizeStringArray(existing.commandArgs))
            : {};

        await tx.virtualLabVmPlan.updateMany({
          where: { id: existing.planId, workspaceId: input.workspaceId },
          data: {
            status: nextPlanStatus,
            lastHypervisorCheckAt: input.now,
            ...modifyUpdates,
          },
        });
        const reloadedPlan = await tx.virtualLabVmPlan.findFirst({
          where: { id: existing.planId, workspaceId: input.workspaceId },
        });
        if (reloadedPlan) {
          updatedPlan = reloadedPlan;
        }
      }

      const updatedAction = await tx.virtualLabActionRequest.findFirst({
        where: { id: existing.id, workspaceId: input.workspaceId },
      });
      if (!updatedAction) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      return {
        ok: true,
        action: toActionSummary(updatedAction),
        plan: toPlanSummary(updatedPlan),
      };
    });
  }
}
