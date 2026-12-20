import { randomBytes } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { z } from 'zod';
import { redactSensitiveContent } from '@atlas/ai-sdk';
import {
  confirmVirtualLabBridgedSchema,
  createVirtualLabActionSchema,
  createVirtualLabPlanSchema,
  createVirtualLabSnapshotSchema,
  decideVirtualLabActionSchema,
  virtualLabDeviceCompleteActionSchema,
  virtualLabDeviceVerifyConsentSchema,
  type ListVirtualLabActionsQuery,
  type ListVirtualLabPlansQuery,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  DecideVirtualLabActionResponse,
  KaliOfficialGuidanceResponse,
  ListVirtualLabActionsResponse,
  ListVirtualLabPlansResponse,
  ListVirtualLabSnapshotsResponse,
  LocalDeviceSummary,
  VerifyVirtualLabConsentResponse,
  VirtualLabActionRequestSummary,
  VirtualLabNetworkMode,
  VirtualLabPreviewHashInput,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import { sha256Hex } from '../local-agent/local-device.guard';
import { getKaliOfficialGuidance } from './kali-guidance';
import {
  VIRTUAL_LAB_REPOSITORY_PORT,
  extractRequestedNetworkModeFromArgs,
  type VirtualLabRepositoryPort,
} from './virtual-lab.repository';

export type ParsedCreateVirtualLabPlanInput = z.output<typeof createVirtualLabPlanSchema>;
export type ParsedConfirmVirtualLabBridgedInput = z.output<typeof confirmVirtualLabBridgedSchema>;
export type ParsedCreateVirtualLabSnapshotInput = z.output<typeof createVirtualLabSnapshotSchema>;
export type ParsedCreateVirtualLabActionInput = z.output<typeof createVirtualLabActionSchema>;
export type ParsedDecideVirtualLabActionInput = z.output<typeof decideVirtualLabActionSchema>;
export type ParsedVerifyVirtualLabConsentInput = z.output<
  typeof virtualLabDeviceVerifyConsentSchema
>;
export type ParsedCompleteVirtualLabActionInput = z.output<
  typeof virtualLabDeviceCompleteActionSchema
>;

const VIRTUAL_LAB_TOKEN_PATTERN =
  /\b(?:atlas_pair|atlas_dev|atlas_con|atlas_vl_con|atlas_vlc)_[A-Za-z0-9_-]{6,}\b/g;

function generateOpaqueToken(prefix: string): string {
  return `${prefix}${randomBytes(24).toString('base64url')}`;
}

export function redactVirtualLabText(value: string): string {
  return redactSensitiveContent(value).replace(VIRTUAL_LAB_TOKEN_PATTERN, '[REDACTED]');
}

/**
 * Computes the canonical SHA-256 preview digest matching Python Local Agent (`virtual_lab.py`).
 * Preserves exact key order: `{ actionType, planId, vmName, networkMode, commandArgs }`.
 */
export function computeVirtualLabPreviewSha256(input: VirtualLabPreviewHashInput): string {
  const canonical = JSON.stringify({
    actionType: input.actionType,
    planId: input.planId,
    vmName: input.vmName,
    networkMode: input.networkMode,
    commandArgs: input.commandArgs,
  });
  return sha256Hex(canonical);
}

function toVBoxNicMode(mode: VirtualLabNetworkMode): 'nat' | 'hostonly' | 'intnet' | 'bridged' {
  switch (mode) {
    case 'NAT':
      return 'nat';
    case 'HOST_ONLY':
      return 'hostonly';
    case 'INTERNAL':
      return 'intnet';
    case 'BRIDGED':
      return 'bridged';
  }
}

/**
 * Generates deterministic VBoxManage command arguments strictly server-side from validated plan/specs.
 */
export function buildVBoxManageCommandArgs(
  plan: VirtualLabVmPlanSummary,
  input: ParsedCreateVirtualLabActionInput,
): { commandArgs: string[]; effectiveNetworkMode: VirtualLabNetworkMode } {
  switch (input.actionType) {
    case 'CREATE_VM':
      return {
        commandArgs: [
          'VBoxManage',
          'createvm',
          '--name',
          plan.vmName,
          '--ostype',
          plan.guestOs,
          '--register',
        ],
        effectiveNetworkMode: plan.networkMode,
      };
    case 'CREATE_SNAPSHOT':
      return {
        commandArgs: ['VBoxManage', 'snapshot', plan.vmName, 'take', input.snapshotName!],
        effectiveNetworkMode: plan.networkMode,
      };
    case 'MODIFY_VM': {
      const specs = input.modifySpecs!;
      const args = ['VBoxManage', 'modifyvm', plan.vmName];
      if (specs.cpuCount !== undefined) {
        args.push('--cpus', String(specs.cpuCount));
      }
      if (specs.memoryMb !== undefined) {
        args.push('--memory', String(specs.memoryMb));
      }
      if (specs.networkMode !== undefined) {
        args.push('--nic1', toVBoxNicMode(specs.networkMode));
      }
      return {
        commandArgs: args,
        effectiveNetworkMode: specs.networkMode ?? plan.networkMode,
      };
    }
    case 'START_VM':
      return {
        commandArgs: ['VBoxManage', 'startvm', plan.vmName, '--type', 'headless'],
        effectiveNetworkMode: plan.networkMode,
      };
    case 'STOP_VM':
      return {
        commandArgs: ['VBoxManage', 'controlvm', plan.vmName, 'acpipowerbutton'],
        effectiveNetworkMode: plan.networkMode,
      };
    case 'DELETE_VM':
      return {
        commandArgs: ['VBoxManage', 'unregistervm', plan.vmName, '--delete'],
        effectiveNetworkMode: plan.networkMode,
      };
  }
}

function assertDeviceActive(device: LocalDeviceSummary, now: Date = new Date()): void {
  if (device.status !== 'ACTIVE' || device.revokedAt !== null) {
    throw new ConflictException('Local device is revoked or inactive');
  }
  if (!device.tokenExpiresAt || new Date(device.tokenExpiresAt) <= now) {
    throw new ConflictException('Local device session token has expired; re-pair required');
  }
}

function assertDeviceHasVmManageCapability(device: LocalDeviceSummary): void {
  if (!device.capabilities.includes('vm_manage')) {
    throw new ForbiddenException(
      "Device does not hold required capability 'vm_manage' for Virtual Lab VM actions",
    );
  }
}

/**
 * Coordinates P2 Virtual Lab VM plans, official Kali guidance, explicit bridged confirmation,
 * snapshot-before-change enforcement, and single-use consent-gated VBoxManage execution.
 */
@Injectable()
export class VirtualLabService {
  constructor(
    @Inject(VIRTUAL_LAB_REPOSITORY_PORT)
    private readonly repository: VirtualLabRepositoryPort,
    @Inject(API_ENV_TOKEN)
    private readonly env: ApiEnvConfig,
    @Inject(AuditService)
    private readonly auditService: AuditService,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  getKaliGuidance(): KaliOfficialGuidanceResponse {
    return getKaliOfficialGuidance();
  }

  async listPlans(
    workspaceId: string,
    query: ListVirtualLabPlansQuery,
  ): Promise<ListVirtualLabPlansResponse> {
    const items = await this.repository.listPlans(workspaceId, query);
    return { items, total: items.length };
  }

  async createPlan(
    workspaceId: string,
    actorUserId: string,
    input: ParsedCreateVirtualLabPlanInput,
  ): Promise<VirtualLabVmPlanSummary> {
    const plan = await this.repository.createPlan({
      workspaceId,
      createdByUserId: actorUserId,
      name: redactVirtualLabText(input.name),
      vmName: input.vmName,
      guestOs: input.guestOs,
      cpuCount: input.cpuCount,
      memoryMb: input.memoryMb,
      diskGb: input.diskGb,
      networkMode: input.networkMode,
      notes: input.notes ? redactVirtualLabText(input.notes) : null,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'virtual_lab.plan.created',
      resourceType: 'virtual_lab_vm_plan',
      resourceId: plan.id,
      metadata: {
        vmName: plan.vmName,
        guestOs: plan.guestOs,
        cpuCount: plan.cpuCount,
        memoryMb: plan.memoryMb,
        diskGb: plan.diskGb,
        networkMode: plan.networkMode,
      },
    });

    return plan;
  }

  async getPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail> {
    const detail = await this.repository.getPlanDetail(workspaceId, planId);
    if (!detail) {
      throw new NotFoundException('Virtual Lab VM plan not found in this workspace');
    }
    return detail;
  }

  async confirmBridged(
    workspaceId: string,
    planId: string,
    actorUserId: string,
    _input: ParsedConfirmVirtualLabBridgedInput,
  ): Promise<VirtualLabVmPlanSummary> {
    const result = await this.repository.confirmBridged({
      workspaceId,
      planId,
      actorUserId,
      now: new Date(),
    });

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        throw new NotFoundException('Virtual Lab VM plan not found in this workspace');
      }
      throw new ConflictException('Cannot enable bridged networking on a deleted VM plan');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'virtual_lab.plan.bridged_confirmed',
      resourceType: 'virtual_lab_vm_plan',
      resourceId: result.plan.id,
      metadata: {
        vmName: result.plan.vmName,
        networkMode: result.plan.networkMode,
        bridgedWarningAccepted: result.plan.bridgedWarningAccepted,
        bridgedConfirmedAt: result.plan.bridgedConfirmedAt,
      },
    });

    return result.plan;
  }

  async listSnapshots(
    workspaceId: string,
    planId: string,
  ): Promise<ListVirtualLabSnapshotsResponse> {
    const plan = await this.repository.findPlan(workspaceId, planId);
    if (!plan) {
      throw new NotFoundException('Virtual Lab VM plan not found in this workspace');
    }
    const items = await this.repository.listSnapshots(workspaceId, planId);
    return { items, total: items.length };
  }

  async createSnapshot(
    workspaceId: string,
    planId: string,
    actorUserId: string,
    input: ParsedCreateVirtualLabSnapshotInput,
  ): Promise<VirtualLabSnapshotSummary> {
    const plan = await this.repository.findPlan(workspaceId, planId);
    if (!plan) {
      throw new NotFoundException('Virtual Lab VM plan not found in this workspace');
    }
    if (plan.status === 'DELETED') {
      throw new ConflictException('Cannot record a snapshot for a deleted VM plan');
    }

    const snapshot = await this.repository.createSnapshot({
      workspaceId,
      planId,
      snapshotName: input.snapshotName,
      description: input.description ? redactVirtualLabText(input.description) : null,
      createdByUserId: actorUserId,
      actionRequestId: input.actionRequestId ?? null,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'virtual_lab.snapshot.created',
      resourceType: 'virtual_lab_snapshot',
      resourceId: snapshot.id,
      metadata: {
        planId: snapshot.planId,
        snapshotName: snapshot.snapshotName,
        actionRequestId: snapshot.actionRequestId,
      },
    });

    return snapshot;
  }

  async listActions(
    workspaceId: string,
    query: ListVirtualLabActionsQuery,
  ): Promise<ListVirtualLabActionsResponse> {
    const items = await this.repository.listActionRequests(workspaceId, query);
    return { items, total: items.length };
  }

  async createAction(
    workspaceId: string,
    actorUserId: string,
    input: ParsedCreateVirtualLabActionInput,
  ): Promise<VirtualLabActionRequestSummary> {
    const plan = await this.repository.findPlan(workspaceId, input.planId);
    if (!plan) {
      throw new NotFoundException('Virtual Lab VM plan not found in this workspace');
    }
    if (plan.status === 'DELETED') {
      throw new ConflictException('Virtual Lab VM plan has already been deleted');
    }

    const device = await this.repository.findDevice(workspaceId, input.deviceId);
    if (!device) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    assertDeviceActive(device);
    assertDeviceHasVmManageCapability(device);

    const { commandArgs, effectiveNetworkMode } = buildVBoxManageCommandArgs(plan, input);

    if (
      effectiveNetworkMode === 'BRIDGED' &&
      (!plan.bridgedWarningAccepted || plan.networkMode !== 'BRIDGED')
    ) {
      throw new ConflictException(
        'Bridged networking requires explicit separate confirmation before requesting this VM action',
      );
    }

    if (input.actionType === 'MODIFY_VM' || input.actionType === 'DELETE_VM') {
      const snapshotCount = await this.repository.countSnapshots(workspaceId, plan.id);
      if (snapshotCount < 1) {
        throw new ConflictException('Snapshot required before modifying or deleting VM');
      }
    }

    const previewSha256 = computeVirtualLabPreviewSha256({
      actionType: input.actionType,
      planId: plan.id,
      vmName: plan.vmName,
      networkMode: effectiveNetworkMode,
      commandArgs,
    });
    const previewText = commandArgs.join(' ');
    const consentExpiresAt = new Date(Date.now() + this.env.localAgentConsentTtlSeconds * 1000);

    const action = await this.repository.createActionRequest({
      workspaceId,
      planId: plan.id,
      deviceId: device.id,
      requestedByUserId: actorUserId,
      actionType: input.actionType,
      commandArgs,
      previewText,
      previewSha256,
      consentExpiresAt,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'virtual_lab.action.requested',
      resourceType: 'virtual_lab_action',
      resourceId: action.id,
      metadata: {
        planId: action.planId,
        deviceId: action.deviceId,
        actionType: action.actionType,
        networkMode: effectiveNetworkMode,
        previewSha256: action.previewSha256,
        note: input.note ? redactVirtualLabText(input.note) : null,
      },
    });

    return action;
  }

  async decideAction(
    workspaceId: string,
    actionId: string,
    actorUserId: string,
    input: ParsedDecideVirtualLabActionInput,
  ): Promise<DecideVirtualLabActionResponse> {
    const context = await this.repository.findActionRequestWithContext(workspaceId, actionId);
    if (!context) {
      throw new NotFoundException('Virtual Lab action request not found in this workspace');
    }

    const now = new Date();
    let consentToken: string | null = null;
    let consentTokenHash: string | null = null;

    if (input.decision === 'approve') {
      if (
        context.deviceStatus !== 'ACTIVE' ||
        context.deviceRevokedAt !== null ||
        !context.deviceTokenExpiresAt ||
        context.deviceTokenExpiresAt <= now
      ) {
        throw new ConflictException('Local device is revoked or expired; cannot approve VM action');
      }
      if (!context.deviceCapabilities.includes('vm_manage')) {
        throw new ForbiddenException(
          "Local device lacks required 'vm_manage' capability; cannot approve VM action",
        );
      }
      if (context.plan.status === 'DELETED') {
        throw new ConflictException('Virtual Lab VM plan has been deleted');
      }
      if (
        (context.action.actionType === 'MODIFY_VM' || context.action.actionType === 'DELETE_VM') &&
        context.snapshotCount < 1
      ) {
        throw new ConflictException('Snapshot required before modifying or deleting VM');
      }

      const effectiveNetworkMode = extractRequestedNetworkModeFromArgs(
        context.action.actionType,
        context.action.commandArgs,
        context.plan.networkMode,
      );
      if (
        effectiveNetworkMode === 'BRIDGED' &&
        (!context.plan.bridgedWarningAccepted || context.plan.networkMode !== 'BRIDGED')
      ) {
        throw new ConflictException(
          'Bridged networking requires explicit separate confirmation before approving this VM action',
        );
      }

      consentToken = generateOpaqueToken('atlas_vlc_');
      consentTokenHash = sha256Hex(consentToken);
    }

    const decisionReason = input.reason ? redactVirtualLabText(input.reason) : null;
    const result = await this.repository.decideActionRequest({
      workspaceId,
      actionId,
      decision: input.decision,
      actorUserId,
      decisionReason,
      consentTokenHash,
      now,
    });

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        throw new NotFoundException('Virtual Lab action request not found in this workspace');
      }
      if (result.reason === 'EXPIRED') {
        throw new ConflictException('Virtual Lab action request has expired');
      }
      throw new ConflictException('Virtual Lab action request has already been decided');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action:
        input.decision === 'approve' ? 'virtual_lab.action.approved' : 'virtual_lab.action.denied',
      resourceType: 'virtual_lab_action',
      resourceId: result.action.id,
      metadata: {
        planId: result.action.planId,
        deviceId: result.action.deviceId,
        actionType: result.action.actionType,
        previewSha256: result.action.previewSha256,
        reason: decisionReason,
      },
    });

    return {
      action: result.action,
      consentToken: input.decision === 'approve' ? consentToken : null,
    };
  }

  async verifyConsent(
    device: LocalDeviceSummary,
    actionId: string,
    input: ParsedVerifyVirtualLabConsentInput,
  ): Promise<VerifyVirtualLabConsentResponse> {
    assertDeviceHasVmManageCapability(device);

    const now = new Date();
    const consentTokenHash = sha256Hex(input.consentToken);
    const previewSha256 = input.previewSha256.toLowerCase();

    const result = await this.repository.verifyAndConsumeConsent({
      workspaceId: device.workspaceId,
      deviceId: device.id,
      actionId,
      consentTokenHash,
      previewSha256,
      now,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'NOT_FOUND':
          throw new NotFoundException('Virtual Lab action request not found in this workspace');
        case 'DEVICE_MISMATCH':
          throw new ForbiddenException('Virtual Lab action request is bound to another device');
        case 'MISSING_CAPABILITY':
          throw new ForbiddenException("Device lacks required capability 'vm_manage'");
        case 'DENIED':
          throw new ForbiddenException('Virtual Lab action was denied and cannot be executed');
        case 'NOT_APPROVED':
          throw new ForbiddenException('Virtual Lab action has not been approved');
        case 'PREVIEW_MISMATCH':
          throw new ForbiddenException('Action previewSha256 mismatch; execution blocked');
        case 'INVALID_CONSENT_TOKEN':
          throw new ForbiddenException('Invalid consent token');
        case 'DEVICE_INACTIVE':
          throw new ConflictException('Local device is no longer active');
        case 'EXPIRED':
          throw new ConflictException('Virtual Lab action consent has expired');
        case 'ALREADY_EXECUTED':
          throw new ConflictException('Virtual Lab action has already been executed');
        case 'CONSENT_ALREADY_CONSUMED':
          throw new ConflictException('Single-use consent token has already been consumed');
        case 'PLAN_DELETED':
          throw new ConflictException('Virtual Lab VM plan has been deleted');
        case 'SNAPSHOT_REQUIRED':
          throw new ConflictException('Snapshot required before modifying or deleting VM');
        case 'BRIDGED_CONFIRMATION_REQUIRED':
          throw new ConflictException(
            'Bridged networking requires explicit separate confirmation before execution',
          );
      }
    }

    await this.auditService.record({
      workspaceId: device.workspaceId,
      actorUserId: device.pairedByUserId,
      action: 'virtual_lab.consent.verified',
      resourceType: 'virtual_lab_action',
      resourceId: result.action.id,
      metadata: {
        deviceId: device.id,
        planId: result.plan.id,
        vmName: result.plan.vmName,
        actionType: result.action.actionType,
        snapshotCount: result.snapshotCount,
        previewSha256: result.action.previewSha256,
      },
    });

    return {
      approved: true,
      action: result.action,
      plan: result.plan,
      snapshotCount: result.snapshotCount,
    };
  }

  async completeAction(
    device: LocalDeviceSummary,
    actionId: string,
    input: ParsedCompleteVirtualLabActionInput,
  ): Promise<VirtualLabActionRequestSummary> {
    assertDeviceHasVmManageCapability(device);

    const now = new Date();
    const consentTokenHash = sha256Hex(input.consentToken);
    const previewSha256 = input.previewSha256.toLowerCase();
    const executionStatus = input.executionStatus ?? 'EXECUTED';

    const sanitizedStdout =
      input.stdout !== undefined && input.stdout !== null
        ? redactVirtualLabText(input.stdout)
        : null;
    const sanitizedStderr =
      input.stderr !== undefined && input.stderr !== null
        ? redactVirtualLabText(input.stderr)
        : null;
    const sanitizedErrorMessage = input.errorMessage
      ? redactVirtualLabText(input.errorMessage)
      : null;

    const result = await this.repository.completeActionExecution({
      workspaceId: device.workspaceId,
      deviceId: device.id,
      actionId,
      consentTokenHash,
      previewSha256,
      executionStatus,
      exitCode: input.exitCode ?? null,
      stdout: sanitizedStdout,
      stderr: sanitizedStderr,
      errorMessage: sanitizedErrorMessage,
      snapshotId: input.snapshotId ?? null,
      now,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'NOT_FOUND':
          throw new NotFoundException('Virtual Lab action request not found in this workspace');
        case 'DEVICE_MISMATCH':
          throw new ForbiddenException('Virtual Lab action request is bound to another device');
        case 'DENIED':
          throw new ForbiddenException('Denied Virtual Lab action cannot be marked executed');
        case 'NOT_APPROVED':
          throw new ForbiddenException('Unapproved Virtual Lab action cannot be marked executed');
        case 'PREVIEW_MISMATCH':
          throw new ForbiddenException('Action previewSha256 mismatch');
        case 'INVALID_CONSENT_TOKEN':
          throw new ForbiddenException('Invalid consent token');
        case 'EXPIRED':
          throw new ConflictException('Virtual Lab action consent has expired');
        case 'ALREADY_EXECUTED':
          throw new ConflictException('Virtual Lab action outcome has already been recorded');
      }
    }

    await this.auditService.record({
      workspaceId: device.workspaceId,
      actorUserId: device.pairedByUserId,
      action:
        executionStatus === 'EXECUTED'
          ? 'virtual_lab.action.executed'
          : 'virtual_lab.action.failed',
      resourceType: 'virtual_lab_action',
      resourceId: result.action.id,
      metadata: {
        deviceId: device.id,
        planId: result.plan.id,
        vmName: result.plan.vmName,
        planStatus: result.plan.status,
        actionType: result.action.actionType,
        executionStatus,
        exitCode: result.action.exitCode,
        snapshotId: result.action.snapshotId,
        errorMessage: result.action.errorMessage,
      },
    });

    this.logger?.info(
      {
        workspaceId: device.workspaceId,
        planId: result.plan.id,
        actionId: result.action.id,
        actionType: result.action.actionType,
        executionStatus,
      },
      'Virtual Lab VM action outcome recorded',
    );

    return result.action;
  }
}
