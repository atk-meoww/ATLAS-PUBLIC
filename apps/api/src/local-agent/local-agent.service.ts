import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { z } from 'zod';
import { redactSensitiveContent, validateRelativeRepoPath } from '@atlas/ai-sdk';
import {
  createAllowlistEntrySchema,
  createPairingCodeSchema,
  decideLocalActionSchema,
  exchangePairingCodeSchema,
  reportLocalActionExecutionSchema,
  requestLocalActionSchema,
  syncLocalAuditSchema,
  validateLocalAllowlistDirectoryPath,
  verifyDeviceAccessSchema,
  verifyLocalConsentSchema,
  type ListLocalActionsQuery,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  CreatePairingCodeResponse,
  DecideLocalActionResponse,
  ExchangePairingCodeResponse,
  ListLocalActionsResponse,
  ListLocalAllowlistResponse,
  ListLocalDevicesResponse,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceSessionResponse,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  VerifyLocalConsentResponse,
  WorkspaceRole,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import {
  LOCAL_AGENT_REPOSITORY_PORT,
  type LocalAgentRepositoryContext,
  type LocalAgentRepositoryPort,
} from './local-agent.repository';
import { sha256Hex } from './local-device.guard';

export type ParsedCreatePairingInput = z.output<typeof createPairingCodeSchema>;
export type ParsedExchangePairingInput = z.output<typeof exchangePairingCodeSchema>;
export type ParsedCreateAllowlistInput = z.output<typeof createAllowlistEntrySchema>;
export type ParsedRequestLocalActionInput = z.output<typeof requestLocalActionSchema>;
export type ParsedDecideLocalActionInput = z.output<typeof decideLocalActionSchema>;
export type ParsedVerifyDeviceAccessInput = z.output<typeof verifyDeviceAccessSchema>;
export type ParsedVerifyLocalConsentInput = z.output<typeof verifyLocalConsentSchema>;
export type ParsedReportLocalActionExecutionInput = z.output<
  typeof reportLocalActionExecutionSchema
>;
export type ParsedSyncLocalAuditInput = z.output<typeof syncLocalAuditSchema>;

const ATLAS_LOCAL_AGENT_TOKEN_PATTERN = /\b(?:atlas_pair|atlas_dev|atlas_con)_[A-Za-z0-9_-]{6,}\b/g;

const ACTION_REQUIRED_CAPABILITY: Record<LocalActionType, LocalCapability> = {
  READ_FILE: 'read',
  LIST_DIRECTORY: 'read',
  GIT_STATUS: 'read',
  FILE_WRITE: 'file_write',
  RUN_TESTS: 'run_tests',
  INSTALL_PACKAGE: 'install_package',
  SHELL_COMMAND: 'shell_command',
};

function generateOpaqueToken(prefix: string): string {
  return `${prefix}${randomBytes(24).toString('base64url')}`;
}

export function redactLocalAgentText(value: string): string {
  return redactSensitiveContent(value).replace(ATLAS_LOCAL_AGENT_TOKEN_PATTERN, '[REDACTED]');
}

/**
 * Computes the canonical server-side SHA-256 preview digest bound to an action request,
 * exact allowlist entry ID, and canonical approved root directory.
 */
export function computeActionPreviewSha256(input: {
  actionType: LocalActionType;
  allowlistId: string;
  approvedRoot: string;
  commandArgs: readonly string[];
  targetPath: string;
  writeContent: string | null;
}): string {
  const canonical = JSON.stringify({
    actionType: input.actionType,
    allowlistId: input.allowlistId,
    approvedRoot: input.approvedRoot,
    commandArgs: input.commandArgs,
    targetPath: input.targetPath,
    writeContent: input.writeContent,
  });
  return sha256Hex(canonical);
}

function isWindowsDriveNormalizedPath(pathValue: string): boolean {
  return /^[A-Za-z]:\\/.test(pathValue);
}

function isPathWithinAllowlistEntry(candidateNormalized: string, entryNormalized: string): boolean {
  const isWinCandidate = isWindowsDriveNormalizedPath(candidateNormalized);
  const isWinEntry = isWindowsDriveNormalizedPath(entryNormalized);
  if (isWinCandidate !== isWinEntry) {
    return false;
  }

  if (isWinEntry) {
    const candLower = candidateNormalized.toLowerCase();
    const entryLower = entryNormalized.toLowerCase();
    return candLower === entryLower || candLower.startsWith(`${entryLower}\\`);
  }

  return (
    candidateNormalized === entryNormalized || candidateNormalized.startsWith(`${entryNormalized}/`)
  );
}

function normalizeActionTargetPath(rawTargetPath: string): string {
  if (rawTargetPath === '.') {
    return '.';
  }
  const checked = validateRelativeRepoPath(rawTargetPath);
  if (!checked.valid) {
    throw new BadRequestException(checked.reason);
  }
  return checked.normalizedPath;
}

function assertDeviceActive(device: LocalDeviceSummary, now: Date = new Date()): void {
  if (device.status !== 'ACTIVE' || device.revokedAt !== null) {
    throw new ConflictException('Local device is revoked or inactive');
  }
  if (!device.tokenExpiresAt || new Date(device.tokenExpiresAt) <= now) {
    throw new ConflictException('Local device session token has expired; re-pair required');
  }
}

function assertRepositoryEligible(
  repo: LocalAgentRepositoryContext | null,
): LocalAgentRepositoryContext {
  if (!repo) {
    throw new NotFoundException('Repository not found in this workspace');
  }
  if (!repo.selected) {
    throw new ForbiddenException(
      'Repository must be explicitly selected before Local Agent access is permitted',
    );
  }
  if (repo.installationStatus !== 'ACTIVE' || repo.integrationStatus !== 'ACTIVE') {
    throw new ConflictException('Repository GitHub integration or installation is not active');
  }
  return repo;
}

/**
 * Coordinates Local Agent pairing, scoped device tokens, repo-tied directory allowlists,
 * consent-gated local action requests, and redacted audit event ingestion.
 */
@Injectable()
export class LocalAgentService {
  constructor(
    @Inject(LOCAL_AGENT_REPOSITORY_PORT)
    private readonly repository: LocalAgentRepositoryPort,
    @Inject(API_ENV_TOKEN)
    private readonly env: ApiEnvConfig,
    @Inject(AuditService)
    private readonly auditService: AuditService,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  async createPairing(
    workspaceId: string,
    actorUserId: string,
    input: ParsedCreatePairingInput,
  ): Promise<CreatePairingCodeResponse> {
    const now = new Date();
    const pairingCode = generateOpaqueToken('atlas_pair_');
    const codeHash = sha256Hex(pairingCode);
    const expiresAt = new Date(now.getTime() + this.env.localAgentPairingTtlSeconds * 1000);
    const capabilities: LocalCapability[] =
      input.capabilities && input.capabilities.length > 0 ? input.capabilities : ['read'];

    const record = await this.repository.createPairing({
      workspaceId,
      createdByUserId: actorUserId,
      deviceName: input.deviceName,
      codeHash,
      capabilities,
      expiresAt,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'local_agent.pairing.created',
      resourceType: 'local_agent_pairing',
      resourceId: record.id,
      metadata: {
        deviceName: record.deviceName,
        capabilities: record.capabilities,
        expiresAt: record.expiresAt.toISOString(),
      },
    });

    return {
      pairingId: record.id,
      workspaceId: record.workspaceId,
      deviceName: record.deviceName,
      capabilities: record.capabilities,
      pairingCode,
      expiresAt: record.expiresAt.toISOString(),
      createdAt: record.createdAt.toISOString(),
    };
  }

  async exchangePairingCode(
    input: ParsedExchangePairingInput,
  ): Promise<ExchangePairingCodeResponse> {
    const now = new Date();
    const codeHash = sha256Hex(input.pairingCode.trim());
    const deviceToken = generateOpaqueToken('atlas_dev_');
    const tokenHash = sha256Hex(deviceToken);
    const tokenPrefix = deviceToken.slice(0, 14);
    const tokenExpiresAt = new Date(now.getTime() + this.env.localAgentTokenTtlHours * 3600 * 1000);

    const result = await this.repository.consumePairingAndCreateDevice({
      codeHash,
      deviceName: input.deviceName,
      platform: input.platform,
      agentVersion: input.agentVersion,
      loopbackPort: input.loopbackPort ?? this.env.localAgentDefaultPort,
      tokenHash,
      tokenPrefix,
      tokenExpiresAt,
      now,
    });

    if (!result.ok) {
      if (result.reason === 'ALREADY_CONSUMED') {
        throw new ConflictException('Pairing code has already been consumed');
      }
      if (result.reason === 'EXPIRED') {
        throw new UnauthorizedException('Pairing code has expired');
      }
      throw new UnauthorizedException('Invalid pairing code');
    }

    await this.auditService.record({
      workspaceId: result.device.workspaceId,
      actorUserId: result.device.pairedByUserId,
      action: 'local_agent.device.paired',
      resourceType: 'local_device',
      resourceId: result.device.id,
      metadata: {
        deviceName: result.device.deviceName,
        platform: result.device.platform,
        agentVersion: result.device.agentVersion,
        loopbackPort: result.device.loopbackPort,
        capabilities: result.device.capabilities,
      },
    });

    this.logger?.info(
      {
        workspaceId: result.device.workspaceId,
        deviceId: result.device.id,
        platform: result.device.platform,
      },
      'Local Agent device paired',
    );

    return {
      device: result.device,
      deviceToken,
      expiresAt: tokenExpiresAt.toISOString(),
    };
  }

  async listDevices(workspaceId: string): Promise<ListLocalDevicesResponse> {
    const items = await this.repository.listDevices(workspaceId);
    return { items, total: items.length };
  }

  async revokeDevice(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    callerRole?: WorkspaceRole,
  ): Promise<LocalDeviceSummary> {
    const existing = await this.repository.findDevice(workspaceId, deviceId);
    if (!existing) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    const isOwner = existing.pairedByUserId === actorUserId;
    const isAdminOverride = !isOwner && (callerRole === 'OWNER' || callerRole === 'ADMIN');
    if (!isOwner && !isAdminOverride) {
      throw new ForbiddenException(
        'Only the user who paired this device or a workspace owner/admin can revoke it',
      );
    }

    const revoked = await this.repository.revokeDevice(
      workspaceId,
      deviceId,
      actorUserId,
      new Date(),
    );
    if (!revoked) {
      throw new NotFoundException('Local device not found in this workspace');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'local_agent.device.revoked',
      resourceType: 'local_device',
      resourceId: revoked.id,
      metadata: {
        deviceName: revoked.deviceName,
        revokedAt: revoked.revokedAt,
        ...(isAdminOverride
          ? { adminOverride: true, pairedByUserId: existing.pairedByUserId }
          : {}),
      },
    });

    return revoked;
  }

  async listAllowlist(workspaceId: string, deviceId: string): Promise<ListLocalAllowlistResponse> {
    const device = await this.repository.findDevice(workspaceId, deviceId);
    if (!device) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    const items = await this.repository.listAllowlists(workspaceId, deviceId);
    return { items, total: items.length };
  }

  async addAllowlistEntry(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    input: ParsedCreateAllowlistInput,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const device = await this.repository.findDevice(workspaceId, deviceId);
    if (!device) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    if (device.pairedByUserId !== actorUserId) {
      throw new ForbiddenException(
        'Only the user who paired this device can manage its allowlisted directories',
      );
    }
    assertDeviceActive(device);

    const pathCheck = validateLocalAllowlistDirectoryPath(input.localPath);
    if (!pathCheck.valid) {
      throw new BadRequestException(pathCheck.reason);
    }

    const repo = assertRepositoryEligible(
      await this.repository.findRepositoryContext(workspaceId, input.repositoryId),
    );

    const entry = await this.repository.createAllowlist({
      workspaceId,
      deviceId,
      repositoryId: repo.id,
      localPath: pathCheck.normalizedPath,
      approvedByUserId: actorUserId,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'local_agent.allowlist.added',
      resourceType: 'local_directory_allowlist',
      resourceId: entry.id,
      metadata: {
        deviceId: entry.deviceId,
        repositoryId: entry.repositoryId,
        localPath: entry.localPath,
      },
    });

    return entry;
  }

  async removeAllowlistEntry(
    workspaceId: string,
    deviceId: string,
    entryId: string,
    actorUserId: string,
    callerRole?: WorkspaceRole,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const device = await this.repository.findDevice(workspaceId, deviceId);
    if (!device) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    const isOwner = device.pairedByUserId === actorUserId;
    const isAdminOverride = !isOwner && (callerRole === 'OWNER' || callerRole === 'ADMIN');
    if (!isOwner && !isAdminOverride) {
      throw new ForbiddenException(
        'Only the user who paired this device or a workspace owner/admin can remove allowlist entries',
      );
    }

    const revoked = await this.repository.revokeAllowlist(
      workspaceId,
      deviceId,
      entryId,
      new Date(),
    );
    if (!revoked) {
      throw new NotFoundException('Allowlist entry not found for this device');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'local_agent.allowlist.removed',
      resourceType: 'local_directory_allowlist',
      resourceId: revoked.id,
      metadata: {
        deviceId: revoked.deviceId,
        repositoryId: revoked.repositoryId,
        localPath: revoked.localPath,
        ...(isAdminOverride ? { adminOverride: true, pairedByUserId: device.pairedByUserId } : {}),
      },
    });

    return revoked;
  }

  async listActions(
    workspaceId: string,
    query: ListLocalActionsQuery,
  ): Promise<ListLocalActionsResponse> {
    const items = await this.repository.listActionRequests(workspaceId, query);
    return { items, total: items.length };
  }

  async requestAction(
    workspaceId: string,
    actorUserId: string,
    input: ParsedRequestLocalActionInput,
  ): Promise<LocalAgentActionRequestSummary> {
    const device = await this.repository.findDevice(workspaceId, input.deviceId);
    if (!device) {
      throw new NotFoundException('Local device not found in this workspace');
    }
    if (device.pairedByUserId !== actorUserId) {
      throw new ForbiddenException(
        'Only the user who paired this device can request actions on it',
      );
    }
    assertDeviceActive(device);

    const requiredCapability = ACTION_REQUIRED_CAPABILITY[input.actionType];
    if (!device.capabilities.includes(requiredCapability)) {
      throw new ForbiddenException(
        `Device does not hold required capability '${requiredCapability}' for ${input.actionType}`,
      );
    }

    const repo = assertRepositoryEligible(
      await this.repository.findRepositoryContext(workspaceId, input.repositoryId),
    );

    const allowlist = await this.repository.findActiveAllowlistForRepo(
      workspaceId,
      device.id,
      repo.id,
    );
    if (!allowlist) {
      throw new ForbiddenException(
        'Device has no active directory allowlist entry tied to this selected repository',
      );
    }

    const normalizedTargetPath = normalizeActionTargetPath(input.targetPath);
    const commandArgs = input.commandArgs ?? [];
    const writeContent = input.actionType === 'FILE_WRITE' ? (input.writeContent ?? '') : null;

    const previewSha256 = computeActionPreviewSha256({
      actionType: input.actionType,
      allowlistId: allowlist.id,
      approvedRoot: allowlist.localPath,
      commandArgs,
      targetPath: normalizedTargetPath,
      writeContent,
    });

    const previewTitle = redactLocalAgentText(input.previewTitle);
    const previewDetail = redactLocalAgentText(input.previewDetail);
    const expiresAt = new Date(Date.now() + this.env.localAgentConsentTtlSeconds * 1000);

    const action = await this.repository.createActionRequest({
      workspaceId,
      deviceId: device.id,
      repositoryId: repo.id,
      allowlistId: allowlist.id,
      approvedRoot: allowlist.localPath,
      requestedByUserId: actorUserId,
      actionType: input.actionType,
      targetPath: normalizedTargetPath,
      previewTitle,
      previewDetail,
      previewSha256,
      commandArgs,
      writeContent,
      expiresAt,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'local_agent.action.requested',
      resourceType: 'local_agent_action',
      resourceId: action.id,
      metadata: {
        deviceId: action.deviceId,
        repositoryId: action.repositoryId,
        allowlistId: action.allowlistId,
        approvedRoot: action.approvedRoot,
        actionType: action.actionType,
        targetPath: action.targetPath,
        previewSha256: action.previewSha256,
      },
    });

    return action;
  }

  async decideAction(
    workspaceId: string,
    actionId: string,
    actorUserId: string,
    input: ParsedDecideLocalActionInput,
  ): Promise<DecideLocalActionResponse> {
    const context = await this.repository.findActionRequestWithContext(workspaceId, actionId);
    if (!context) {
      throw new NotFoundException('Local agent action request not found in this workspace');
    }

    const devicePairedByUserId =
      context.devicePairedByUserId ??
      (await this.repository.findDevice(workspaceId, context.action.deviceId))?.pairedByUserId;
    if (!devicePairedByUserId || devicePairedByUserId !== actorUserId) {
      throw new ForbiddenException(
        'Only the user who paired this device can approve or deny actions on it',
      );
    }

    const now = new Date();
    let consentToken: string | null = null;
    let consentTokenHash: string | null = null;

    if (input.decision === 'approve') {
      if (
        context.deviceStatus !== 'ACTIVE' ||
        !context.deviceTokenExpiresAt ||
        context.deviceTokenExpiresAt <= now
      ) {
        throw new ConflictException('Local device is revoked or expired; cannot approve action');
      }
      assertRepositoryEligible(context.repository);
      if (!context.hasActiveAllowlist) {
        throw new ForbiddenException(
          'Directory allowlist for this device and repository has been revoked',
        );
      }

      consentToken = generateOpaqueToken('atlas_con_');
      consentTokenHash = sha256Hex(consentToken);
    }

    const result = await this.repository.decideActionRequest({
      workspaceId,
      actionId,
      decision: input.decision,
      actorUserId,
      consentTokenHash,
      now,
    });

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        throw new NotFoundException('Local agent action request not found in this workspace');
      }
      if (result.reason === 'EXPIRED') {
        throw new ConflictException('Local agent action request has expired');
      }
      throw new ConflictException('Local agent action request has already been decided');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action:
        input.decision === 'approve' ? 'local_agent.action.approved' : 'local_agent.action.denied',
      resourceType: 'local_agent_action',
      resourceId: result.action.id,
      metadata: {
        deviceId: result.action.deviceId,
        repositoryId: result.action.repositoryId,
        allowlistId: result.action.allowlistId,
        approvedRoot: result.action.approvedRoot,
        actionType: result.action.actionType,
        targetPath: result.action.targetPath,
        previewSha256: result.action.previewSha256,
        comment: input.comment ? redactLocalAgentText(input.comment) : null,
      },
    });

    return {
      action: result.action,
      consentToken: input.decision === 'approve' ? consentToken : null,
    };
  }

  async getDeviceSession(device: LocalDeviceSummary): Promise<LocalDeviceSessionResponse> {
    const allowlists = await this.repository.listActiveAllowlistsForDevice(
      device.workspaceId,
      device.id,
    );
    return {
      device,
      allowlists,
      capabilities: device.capabilities,
    };
  }

  async verifyDeviceAccess(
    device: LocalDeviceSummary,
    input: ParsedVerifyDeviceAccessInput,
  ): Promise<{
    allowed: true;
    allowlists: LocalDirectoryAllowlistSummary[];
    capabilities: LocalCapability[];
  }> {
    const allowlists = await this.repository.listActiveAllowlistsForDevice(
      device.workspaceId,
      device.id,
    );

    let normalizedCandidatePath: string | undefined;
    if (input.localPath !== undefined) {
      const pathCheck = validateLocalAllowlistDirectoryPath(input.localPath);
      if (!pathCheck.valid) {
        throw new BadRequestException(pathCheck.reason);
      }
      normalizedCandidatePath = pathCheck.normalizedPath;
    }

    const matching = allowlists.filter((entry) => {
      if (input.repositoryId !== undefined && entry.repositoryId !== input.repositoryId) {
        return false;
      }
      if (
        normalizedCandidatePath !== undefined &&
        !isPathWithinAllowlistEntry(normalizedCandidatePath, entry.localPath)
      ) {
        return false;
      }
      return true;
    });

    if (
      (input.repositoryId !== undefined || normalizedCandidatePath !== undefined) &&
      matching.length === 0
    ) {
      throw new ForbiddenException(
        'Requested repository or local directory is not in an active allowlist',
      );
    }

    return {
      allowed: true,
      allowlists: matching,
      capabilities: device.capabilities,
    };
  }

  async verifyConsent(
    device: LocalDeviceSummary,
    actionId: string,
    input: ParsedVerifyLocalConsentInput,
  ): Promise<VerifyLocalConsentResponse> {
    const now = new Date();
    const consentTokenHash = sha256Hex(input.consentToken);
    const previewSha256 = input.previewSha256.toLowerCase();

    const result = await this.repository.verifyAndConsumeConsent({
      workspaceId: device.workspaceId,
      deviceId: device.id,
      actionId,
      consentTokenHash,
      previewSha256,
      allowlistId: input.allowlistId,
      approvedRoot: input.approvedRoot,
      now,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'NOT_FOUND':
          throw new NotFoundException('Local agent action request not found for this device');
        case 'DENIED':
          throw new ForbiddenException('Action request was denied and cannot be executed');
        case 'NOT_APPROVED':
          throw new ForbiddenException('Action request has not been approved');
        case 'PREVIEW_MISMATCH':
          throw new ForbiddenException('Action previewSha256 mismatch; execution blocked');
        case 'INVALID_CONSENT_TOKEN':
          throw new ForbiddenException('Invalid consent token');
        case 'REPO_UNSELECTED':
          throw new ForbiddenException('Repository is no longer selected');
        case 'ALLOWLIST_MISSING':
          throw new ForbiddenException('Active directory allowlist for repository was revoked');
        case 'EXPIRED':
          throw new ConflictException('Action consent has expired');
        case 'ALREADY_EXECUTED':
          throw new ConflictException('Action request has already been executed');
        case 'CONSENT_ALREADY_CONSUMED':
          throw new ConflictException('Single-use consent token has already been consumed');
        case 'DEVICE_INACTIVE':
          throw new ConflictException('Local device is no longer active');
        case 'REPO_INACTIVE':
          throw new ConflictException('Repository GitHub integration or installation is inactive');
      }
    }

    const requiredCapability = ACTION_REQUIRED_CAPABILITY[result.action.actionType];
    if (!device.capabilities.includes(requiredCapability)) {
      throw new ForbiddenException(
        `Device lacks required capability '${requiredCapability}' for ${result.action.actionType}`,
      );
    }

    await this.auditService.record({
      workspaceId: device.workspaceId,
      actorUserId: device.pairedByUserId,
      action: 'local_agent.consent.verified',
      resourceType: 'local_agent_action',
      resourceId: result.action.id,
      metadata: {
        deviceId: device.id,
        repositoryId: result.action.repositoryId,
        allowlistId: result.action.allowlistId,
        approvedRoot: result.action.approvedRoot,
        actionType: result.action.actionType,
        targetPath: result.action.targetPath,
        previewSha256: result.action.previewSha256,
      },
    });

    return {
      approved: true,
      action: result.action,
    };
  }

  async completeAction(
    device: LocalDeviceSummary,
    actionId: string,
    input: ParsedReportLocalActionExecutionInput,
  ): Promise<LocalAgentActionRequestSummary> {
    const now = new Date();
    const consentTokenHash = sha256Hex(input.consentToken);
    const previewSha256 = input.previewSha256.toLowerCase();
    const executionSummary = input.summary ? redactLocalAgentText(input.summary) : null;
    const executionStatus = input.executionStatus ?? 'EXECUTED';

    const result = await this.repository.completeActionExecution({
      workspaceId: device.workspaceId,
      deviceId: device.id,
      actionId,
      consentTokenHash,
      previewSha256,
      executionStatus,
      exitCode: input.exitCode ?? null,
      executionSummary,
      now,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'NOT_FOUND':
          throw new NotFoundException('Local agent action request not found for this device');
        case 'DENIED':
          throw new ForbiddenException('Denied action request cannot be marked executed');
        case 'NOT_APPROVED':
          throw new ForbiddenException('Unapproved action request cannot be marked executed');
        case 'PREVIEW_MISMATCH':
          throw new ForbiddenException('Action previewSha256 mismatch');
        case 'INVALID_CONSENT_TOKEN':
          throw new ForbiddenException('Invalid consent token');
        case 'EXPIRED':
          throw new ConflictException('Action consent has expired');
        case 'ALREADY_EXECUTED':
          throw new ConflictException('Action execution outcome has already been recorded');
      }
    }

    await this.auditService.record({
      workspaceId: device.workspaceId,
      actorUserId: device.pairedByUserId,
      action:
        executionStatus === 'EXECUTED'
          ? 'local_agent.action.executed'
          : 'local_agent.action.failed',
      resourceType: 'local_agent_action',
      resourceId: result.action.id,
      metadata: {
        deviceId: device.id,
        repositoryId: result.action.repositoryId,
        actionType: result.action.actionType,
        targetPath: result.action.targetPath,
        executionStatus,
        exitCode: result.action.executionExitCode,
        executionSummary: result.action.executionSummary,
      },
    });

    return result.action;
  }

  async syncAuditEvents(
    device: LocalDeviceSummary,
    input: ParsedSyncLocalAuditInput,
  ): Promise<{ accepted: number }> {
    for (const event of input.events) {
      const sanitizedEventType = redactLocalAgentText(event.eventType);
      const sanitizedDetail = event.detail ? redactLocalAgentText(event.detail) : null;
      const sanitizedTargetPath = event.targetPath ? redactLocalAgentText(event.targetPath) : null;

      await this.auditService.record({
        workspaceId: device.workspaceId,
        actorUserId: device.pairedByUserId,
        action: `local_agent.agent_event.${sanitizedEventType}`,
        resourceType: 'local_device',
        resourceId: device.id,
        metadata: {
          deviceId: device.id,
          eventType: sanitizedEventType,
          actionType: event.actionType ?? null,
          targetPath: sanitizedTargetPath,
          allowed: event.allowed,
          detail: sanitizedDetail,
          agentTimestamp: event.timestamp,
        },
      });
    }

    return { accepted: input.events.length };
  }
}
