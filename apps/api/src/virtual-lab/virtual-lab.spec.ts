import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  Inject,
  Module,
  ServiceUnavailableException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  ListLocalActionsQuery,
  ListVirtualLabActionsQuery,
  ListVirtualLabPlansQuery,
} from '@atlas/contracts';
import type { GithubInstallationStatus, IntegrationStatus } from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  CreatePairingCodeResponse,
  DecideVirtualLabActionResponse,
  ExchangePairingCodeResponse,
  KaliOfficialGuidanceResponse,
  ListVirtualLabActionsResponse,
  ListVirtualLabPlansResponse,
  ListVirtualLabSnapshotsResponse,
  LocalActionStatus,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceStatus,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  VerifyVirtualLabConsentResponse,
  VirtualLabActionRequestSummary,
  VirtualLabActionStatus,
  VirtualLabActionType,
  VirtualLabHostResourcesResponse,
  VirtualLabNetworkMode,
  VirtualLabSha256VerifyResponse,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  VirtualLabVmStatus,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AUDIT_LOG_REPOSITORY,
  AuditService,
  type AuditLogRepository,
  type CreateAuditLogInput,
} from '../audit/audit.service';
import { AuthController } from '../auth/auth.controller';
import {
  AUTH_REPOSITORY,
  type AuthRepository,
  type AuthSessionRecord,
  type AuthUserRecord,
  type CreateSessionInput,
  type CreateUserInput,
  type SessionWithUserRecord,
} from '../auth/auth.repository';
import { AuthService } from '../auth/auth.service';
import { PasswordService } from '../auth/password.service';
import { SessionGuard } from '../auth/session.guard';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv, type ApiEnvConfig } from '../config/env.schema';
import { LocalAgentDeviceController } from '../local-agent/local-agent-device.controller';
import { LocalAgentPairingController } from '../local-agent/local-agent-pairing.controller';
import { LocalAgentController } from '../local-agent/local-agent.controller';
import {
  LOCAL_AGENT_REPOSITORY_PORT,
  type CompleteActionExecutionRecordInput,
  type CompleteActionExecutionResult,
  type ConsumePairingAndCreateDeviceInput,
  type ConsumePairingResult,
  type CreateActionRequestRecordInput,
  type CreateAllowlistRecordInput,
  type CreatePairingRecordInput,
  type DecideActionRecordInput,
  type DecideActionResult,
  type LocalActionWithContext,
  type LocalAgentRepositoryContext,
  type LocalAgentRepositoryPort,
  type LocalDeviceAuthRecord,
  type LocalPairingRecord,
  type VerifyConsentRecordInput,
  type VerifyConsentResult,
} from '../local-agent/local-agent.repository';
import { LocalAgentService } from '../local-agent/local-agent.service';
import { LocalDeviceGuard } from '../local-agent/local-device.guard';
import { RbacGuard } from '../workspaces/rbac.guard';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import {
  WORKSPACES_REPOSITORY,
  type AddWorkspaceMemberRecordInput,
  type CreateProjectRecordInput,
  type CreateWorkspaceRecordInput,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from '../workspaces/workspaces.repository';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { VirtualLabDeviceController } from './virtual-lab-device.controller';
import { VirtualLabController } from './virtual-lab.controller';
import {
  PrismaVirtualLabRepository,
  VIRTUAL_LAB_REPOSITORY_PORT,
  deriveNextPlanStatusAfterExecution,
  extractModifyPlanUpdatesFromArgs,
  extractRequestedNetworkModeFromArgs,
  extractSnapshotNameFromArgs,
  toConsumedVirtualLabConsentTokenHash,
  type CompleteVirtualLabActionRecordInput,
  type CompleteVirtualLabActionResult,
  type ConfirmVirtualLabBridgedRecordInput,
  type ConfirmVirtualLabBridgedResult,
  type CreateVirtualLabActionRecordInput,
  type CreateVirtualLabPlanRecordInput,
  type CreateVirtualLabSnapshotRecordInput,
  type DecideVirtualLabActionRecordInput,
  type DecideVirtualLabActionResult,
  type VerifyVirtualLabConsentRecordInput,
  type VerifyVirtualLabConsentResult,
  type VirtualLabActionWithContext,
  type VirtualLabRepositoryPort,
} from './virtual-lab.repository';
import { VirtualLabService, computeVirtualLabPreviewSha256 } from './virtual-lab.service';


interface StoredTestRepo {
  id: string;
  workspaceId: string;
  fullName: string;
  selected: boolean;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

interface StoredTestPairing {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  deviceName: string;
  codeHash: string;
  capabilities: LocalCapability[];
  expiresAt: Date;
  consumedAt: Date | null;
  deviceId: string | null;
  createdAt: Date;
}

interface StoredTestDevice {
  id: string;
  workspaceId: string;
  pairedByUserId: string;
  deviceName: string;
  platform: string;
  agentVersion: string;
  loopbackPort: number;
  status: LocalDeviceStatus;
  tokenHash: string | null;
  tokenPrefix: string | null;
  tokenExpiresAt: Date | null;
  capabilities: LocalCapability[];
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTestAllowlist {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  localPath: string;
  approvedByUserId: string;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTestLocalAction {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  requestedByUserId: string;
  actionType: LocalActionType;
  targetPath: string;
  previewTitle: string;
  previewDetail: string;
  previewSha256: string;
  commandArgs: string[];
  writeContent: string | null;
  status: LocalActionStatus;
  consentedByUserId: string | null;
  consentedAt: Date | null;
  consentTokenHash: string | null;
  expiresAt: Date;
  executedAt: Date | null;
  executionExitCode: number | null;
  executionSummary: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTestVirtualLabPlan {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  name: string;
  vmName: string;
  guestOs: string;
  cpuCount: number;
  memoryMb: number;
  diskGb: number;
  networkMode: VirtualLabNetworkMode;
  status: VirtualLabVmStatus;
  bridgedWarningAccepted: boolean;
  bridgedConfirmedByUserId: string | null;
  bridgedConfirmedAt: Date | null;
  lastHypervisorCheckAt: Date | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTestVirtualLabSnapshot {
  id: string;
  workspaceId: string;
  planId: string;
  snapshotName: string;
  description: string | null;
  createdByUserId: string;
  actionRequestId: string | null;
  createdAt: Date;
}

interface StoredTestVirtualLabAction {
  id: string;
  workspaceId: string;
  planId: string;
  deviceId: string;
  requestedByUserId: string;
  actionType: VirtualLabActionType;
  status: VirtualLabActionStatus;
  commandArgs: string[];
  previewText: string;
  previewSha256: string;
  consentTokenHash: string | null;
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
}

class InMemoryVirtualLabTestStore
  implements AuthRepository, WorkspacesRepository, AuditLogRepository
{
  private seq = 0;
  readonly users = new Map<string, AuthUserRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly workspaces = new Map<string, WorkspaceSummary>();
  readonly memberships = new Map<string, WorkspaceMembershipRecord>();
  readonly auditLogs: AuditLogEntry[] = [];
  readonly repositories = new Map<string, StoredTestRepo>();
  readonly pairings = new Map<string, StoredTestPairing>();
  readonly devices = new Map<string, StoredTestDevice>();
  readonly allowlists = new Map<string, StoredTestAllowlist>();
  readonly localActions = new Map<string, StoredTestLocalAction>();
  readonly plans = new Map<string, StoredTestVirtualLabPlan>();
  readonly snapshots = new Map<string, StoredTestVirtualLabSnapshot>();
  readonly vlActions = new Map<string, StoredTestVirtualLabAction>();

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  reset(): void {
    this.seq = 0;
    this.users.clear();
    this.sessions.clear();
    this.workspaces.clear();
    this.memberships.clear();
    this.auditLogs.length = 0;
    this.repositories.clear();
    this.pairings.clear();
    this.devices.clear();
    this.allowlists.clear();
    this.localActions.clear();
    this.plans.clear();
    this.snapshots.clear();
    this.vlActions.clear();
  }

  seedRepo(repo: StoredTestRepo): void {
    this.repositories.set(repo.id, repo);
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const normalized = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === normalized) return user;
    }
    return null;
  }
  async findUserById(id: string): Promise<AuthUserRecord | null> {
    return this.users.get(id) ?? null;
  }
  async createUser(input: CreateUserInput): Promise<AuthUserRecord> {
    const user: AuthUserRecord = {
      id: this.nextId('usr'),
      email: input.email,
      displayName: input.displayName,
      passwordHash: input.passwordHash,
      createdAt: new Date(),
    };
    this.users.set(user.id, user);
    return user;
  }
  async createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    const session: AuthSessionRecord = {
      id: this.nextId('ses'),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return session;
  }
  async findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) {
        const user = this.users.get(session.userId);
        if (!user) return null;
        return { session, user };
      }
    }
    return null;
  }
  async revokeSessionByTokenHash(tokenHash: string, revokedAt: Date): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash && session.revokedAt === null) {
        session.revokedAt = revokedAt;
      }
    }
  }

  async createWorkspace(input: CreateWorkspaceRecordInput): Promise<WorkspaceSummary> {
    const now = new Date().toISOString();
    const ws: WorkspaceSummary = {
      id: this.nextId('ws'),
      name: input.name,
      slug: input.slug,
      role: 'OWNER',
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(ws.id, ws);
    this.memberships.set(`${ws.id}:${input.ownerUserId}`, {
      id: this.nextId('mem'),
      workspaceId: ws.id,
      userId: input.ownerUserId,
      role: 'OWNER',
      createdAt: new Date(),
    });
    return ws;
  }
  async listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    const list: WorkspaceSummary[] = [];
    for (const mem of this.memberships.values()) {
      if (mem.userId === userId) {
        const ws = this.workspaces.get(mem.workspaceId);
        if (ws) list.push({ ...ws, role: mem.role });
      }
    }
    return list;
  }
  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMembershipRecord | null> {
    return this.memberships.get(`${workspaceId}:${userId}`) ?? null;
  }
  async getWorkspaceForMember(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceSummary | null> {
    const mem = await this.findMembership(workspaceId, userId);
    const ws = this.workspaces.get(workspaceId);
    if (!mem || !ws) return null;
    return { ...ws, role: mem.role };
  }
  async updateWorkspace() {
    return null;
  }
  async listMembers() {
    return [];
  }
  async findMemberById() {
    return null;
  }
  async findMemberByUserId() {
    return null;
  }
  async addMember(input: AddWorkspaceMemberRecordInput) {
    const mem: WorkspaceMembershipRecord = {
      id: this.nextId('mem'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      createdAt: new Date(),
    };
    this.memberships.set(`${input.workspaceId}:${input.userId}`, mem);
    const user = this.users.get(input.userId)!;
    return {
      id: mem.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      email: user.email,
      displayName: user.displayName,
      role: input.role,
      createdAt: mem.createdAt.toISOString(),
    };
  }
  async countOwners(workspaceId: string) {
    let count = 0;
    for (const mem of this.memberships.values()) {
      if (mem.workspaceId === workspaceId && mem.role === 'OWNER') count += 1;
    }
    return count;
  }
  async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole) {
    const mem = this.memberships.get(`${workspaceId}:${userId}`);
    if (!mem) return null;
    mem.role = role;
    const user = this.users.get(userId)!;
    return {
      id: mem.id,
      workspaceId,
      userId,
      email: user.email,
      displayName: user.displayName,
      role,
      createdAt: mem.createdAt.toISOString(),
    };
  }
  async removeMember() {
    return false;
  }
  async listProjects() {
    return [];
  }
  async createProject(input: CreateProjectRecordInput) {
    const now = new Date().toISOString();
    return {
      id: this.nextId('prj'),
      workspaceId: input.workspaceId,
      name: input.name,
      slug: input.slug,
      description: input.description,
      createdAt: now,
      updatedAt: now,
    };
  }
  async findProjectById() {
    return null;
  }
  async deleteProject() {
    return false;
  }

  async create(input: CreateAuditLogInput): Promise<AuditLogEntry> {
    const entry: AuditLogEntry = {
      id: this.nextId('aud'),
      workspaceId: input.workspaceId ?? null,
      actorUserId: input.actorUserId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      metadata: input.metadata ?? null,
      createdAt: new Date().toISOString(),
    };
    this.auditLogs.push(entry);
    return entry;
  }
  async listByWorkspace(workspaceId: string, limit: number): Promise<AuditLogEntry[]> {
    return this.auditLogs
      .filter((entry) => entry.workspaceId === workspaceId)
      .slice(-limit)
      .reverse();
  }

  toDeviceSummary(row: StoredTestDevice): LocalDeviceSummary {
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
      capabilities: [...row.capabilities],
      lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
      revokedByUserId: row.revokedByUserId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  toAllowlistSummary(row: StoredTestAllowlist): LocalDirectoryAllowlistSummary {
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

  toPlanSummary(row: StoredTestVirtualLabPlan): VirtualLabVmPlanSummary {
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

  toSnapshotSummary(row: StoredTestVirtualLabSnapshot): VirtualLabSnapshotSummary {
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

  toVlActionSummary(row: StoredTestVirtualLabAction): VirtualLabActionRequestSummary {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      planId: row.planId,
      deviceId: row.deviceId,
      requestedByUserId: row.requestedByUserId,
      actionType: row.actionType,
      status: row.status,
      commandArgs: [...row.commandArgs],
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
}

class InMemoryLocalAgentRepoDelegate implements LocalAgentRepositoryPort {
  constructor(private readonly store: InMemoryVirtualLabTestStore) {}

  async createPairing(input: CreatePairingRecordInput): Promise<LocalPairingRecord> {
    const row: StoredTestPairing = {
      id: this.store.nextId('pair'),
      workspaceId: input.workspaceId,
      createdByUserId: input.createdByUserId,
      deviceName: input.deviceName,
      codeHash: input.codeHash,
      capabilities: [...input.capabilities],
      expiresAt: input.expiresAt,
      consumedAt: null,
      deviceId: null,
      createdAt: new Date(),
    };
    this.store.pairings.set(row.id, row);
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      createdByUserId: row.createdByUserId,
      deviceName: row.deviceName,
      capabilities: [...row.capabilities],
      expiresAt: row.expiresAt,
      consumedAt: row.consumedAt,
      deviceId: row.deviceId,
      createdAt: row.createdAt,
    };
  }

  async consumePairingAndCreateDevice(
    input: ConsumePairingAndCreateDeviceInput,
  ): Promise<ConsumePairingResult> {
    let matched: StoredTestPairing | undefined;
    for (const pairing of this.store.pairings.values()) {
      if (pairing.codeHash === input.codeHash) {
        matched = pairing;
        break;
      }
    }
    if (!matched) return { ok: false, reason: 'INVALID_CODE' };
    if (matched.consumedAt !== null) return { ok: false, reason: 'ALREADY_CONSUMED' };
    if (matched.expiresAt <= input.now) return { ok: false, reason: 'EXPIRED' };

    matched.consumedAt = input.now;
    const now = new Date();
    const device: StoredTestDevice = {
      id: this.store.nextId('dev'),
      workspaceId: matched.workspaceId,
      pairedByUserId: matched.createdByUserId,
      deviceName: input.deviceName ?? matched.deviceName,
      platform: input.platform,
      agentVersion: input.agentVersion,
      loopbackPort: input.loopbackPort,
      status: 'ACTIVE',
      tokenHash: input.tokenHash,
      tokenPrefix: input.tokenPrefix,
      tokenExpiresAt: input.tokenExpiresAt,
      capabilities: [...matched.capabilities],
      lastSeenAt: input.now,
      revokedAt: null,
      revokedByUserId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.devices.set(device.id, device);
    matched.deviceId = device.id;
    return { ok: true, device: this.store.toDeviceSummary(device) };
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<LocalDeviceAuthRecord | null> {
    for (const device of this.store.devices.values()) {
      if (device.tokenHash === tokenHash) {
        return {
          device: this.store.toDeviceSummary(device),
          status: device.status,
          tokenExpiresAt: device.tokenExpiresAt,
          revokedAt: device.revokedAt,
        };
      }
    }
    return null;
  }

  async touchDeviceLastSeen(workspaceId: string, deviceId: string, now: Date): Promise<void> {
    const dev = this.store.devices.get(deviceId);
    if (dev && dev.workspaceId === workspaceId && dev.status === 'ACTIVE') {
      dev.lastSeenAt = now;
      dev.updatedAt = now;
    }
  }

  async listDevices(workspaceId: string): Promise<LocalDeviceSummary[]> {
    return Array.from(this.store.devices.values())
      .filter((d) => d.workspaceId === workspaceId)
      .map((d) => this.store.toDeviceSummary(d));
  }

  async findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null> {
    const dev = this.store.devices.get(deviceId);
    if (!dev || dev.workspaceId !== workspaceId) return null;
    return this.store.toDeviceSummary(dev);
  }

  async revokeDevice(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    now: Date,
  ): Promise<LocalDeviceSummary | null> {
    const dev = this.store.devices.get(deviceId);
    if (!dev || dev.workspaceId !== workspaceId) return null;
    dev.status = 'REVOKED';
    dev.revokedAt = now;
    dev.revokedByUserId = actorUserId;
    dev.tokenHash = null;
    dev.tokenPrefix = null;
    dev.updatedAt = now;
    return this.store.toDeviceSummary(dev);
  }

  async findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<LocalAgentRepositoryContext | null> {
    const repo = this.store.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    return { ...repo };
  }

  async listAllowlists(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    return Array.from(this.store.allowlists.values())
      .filter((a) => a.workspaceId === workspaceId && a.deviceId === deviceId && !a.revokedAt)
      .map((a) => this.store.toAllowlistSummary(a));
  }

  async listActiveAllowlistsForDevice(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    return Array.from(this.store.allowlists.values())
      .filter((a) => {
        if (a.workspaceId !== workspaceId || a.deviceId !== deviceId || a.revokedAt !== null) {
          return false;
        }
        const repo = this.store.repositories.get(a.repositoryId);
        return (
          Boolean(repo) &&
          repo!.workspaceId === workspaceId &&
          repo!.selected &&
          repo!.installationStatus === 'ACTIVE' &&
          repo!.integrationStatus === 'ACTIVE'
        );
      })
      .map((a) => this.store.toAllowlistSummary(a));
  }

  async findActiveAllowlistForRepo(
    workspaceId: string,
    deviceId: string,
    repositoryId: string,
  ): Promise<LocalDirectoryAllowlistSummary | null> {
    const active = await this.listActiveAllowlistsForDevice(workspaceId, deviceId);
    return active.find((entry) => entry.repositoryId === repositoryId) ?? null;
  }

  async createAllowlist(
    input: CreateAllowlistRecordInput,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const now = new Date();
    const row: StoredTestAllowlist = {
      id: this.store.nextId('alw'),
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      repositoryId: input.repositoryId,
      localPath: input.localPath,
      approvedByUserId: input.approvedByUserId,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.allowlists.set(row.id, row);
    return this.store.toAllowlistSummary(row);
  }

  async revokeAllowlist(
    workspaceId: string,
    deviceId: string,
    entryId: string,
    now: Date,
  ): Promise<LocalDirectoryAllowlistSummary | null> {
    const entry = this.store.allowlists.get(entryId);
    if (!entry || entry.workspaceId !== workspaceId || entry.deviceId !== deviceId) return null;
    entry.revokedAt = now;
    return this.store.toAllowlistSummary(entry);
  }

  async createActionRequest(
    _input: CreateActionRequestRecordInput,
  ): Promise<LocalAgentActionRequestSummary> {
    throw new Error('Unused in Virtual Lab spec');
  }
  async listActionRequests(
    _workspaceId: string,
    _query: ListLocalActionsQuery,
  ): Promise<LocalAgentActionRequestSummary[]> {
    return [];
  }
  async findActionRequestWithContext(
    _workspaceId: string,
    _actionId: string,
  ): Promise<LocalActionWithContext | null> {
    return null;
  }
  async decideActionRequest(_input: DecideActionRecordInput): Promise<DecideActionResult> {
    return { ok: false, reason: 'NOT_FOUND' };
  }
  async verifyAndConsumeConsent(_input: VerifyConsentRecordInput): Promise<VerifyConsentResult> {
    return { ok: false, reason: 'NOT_FOUND' };
  }
  async completeActionExecution(
    _input: CompleteActionExecutionRecordInput,
  ): Promise<CompleteActionExecutionResult> {
    return { ok: false, reason: 'NOT_FOUND' };
  }
}

class InMemoryVirtualLabRepoDelegate implements VirtualLabRepositoryPort {
  constructor(private readonly store: InMemoryVirtualLabTestStore) {}

  async createPlan(input: CreateVirtualLabPlanRecordInput): Promise<VirtualLabVmPlanSummary> {
    for (const existing of this.store.plans.values()) {
      if (existing.workspaceId === input.workspaceId && existing.vmName === input.vmName) {
        throw new Error('Duplicate vmName in workspace');
      }
    }
    const now = new Date();
    const row: StoredTestVirtualLabPlan = {
      id: this.store.nextId('plan'),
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
      bridgedConfirmedByUserId: null,
      bridgedConfirmedAt: null,
      lastHypervisorCheckAt: null,
      notes: input.notes,
      createdAt: now,
      updatedAt: now,
    };
    this.store.plans.set(row.id, row);
    return this.store.toPlanSummary(row);
  }

  async listPlans(
    workspaceId: string,
    query: ListVirtualLabPlansQuery,
  ): Promise<VirtualLabVmPlanSummary[]> {
    return Array.from(this.store.plans.values())
      .filter((p) => p.workspaceId === workspaceId && (!query.status || p.status === query.status))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, query.limit)
      .map((p) => this.store.toPlanSummary(p));
  }

  async findPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanSummary | null> {
    const row = this.store.plans.get(planId);
    if (!row || row.workspaceId !== workspaceId) return null;
    return this.store.toPlanSummary(row);
  }

  async getPlanDetail(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail | null> {
    const row = this.store.plans.get(planId);
    if (!row || row.workspaceId !== workspaceId) return null;
    const snapshots = await this.listSnapshots(workspaceId, planId);
    const actions = await this.listActionRequests(workspaceId, { planId, limit: 100 });
    return {
      plan: this.store.toPlanSummary(row),
      snapshots,
      actions,
    };
  }

  async confirmBridged(
    input: ConfirmVirtualLabBridgedRecordInput,
  ): Promise<ConfirmVirtualLabBridgedResult> {
    const row = this.store.plans.get(input.planId);
    if (!row || row.workspaceId !== input.workspaceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (row.status === 'DELETED') {
      return { ok: false, reason: 'PLAN_DELETED' };
    }
    row.networkMode = 'BRIDGED';
    row.bridgedWarningAccepted = true;
    row.bridgedConfirmedByUserId = input.actorUserId;
    row.bridgedConfirmedAt = input.now;
    row.updatedAt = input.now;
    return { ok: true, plan: this.store.toPlanSummary(row) };
  }

  async listSnapshots(workspaceId: string, planId: string): Promise<VirtualLabSnapshotSummary[]> {
    return Array.from(this.store.snapshots.values())
      .filter((s) => s.workspaceId === workspaceId && s.planId === planId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((s) => this.store.toSnapshotSummary(s));
  }

  async countSnapshots(workspaceId: string, planId: string): Promise<number> {
    let count = 0;
    for (const s of this.store.snapshots.values()) {
      if (s.workspaceId === workspaceId && s.planId === planId) count += 1;
    }
    return count;
  }

  async createSnapshot(
    input: CreateVirtualLabSnapshotRecordInput,
  ): Promise<VirtualLabSnapshotSummary> {
    const row: StoredTestVirtualLabSnapshot = {
      id: this.store.nextId('snap'),
      workspaceId: input.workspaceId,
      planId: input.planId,
      snapshotName: input.snapshotName,
      description: input.description,
      createdByUserId: input.createdByUserId,
      actionRequestId: input.actionRequestId,
      createdAt: new Date(),
    };
    this.store.snapshots.set(row.id, row);
    return this.store.toSnapshotSummary(row);
  }

  async findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null> {
    const dev = this.store.devices.get(deviceId);
    if (!dev || dev.workspaceId !== workspaceId) return null;
    return this.store.toDeviceSummary(dev);
  }

  async createActionRequest(
    input: CreateVirtualLabActionRecordInput,
  ): Promise<VirtualLabActionRequestSummary> {
    const now = new Date();
    const row: StoredTestVirtualLabAction = {
      id: this.store.nextId('vact'),
      workspaceId: input.workspaceId,
      planId: input.planId,
      deviceId: input.deviceId,
      requestedByUserId: input.requestedByUserId,
      actionType: input.actionType,
      status: 'PENDING_CONSENT',
      commandArgs: [...input.commandArgs],
      previewText: input.previewText,
      previewSha256: input.previewSha256,
      consentTokenHash: null,
      consentExpiresAt: input.consentExpiresAt,
      decidedByUserId: null,
      decidedAt: null,
      decisionReason: null,
      executedAt: null,
      exitCode: null,
      stdout: null,
      stderr: null,
      errorMessage: null,
      snapshotId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.vlActions.set(row.id, row);
    return this.store.toVlActionSummary(row);
  }

  async listActionRequests(
    workspaceId: string,
    query: ListVirtualLabActionsQuery,
  ): Promise<VirtualLabActionRequestSummary[]> {
    return Array.from(this.store.vlActions.values())
      .filter((a) => {
        if (a.workspaceId !== workspaceId) return false;
        if (query.planId && a.planId !== query.planId) return false;
        if (query.deviceId && a.deviceId !== query.deviceId) return false;
        if (query.status && a.status !== query.status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, query.limit)
      .map((a) => this.store.toVlActionSummary(a));
  }

  async findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<VirtualLabActionWithContext | null> {
    const action = this.store.vlActions.get(actionId);
    if (!action || action.workspaceId !== workspaceId) return null;
    const plan = this.store.plans.get(action.planId);
    const device = this.store.devices.get(action.deviceId);
    if (!plan || !device) return null;
    const snapshotCount = await this.countSnapshots(workspaceId, plan.id);
    return {
      action: this.store.toVlActionSummary(action),
      plan: this.store.toPlanSummary(plan),
      snapshotCount,
      deviceStatus: device.status,
      deviceTokenExpiresAt: device.tokenExpiresAt,
      deviceRevokedAt: device.revokedAt,
      deviceCapabilities: [...device.capabilities],
    };
  }

  async decideActionRequest(
    input: DecideVirtualLabActionRecordInput,
  ): Promise<DecideVirtualLabActionResult> {
    const existing = this.store.vlActions.get(input.actionId);
    if (!existing || existing.workspaceId !== input.workspaceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (existing.status !== 'PENDING_CONSENT') {
      return { ok: false, reason: 'INVALID_STATUS' };
    }
    if (existing.consentExpiresAt && existing.consentExpiresAt <= input.now) {
      existing.status = 'EXPIRED';
      existing.consentTokenHash = null;
      existing.updatedAt = input.now;
      return { ok: false, reason: 'EXPIRED' };
    }

    existing.status = input.decision === 'approve' ? 'APPROVED' : 'DENIED';
    existing.decidedByUserId = input.actorUserId;
    existing.decidedAt = input.now;
    existing.decisionReason = input.decisionReason;
    existing.consentTokenHash = input.decision === 'approve' ? input.consentTokenHash : null;
    existing.updatedAt = input.now;
    return { ok: true, action: this.store.toVlActionSummary(existing) };
  }

  async verifyAndConsumeConsent(
    input: VerifyVirtualLabConsentRecordInput,
  ): Promise<VerifyVirtualLabConsentResult> {
    const existing = this.store.vlActions.get(input.actionId);
    if (!existing || existing.workspaceId !== input.workspaceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (existing.deviceId !== input.deviceId) {
      return { ok: false, reason: 'DEVICE_MISMATCH' };
    }
    const device = this.store.devices.get(existing.deviceId);
    const plan = this.store.plans.get(existing.planId);
    if (!device || !plan) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (
      device.status !== 'ACTIVE' ||
      device.revokedAt !== null ||
      device.tokenExpiresAt === null ||
      device.tokenExpiresAt <= input.now
    ) {
      return { ok: false, reason: 'DEVICE_INACTIVE' };
    }
    if (!device.capabilities.includes('vm_manage')) {
      return { ok: false, reason: 'MISSING_CAPABILITY' };
    }
    if (existing.status === 'DENIED') return { ok: false, reason: 'DENIED' };
    if (existing.status === 'PENDING_CONSENT') return { ok: false, reason: 'NOT_APPROVED' };
    if (existing.status === 'EXECUTED' || existing.status === 'FAILED' || existing.executedAt) {
      return { ok: false, reason: 'ALREADY_EXECUTED' };
    }
    if (
      existing.status === 'EXPIRED' ||
      (existing.consentExpiresAt !== null && existing.consentExpiresAt <= input.now)
    ) {
      if (existing.status === 'APPROVED') {
        existing.status = 'EXPIRED';
        existing.consentTokenHash = null;
      }
      return { ok: false, reason: 'EXPIRED' };
    }
    if (existing.previewSha256.toLowerCase() !== input.previewSha256.toLowerCase()) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    const consumedHash = toConsumedVirtualLabConsentTokenHash(input.consentTokenHash);
    if (existing.consentTokenHash === consumedHash) {
      return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
    }
    if (existing.consentTokenHash !== input.consentTokenHash) {
      return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
    }
    if (plan.status === 'DELETED') {
      return { ok: false, reason: 'PLAN_DELETED' };
    }
    const snapshotCount = await this.countSnapshots(input.workspaceId, plan.id);
    if (
      (existing.actionType === 'MODIFY_VM' || existing.actionType === 'DELETE_VM') &&
      snapshotCount < 1
    ) {
      return { ok: false, reason: 'SNAPSHOT_REQUIRED' };
    }
    const effectiveNetworkMode = extractRequestedNetworkModeFromArgs(
      existing.actionType,
      existing.commandArgs,
      plan.networkMode,
    );
    if (
      effectiveNetworkMode === 'BRIDGED' &&
      (!plan.bridgedWarningAccepted || plan.networkMode !== 'BRIDGED')
    ) {
      return { ok: false, reason: 'BRIDGED_CONFIRMATION_REQUIRED' };
    }

    existing.consentTokenHash = consumedHash;
    existing.updatedAt = input.now;
    return {
      ok: true,
      action: this.store.toVlActionSummary(existing),
      plan: this.store.toPlanSummary(plan),
      snapshotCount,
    };
  }

  async completeActionExecution(
    input: CompleteVirtualLabActionRecordInput,
  ): Promise<CompleteVirtualLabActionResult> {
    const existing = this.store.vlActions.get(input.actionId);
    if (!existing || existing.workspaceId !== input.workspaceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (existing.deviceId !== input.deviceId) {
      return { ok: false, reason: 'DEVICE_MISMATCH' };
    }
    if (existing.status === 'DENIED') return { ok: false, reason: 'DENIED' };
    if (existing.status === 'PENDING_CONSENT') return { ok: false, reason: 'NOT_APPROVED' };
    if (existing.status === 'EXECUTED' || existing.status === 'FAILED' || existing.executedAt) {
      return { ok: false, reason: 'ALREADY_EXECUTED' };
    }
    if (existing.status === 'EXPIRED') return { ok: false, reason: 'EXPIRED' };
    if (existing.previewSha256.toLowerCase() !== input.previewSha256.toLowerCase()) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    const consumedHash = toConsumedVirtualLabConsentTokenHash(input.consentTokenHash);
    if (
      existing.consentTokenHash !== consumedHash &&
      existing.consentTokenHash !== input.consentTokenHash
    ) {
      return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
    }
    if (
      existing.consentTokenHash === input.consentTokenHash &&
      existing.consentExpiresAt !== null &&
      existing.consentExpiresAt <= input.now
    ) {
      existing.status = 'EXPIRED';
      existing.consentTokenHash = null;
      return { ok: false, reason: 'EXPIRED' };
    }

    const plan = this.store.plans.get(existing.planId)!;
    let resolvedSnapshotId = input.snapshotId;
    if (input.executionStatus === 'EXECUTED' && existing.actionType === 'CREATE_SNAPSHOT') {
      const snapshotName = extractSnapshotNameFromArgs(existing.commandArgs);
      if (snapshotName && !resolvedSnapshotId) {
        const snap = await this.createSnapshot({
          workspaceId: input.workspaceId,
          planId: existing.planId,
          snapshotName,
          description: 'Captured via consented Virtual Lab snapshot action',
          createdByUserId: existing.requestedByUserId,
          actionRequestId: existing.id,
        });
        resolvedSnapshotId = snap.id;
      }
    }

    existing.status = input.executionStatus;
    existing.executedAt = input.now;
    existing.exitCode = input.exitCode;
    existing.stdout = input.stdout;
    existing.stderr = input.stderr;
    existing.errorMessage = input.errorMessage;
    existing.snapshotId = resolvedSnapshotId;
    existing.consentTokenHash = null;
    existing.updatedAt = input.now;

    if (input.executionStatus === 'EXECUTED') {
      plan.status = deriveNextPlanStatusAfterExecution(existing.actionType, plan.status);
      plan.lastHypervisorCheckAt = input.now;
      if (existing.actionType === 'MODIFY_VM') {
        const updates = extractModifyPlanUpdatesFromArgs(existing.commandArgs);
        if (updates.cpuCount !== undefined) plan.cpuCount = updates.cpuCount;
        if (updates.memoryMb !== undefined) plan.memoryMb = updates.memoryMb;
        if (updates.networkMode !== undefined) plan.networkMode = updates.networkMode;
      }
      plan.updatedAt = input.now;
    }

    return {
      ok: true,
      action: this.store.toVlActionSummary(existing),
      plan: this.store.toPlanSummary(plan),
    };
  }
}

const sharedStore = new InMemoryVirtualLabTestStore();
const sharedLocalRepo = new InMemoryLocalAgentRepoDelegate(sharedStore);
const sharedVirtualLabRepo = new InMemoryVirtualLabRepoDelegate(sharedStore);

@Module({
  controllers: [
    AuthController,
    WorkspacesController,
    LocalAgentController,
    LocalAgentPairingController,
    LocalAgentDeviceController,
    VirtualLabController,
    VirtualLabDeviceController,
  ],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig =>
        loadApiEnv({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          SESSION_SECRET: 'test-session-secret-virtual-lab-12345',
          TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          LOCAL_AGENT_PAIRING_TTL_SECONDS: '300',
          LOCAL_AGENT_TOKEN_TTL_HOURS: '24',
          LOCAL_AGENT_CONSENT_TTL_SECONDS: '300',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger =>
        createLogger({ service: 'api-virtual-lab-test', level: 'silent' }),
    },
    { provide: AUDIT_LOG_REPOSITORY, useValue: sharedStore },
    {
      provide: AuditService,
      inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
      useFactory: (repo: AuditLogRepository, logger: AtlasLogger) => new AuditService(repo, logger),
    },
    PasswordService,
    { provide: AUTH_REPOSITORY, useValue: sharedStore },
    AuthService,
    SessionGuard,
    { provide: WORKSPACES_REPOSITORY, useValue: sharedStore },
    RbacGuard,
    WorkspacesService,
    { provide: LOCAL_AGENT_REPOSITORY_PORT, useValue: sharedLocalRepo },
    LocalDeviceGuard,
    LocalAgentService,
    { provide: VIRTUAL_LAB_REPOSITORY_PORT, useValue: sharedVirtualLabRepo },
    VirtualLabService,
  ],
})
class VirtualLabTestAppModule implements OnModuleDestroy {
  constructor(@Inject(API_LOGGER_TOKEN) private readonly logger: AtlasLogger) {}
  onModuleDestroy(): void {
    void this.logger;
  }
}

function extractCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0] ?? '';
}

async function registerAndLogin(
  baseUrl: string,
  email: string,
  displayName: string,
): Promise<{ user: AuthSessionInfo['user']; cookie: string }> {
  const res = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      displayName,
      password: 'CorrectHorseBatteryStaple!2026',
    }),
  });
  expect(res.status).toBe(201);
  const cookie = extractCookie(res.headers.get('set-cookie'));
  const session = (await res.json()) as AuthSessionInfo;
  return { user: session.user, cookie };
}

async function createWorkspace(
  baseUrl: string,
  cookie: string,
  name: string,
  slug: string,
): Promise<WorkspaceSummary> {
  const res = await fetch(`${baseUrl}/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name, slug }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as WorkspaceSummary;
}

async function pairDevice(
  baseUrl: string,
  workspaceId: string,
  cookie: string,
  deviceName: string,
  capabilities: LocalCapability[],
): Promise<ExchangePairingCodeResponse> {
  const pairRes = await fetch(`${baseUrl}/workspaces/${workspaceId}/local-agent/pairings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ deviceName, capabilities }),
  });
  expect(pairRes.status).toBe(201);
  const pair = (await pairRes.json()) as CreatePairingCodeResponse;

  const exchangeRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      pairingCode: pair.pairingCode,
      platform: process.platform,
      agentVersion: '0.1.0',
    }),
  });
  expect(exchangeRes.status).toBe(200);
  return (await exchangeRes.json()) as ExchangePairingCodeResponse;
}

async function spawnPythonAgent(
  apiBaseUrl: string,
  auditLogPath: string,
  extraPathDir?: string,
): Promise<{ proc: ChildProcessWithoutNullStreams; port: number; agentBaseUrl: string }> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const agentRoot = path.join(repoRoot, 'agents', 'local-agent');
  const venvPython = path.join(
    agentRoot,
    '.venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python',
  );
  const pythonExe = fs.existsSync(venvPython)
    ? venvPython
    : process.platform === 'win32'
      ? 'python'
      : 'python3';

  const currentPath = process.env.PATH ?? process.env.Path ?? '';
  const pathEnv = extraPathDir ? `${extraPathDir}${path.delimiter}${currentPath}` : currentPath;

  const started = await new Promise<{ proc: ChildProcessWithoutNullStreams; port: number }>(
    (resolve, reject) => {
      const proc = spawn(pythonExe, ['-m', 'atlas_local_agent'], {
        cwd: agentRoot,
        env: {
          ...process.env,
          PATH: pathEnv,
          Path: pathEnv,
          PYTHONPATH: agentRoot,
          ATLAS_LOCAL_AGENT_HOST: '127.0.0.1',
          ATLAS_LOCAL_AGENT_PORT: '0',
          ATLAS_API_URL: apiBaseUrl,
          ATLAS_LOCAL_AGENT_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
          ATLAS_LOCAL_AGENT_AUDIT_LOG: auditLogPath,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderrBuf = '';
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error(`Timed out waiting for Python Local Agent startup: ${stderrBuf}`));
      }, 10000);

      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderrBuf);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve({ proc, port: Number(match[1]) });
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Python Local Agent exited early with code ${code}: ${stderrBuf}`));
      });
    },
  );

  return {
    proc: started.proc,
    port: started.port,
    agentBaseUrl: `http://127.0.0.1:${started.port}`,
  };
}

describe('P2 Virtual Lab API, Kali Official Guidance & Live Node->Python Integration', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const logger = createLogger({ service: 'api-virtual-lab-test', level: 'silent' });
    app = await NestFactory.create(VirtualLabTestAppModule, { logger: false });
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.init();
    const server = app.listen(0, '127.0.0.1');
    const address = (await server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    sharedStore.reset();
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires Database configuration for PrismaVirtualLabRepository when prisma client is omitted', async () => {
    const repo = new PrismaVirtualLabRepository(undefined);
    await expect(repo.listPlans('ws_1', { limit: 10 })).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('serves official Kali Linux guidance with zero hardcoded ISO checksums or unofficial mirrors', async () => {
    const alice = await registerAndLogin(baseUrl, 'kali-alice@example.com', 'Kali Alice');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'Kali Lab', 'kali-lab');

    const res = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/kali-guidance`, {
      headers: { cookie: alice.cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as KaliOfficialGuidanceResponse;

    const urls = body.officialLinks.map((link) => link.url);
    expect(urls).toEqual([
      'https://www.kali.org/get-kali/',
      'https://www.kali.org/docs/introduction/download-images-securely/',
      'https://archive.kali.org/archive-key.asc',
    ]);
    expect(body.checksumVerificationSteps.some((s) => s.includes('SHA256SUMS'))).toBe(true);
    expect(body.gpgSignatureVerificationSteps.some((s) => s.includes('gpg --verify'))).toBe(true);
    expect(body.gpgSignatureVerificationSteps.some((s) => s.includes('SHA256SUMS.gpg'))).toBe(true);
    expect(body.securityNotice.toLowerCase()).toContain('never hardcodes');
    expect(/\b[0-9a-f]{64}\b/i.test(JSON.stringify(body))).toBe(false);
  });

  it('defaults plans to NAT, rejects BRIDGED or flag-injection on create, and audits separate bridged confirmation', async () => {
    const alice = await registerAndLogin(baseUrl, 'net-alice@example.com', 'Net Alice');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'Net WS', 'net-ws');
    const dev = await pairDevice(baseUrl, ws.id, alice.cookie, 'VM Host', ['read', 'vm_manage']);

    const defaultPlanRes = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        name: 'Kali Default NAT',
        vmName: 'kali-nat-01',
      }),
    });
    expect(defaultPlanRes.status).toBe(201);
    const defaultPlan = (await defaultPlanRes.json()) as VirtualLabVmPlanSummary;
    expect(defaultPlan.networkMode).toBe('NAT');
    expect(defaultPlan.status).toBe('DRAFT');
    expect(defaultPlan.bridgedWarningAccepted).toBe(false);
    expect(defaultPlan.bridgedConfirmedAt).toBeNull();

    const bridgedCreateRes = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        name: 'Unsafe Bridged',
        vmName: 'kali-bridged-01',
        networkMode: 'BRIDGED',
      }),
    });
    expect(bridgedCreateRes.status).toBe(400);

    for (const badName of ['--delete', '-v', '.hidden', 'vm;rm', 'vm/path']) {
      const badPlan = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ name: 'Bad VM', vmName: badName }),
      });
      expect(badPlan.status).toBe(400);

      const badSnap = await fetch(
        `${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${defaultPlan.id}/snapshots`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ snapshotName: badName }),
        },
      );
      expect(badSnap.status).toBe(400);
    }

    const snapRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${defaultPlan.id}/snapshots`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ snapshotName: 'baseline-01' }),
      },
    );
    expect(snapRes.status).toBe(201);

    const unconfirmedModifyRes = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        planId: defaultPlan.id,
        deviceId: dev.device.id,
        actionType: 'MODIFY_VM',
        modifySpecs: { networkMode: 'BRIDGED' },
      }),
    });
    expect(unconfirmedModifyRes.status).toBe(409);

    expect(
      (
        await fetch(
          `${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${defaultPlan.id}/network/confirm-bridged`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: alice.cookie },
            body: JSON.stringify({ confirmBridged: true, acknowledgeWarning: false }),
          },
        )
      ).status,
    ).toBe(400);

    const confirmRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${defaultPlan.id}/network/confirm-bridged`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ confirmBridged: true, acknowledgeWarning: true }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as VirtualLabVmPlanSummary;
    expect(confirmed.networkMode).toBe('BRIDGED');
    expect(confirmed.bridgedWarningAccepted).toBe(true);
    expect(confirmed.bridgedConfirmedByUserId).toBe(alice.user.id);
    expect(confirmed.bridgedConfirmedAt).not.toBeNull();
    expect(
      sharedStore.auditLogs.some(
        (a) =>
          a.workspaceId === ws.id &&
          a.action === 'virtual_lab.plan.bridged_confirmed' &&
          a.resourceId === defaultPlan.id,
      ),
    ).toBe(true);
  });

  it('enforces snapshot-before-change ordering on MODIFY_VM and DELETE_VM both at creation and verify-consent', async () => {
    const alice = await registerAndLogin(baseUrl, 'snap-alice@example.com', 'Snap Alice');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'Snap WS', 'snap-ws');
    const dev = await pairDevice(baseUrl, ws.id, alice.cookie, 'VM Host', ['read', 'vm_manage']);

    const planRes = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ name: 'Kali Snap Lab', vmName: 'kali-snap-01' }),
    });
    expect(planRes.status).toBe(201);
    const plan = (await planRes.json()) as VirtualLabVmPlanSummary;

    const modNoSnap = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        planId: plan.id,
        deviceId: dev.device.id,
        actionType: 'MODIFY_VM',
        modifySpecs: { cpuCount: 4 },
      }),
    });
    expect(modNoSnap.status).toBe(409);

    const delNoSnap = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        planId: plan.id,
        deviceId: dev.device.id,
        actionType: 'DELETE_VM',
      }),
    });
    expect(delNoSnap.status).toBe(409);

    const snapRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${plan.id}/snapshots`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ snapshotName: 'pre-modify-01', description: 'Clean baseline' }),
      },
    );
    expect(snapRes.status).toBe(201);

    const modWithSnap = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        planId: plan.id,
        deviceId: dev.device.id,
        actionType: 'MODIFY_VM',
        modifySpecs: { cpuCount: 4, memoryMb: 8192 },
        commandArgs: ['VBoxManage', 'unregistervm', 'kali-snap-01', '--delete'],
      }),
    });
    expect(modWithSnap.status).toBe(201);
    const modAction = (await modWithSnap.json()) as VirtualLabActionRequestSummary;
    expect(modAction.commandArgs).toEqual([
      'VBoxManage',
      'modifyvm',
      'kali-snap-01',
      '--cpus',
      '4',
      '--memory',
      '8192',
    ]);
    expect(modAction.previewSha256).toBe(
      computeVirtualLabPreviewSha256({
        actionType: 'MODIFY_VM',
        planId: plan.id,
        vmName: plan.vmName,
        networkMode: 'NAT',
        commandArgs: modAction.commandArgs,
      }),
    );

    const decideRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/virtual-lab/actions/${modAction.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve', reason: 'Upgrade RAM' }),
      },
    );
    expect(decideRes.status).toBe(200);
    const decideJson = (await decideRes.json()) as DecideVirtualLabActionResponse;
    expect(decideJson.consentToken).toMatch(/^atlas_vlc_/);

    const savedSnapshots = Array.from(sharedStore.snapshots.entries());
    sharedStore.snapshots.clear();
    const blockedVerify = await fetch(
      `${baseUrl}/local-agent/device/virtual-lab/actions/${modAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${dev.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: decideJson.consentToken!,
          previewSha256: modAction.previewSha256,
        }),
      },
    );
    expect(blockedVerify.status).toBe(409);

    for (const [k, v] of savedSnapshots) {
      sharedStore.snapshots.set(k, v);
    }
    const okVerify = await fetch(
      `${baseUrl}/local-agent/device/virtual-lab/actions/${modAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${dev.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: decideJson.consentToken!,
          previewSha256: modAction.previewSha256,
        }),
      },
    );
    expect(okVerify.status).toBe(200);
    const verified = (await okVerify.json()) as VerifyVirtualLabConsentResponse;
    expect(verified.approved).toBe(true);
    expect(verified.snapshotCount).toBe(1);

    const replayVerify = await fetch(
      `${baseUrl}/local-agent/device/virtual-lab/actions/${modAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${dev.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: decideJson.consentToken!,
          previewSha256: modAction.previewSha256,
        }),
      },
    );
    expect(replayVerify.status).toBe(409);
  });

  it('enforces vm_manage capability and blocks unconfirmed, denied, expired, and tampered actions', async () => {
    const alice = await registerAndLogin(baseUrl, 'cap-alice@example.com', 'Cap Alice');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'Cap WS', 'cap-ws');
    const readOnlyDev = await pairDevice(baseUrl, ws.id, alice.cookie, 'ReadOnly', ['read']);
    const vmDev = await pairDevice(baseUrl, ws.id, alice.cookie, 'VMBox', ['read', 'vm_manage']);

    const plan = (await (
      await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ name: 'Kali Cap', vmName: 'kali-cap-01' }),
      })
    ).json()) as VirtualLabVmPlanSummary;

    const missingCapAction = await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        planId: plan.id,
        deviceId: readOnlyDev.device.id,
        actionType: 'CREATE_VM',
      }),
    });
    expect(missingCapAction.status).toBe(403);

    const act1 = (await (
      await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          planId: plan.id,
          deviceId: vmDev.device.id,
          actionType: 'CREATE_VM',
        }),
      })
    ).json()) as VirtualLabActionRequestSummary;

    const unapprovedVerify = await fetch(
      `${baseUrl}/local-agent/device/virtual-lab/actions/${act1.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${vmDev.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: 'atlas_vlc_fake_token_12345',
          previewSha256: act1.previewSha256,
        }),
      },
    );
    expect(unapprovedVerify.status).toBe(403);

    const readOnlyVerify = await fetch(
      `${baseUrl}/local-agent/device/virtual-lab/actions/${act1.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${readOnlyDev.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: 'atlas_vlc_fake_token_12345',
          previewSha256: act1.previewSha256,
        }),
      },
    );
    expect(readOnlyVerify.status).toBe(403);

    const denyRes = (await (
      await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions/${act1.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'deny', reason: 'Not ready' }),
      })
    ).json()) as DecideVirtualLabActionResponse;
    expect(denyRes.action.status).toBe('DENIED');
    expect(denyRes.consentToken).toBeNull();
    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${act1.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${vmDev.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: 'atlas_vlc_fake_token_12345',
            previewSha256: act1.previewSha256,
          }),
        })
      ).status,
    ).toBe(403);

    const act2 = (await (
      await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          planId: plan.id,
          deviceId: vmDev.device.id,
          actionType: 'CREATE_VM',
        }),
      })
    ).json()) as VirtualLabActionRequestSummary;
    const approve2 = (await (
      await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions/${act2.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      })
    ).json()) as DecideVirtualLabActionResponse;

    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${act2.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${vmDev.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: approve2.consentToken!,
            previewSha256: 'f'.repeat(64),
          }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${act2.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${vmDev.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: 'atlas_vlc_wrong_token_000000',
            previewSha256: act2.previewSha256,
          }),
        })
      ).status,
    ).toBe(403);

    sharedStore.vlActions.get(act2.id)!.consentExpiresAt = new Date(Date.now() - 1000);
    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${act2.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${vmDev.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: approve2.consentToken!,
            previewSha256: act2.previewSha256,
          }),
        })
      ).status,
    ).toBe(409);

    const serializedAudits = JSON.stringify(sharedStore.auditLogs);
    expect(serializedAudits).not.toContain(approve2.consentToken!);
    expect(serializedAudits).not.toContain(vmDev.deviceToken);
  });

  it('enforces VIEWER RBAC (200 reads, 403 mutations) and strict cross-workspace tenant isolation', async () => {
    const ownerA = await registerAndLogin(baseUrl, 'vl-own-a@example.com', 'Owner A');
    const viewerA = await registerAndLogin(baseUrl, 'vl-view-a@example.com', 'Viewer A');
    const ownerB = await registerAndLogin(baseUrl, 'vl-own-b@example.com', 'Owner B');

    const wsA = await createWorkspace(baseUrl, ownerA.cookie, 'VL WS A', 'vl-ws-a');
    const wsB = await createWorkspace(baseUrl, ownerB.cookie, 'VL WS B', 'vl-ws-b');

    await fetch(`${baseUrl}/workspaces/${wsA.id}/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
      body: JSON.stringify({ email: viewerA.user.email, role: 'VIEWER' }),
    });

    const devA = await pairDevice(baseUrl, wsA.id, ownerA.cookie, 'Dev A', ['read', 'vm_manage']);
    const devB = await pairDevice(baseUrl, wsB.id, ownerB.cookie, 'Dev B', ['read', 'vm_manage']);

    const planA = (await (
      await fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ name: 'Plan A', vmName: 'kali-ws-a' }),
      })
    ).json()) as VirtualLabVmPlanSummary;

    const planB = (await (
      await fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
        body: JSON.stringify({ name: 'Plan B', vmName: 'kali-ws-b' }),
      })
    ).json()) as VirtualLabVmPlanSummary;

    const actB = (await (
      await fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
        body: JSON.stringify({
          planId: planB.id,
          deviceId: devB.device.id,
          actionType: 'CREATE_VM',
        }),
      })
    ).json()) as VirtualLabActionRequestSummary;

    const approveB = (await (
      await fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      })
    ).json()) as DecideVirtualLabActionResponse;

    for (const url of [
      `${baseUrl}/workspaces/${wsA.id}/virtual-lab/kali-guidance`,
      `${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`,
      `${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planA.id}`,
      `${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planA.id}/snapshots`,
      `${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions`,
    ]) {
      expect((await fetch(url, { headers: { cookie: viewerA.cookie } })).status).toBe(200);
    }

    const actA = (await (
      await fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({
          planId: planA.id,
          deviceId: devA.device.id,
          actionType: 'CREATE_VM',
        }),
      })
    ).json()) as VirtualLabActionRequestSummary;

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({ name: 'Viewer Plan', vmName: 'viewer-vm' }),
      }),
      fetch(
        `${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planA.id}/network/confirm-bridged`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
          body: JSON.stringify({ confirmBridged: true, acknowledgeWarning: true }),
        },
      ),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planA.id}/snapshots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({ snapshotName: 'viewer-snap' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({
          planId: planA.id,
          deviceId: devA.device.id,
          actionType: 'CREATE_VM',
        }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions/${actA.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      expect((await req).status).toBe(403);
    }

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/plans`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/plans/${planB.id}`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/plans/${planB.id}/snapshots`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/actions`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsB.id}/virtual-lab/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      expect((await req).status).toBe(403);
    }

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planB.id}`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${planB.id}/snapshots`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({
          planId: planB.id,
          deviceId: devA.device.id,
          actionType: 'CREATE_VM',
        }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      expect((await req).status).toBe(404);
    }

    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${actB.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${devA.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: approveB.consentToken!,
            previewSha256: actB.previewSha256,
          }),
        })
      ).status,
    ).toBe(404);

    const devA2 = await pairDevice(baseUrl, wsA.id, ownerA.cookie, 'Dev A2', ['read', 'vm_manage']);
    const approveA = (await (
      await fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions/${actA.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      })
    ).json()) as DecideVirtualLabActionResponse;

    expect(
      (
        await fetch(`${baseUrl}/local-agent/device/virtual-lab/actions/${actA.id}/verify-consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${devA2.deviceToken}`,
          },
          body: JSON.stringify({
            consentToken: approveA.consentToken!,
            previewSha256: actA.previewSha256,
          }),
        })
      ).status,
    ).toBe(403);
  });

  it('runs live Node->Python loopback HTTP roundtrips for host-resources, verify-sha256, honest absent-VBoxManage 503, and consented VBoxManage action execution', async () => {
    const alice = await registerAndLogin(baseUrl, 'vl-py@example.com', 'VL Py Alice');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'VL Python WS', 'vl-python-ws');

    sharedStore.seedRepo({
      id: 'repo_vl_py',
      workspaceId: ws.id,
      fullName: 'acme/vl-repo',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceName: 'Python VL Workstation',
        capabilities: ['read', 'vm_manage'],
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-vl-py-'));
    const isoDir = path.join(tempRoot, 'images');
    const fakeBinDir = path.join(tempRoot, 'bin');
    const auditLogPath = path.join(tempRoot, 'vl-audit.jsonl');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const isoPath = path.join(isoDir, 'kali-linux-test.iso');
    const isoBytes = Buffer.from('simulated-kali-iso-payload-for-sha256-test\n', 'utf8');
    fs.writeFileSync(isoPath, isoBytes);
    const expectedIsoSha = createHash('sha256').update(isoBytes).digest('hex');

    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(fakeBinDir, 'VBoxManage.cmd'),
        '@echo off\r\nif "%1"=="--version" (\r\n  echo 7.0.20r163906\r\n  exit /b 0\r\n)\r\necho VBoxManage mock executed: %*\r\nexit /b 0\r\n',
        'utf8',
      );
    } else {
      const shimPath = path.join(fakeBinDir, 'VBoxManage');
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env sh\nif [ "$1" = "--version" ]; then echo "7.0.20r163906"; exit 0; fi\necho "VBoxManage mock executed: $*"\nexit 0\n',
        'utf8',
      );
      fs.chmodSync(shimPath, 0o755);
    }

    let childNoVBox: ChildProcessWithoutNullStreams | null = null;
    let childWithVBox: ChildProcessWithoutNullStreams | null = null;
    try {
      const startedA = await spawnPythonAgent(baseUrl, auditLogPath);
      childNoVBox = startedA.proc;

      const pairAgentRes = await fetch(`${startedA.agentBaseUrl}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ pairingCode: pairBody.pairingCode }),
      });
      expect(pairAgentRes.status).toBe(200);
      const pairAgentJson = (await pairAgentRes.json()) as ExchangePairingCodeResponse;
      const deviceId = pairAgentJson.device.id;
      const deviceToken = pairAgentJson.deviceToken;

      const alwRes = await fetch(
        `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ repositoryId: 'repo_vl_py', localPath: isoDir }),
        },
      );
      expect(alwRes.status).toBe(201);

      const hostRes = await fetch(`${startedA.agentBaseUrl}/v1/virtual-lab/host-resources`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({ repositoryId: 'repo_vl_py', targetPath: '.' }),
      });
      expect(hostRes.status).toBe(200);
      const hostJson = (await hostRes.json()) as VirtualLabHostResourcesResponse;
      expect(hostJson.cpuCores).toBeGreaterThan(0);
      expect(hostJson.totalDiskGb).toBeGreaterThan(0);
      expect(Array.isArray(hostJson.warnings)).toBe(true);

      const shaMatchRes = await fetch(`${startedA.agentBaseUrl}/v1/virtual-lab/verify-sha256`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          repositoryId: 'repo_vl_py',
          filePath: 'kali-linux-test.iso',
          expectedSha256: expectedIsoSha.toUpperCase(),
        }),
      });
      expect(shaMatchRes.status).toBe(200);
      const shaMatchJson = (await shaMatchRes.json()) as VirtualLabSha256VerifyResponse;
      expect(shaMatchJson.matches).toBe(true);
      expect(shaMatchJson.actualSha256).toBe(expectedIsoSha);
      expect(shaMatchJson.sizeBytes).toBe(isoBytes.byteLength);

      const shaMismatchRes = await fetch(`${startedA.agentBaseUrl}/v1/virtual-lab/verify-sha256`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          repositoryId: 'repo_vl_py',
          filePath: 'kali-linux-test.iso',
          expectedSha256: '0'.repeat(64),
        }),
      });
      expect(shaMismatchRes.status).toBe(200);
      expect(((await shaMismatchRes.json()) as VirtualLabSha256VerifyResponse).matches).toBe(false);

      const shaEscapeRes = await fetch(`${startedA.agentBaseUrl}/v1/virtual-lab/verify-sha256`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          repositoryId: 'repo_vl_py',
          filePath: '../outside.iso',
          expectedSha256: expectedIsoSha,
        }),
      });
      expect(shaEscapeRes.status).toBe(403);

      const plan = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: 'Kali Live', vmName: 'kali-live-01' }),
        })
      ).json()) as VirtualLabVmPlanSummary;

      const createAction = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({
            planId: plan.id,
            deviceId,
            actionType: 'CREATE_VM',
          }),
        })
      ).json()) as VirtualLabActionRequestSummary;

      const createDecide = (await (
        await fetch(
          `${baseUrl}/workspaces/${ws.id}/virtual-lab/actions/${createAction.id}/decide`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: alice.cookie },
            body: JSON.stringify({ decision: 'approve' }),
          },
        )
      ).json()) as DecideVirtualLabActionResponse;
      const createToken = createDecide.consentToken!;

      if (!hostJson.hypervisor.virtualBoxAvailable) {
        const noVBoxExec = await fetch(`${startedA.agentBaseUrl}/v1/virtual-lab/actions/execute`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${deviceToken}`,
          },
          body: JSON.stringify({
            actionId: createAction.id,
            consentToken: createToken,
            planId: plan.id,
            vmName: plan.vmName,
            actionType: createAction.actionType,
            networkMode: plan.networkMode,
            commandArgs: createAction.commandArgs,
            previewSha256: createAction.previewSha256,
          }),
        });
        expect(noVBoxExec.status).toBe(503);
        expect(sharedStore.vlActions.get(createAction.id)?.status).toBe('APPROVED');
      }

      childNoVBox.kill();
      childNoVBox = null;

      const startedB = await spawnPythonAgent(baseUrl, auditLogPath, fakeBinDir);
      childWithVBox = startedB.proc;

      const execCreateRes = await fetch(`${startedB.agentBaseUrl}/v1/virtual-lab/actions/execute`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          actionId: createAction.id,
          consentToken: createToken,
          planId: plan.id,
          vmName: plan.vmName,
          actionType: createAction.actionType,
          networkMode: plan.networkMode,
          commandArgs: createAction.commandArgs,
          previewSha256: createAction.previewSha256,
        }),
      });
      expect(execCreateRes.status).toBe(200);
      const execCreateJson = (await execCreateRes.json()) as {
        actionId: string;
        exitCode: number;
        reportSynced: boolean;
      };
      expect(execCreateJson.actionId).toBe(createAction.id);
      expect(execCreateJson.exitCode).toBe(0);
      expect(execCreateJson.reportSynced).toBe(true);
      expect(sharedStore.plans.get(plan.id)?.status).toBe('READY');
      expect(sharedStore.vlActions.get(createAction.id)?.status).toBe('EXECUTED');

      const snapAction = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({
            planId: plan.id,
            deviceId,
            actionType: 'CREATE_SNAPSHOT',
            snapshotName: 'live-snap-01',
          }),
        })
      ).json()) as VirtualLabActionRequestSummary;
      const snapDecide = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions/${snapAction.id}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ decision: 'approve' }),
        })
      ).json()) as DecideVirtualLabActionResponse;

      const execSnapRes = await fetch(`${startedB.agentBaseUrl}/v1/virtual-lab/actions/execute`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          actionId: snapAction.id,
          consentToken: snapDecide.consentToken!,
          planId: plan.id,
          vmName: plan.vmName,
          actionType: snapAction.actionType,
          networkMode: plan.networkMode,
          commandArgs: snapAction.commandArgs,
          previewSha256: snapAction.previewSha256,
        }),
      });
      expect(execSnapRes.status).toBe(200);

      const listPlans = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans`, {
          headers: { cookie: alice.cookie },
        })
      ).json()) as ListVirtualLabPlansResponse;
      expect(listPlans.total).toBe(1);

      const listSnaps = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${plan.id}/snapshots`, {
          headers: { cookie: alice.cookie },
        })
      ).json()) as ListVirtualLabSnapshotsResponse;
      expect(listSnaps.items.some((s) => s.snapshotName === 'live-snap-01')).toBe(true);

      const detailRes = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/plans/${plan.id}`, {
          headers: { cookie: alice.cookie },
        })
      ).json()) as VirtualLabVmPlanDetail;
      expect(detailRes.snapshots).toHaveLength(1);
      expect(detailRes.actions).toHaveLength(2);

      const listActions = (await (
        await fetch(`${baseUrl}/workspaces/${ws.id}/virtual-lab/actions?planId=${plan.id}`, {
          headers: { cookie: alice.cookie },
        })
      ).json()) as ListVirtualLabActionsResponse;
      expect(listActions.total).toBe(2);

      const localAuditRaw = fs.readFileSync(auditLogPath, 'utf8');
      expect(localAuditRaw).not.toContain(pairBody.pairingCode);
      expect(localAuditRaw).not.toContain(deviceToken);
      expect(localAuditRaw).not.toContain(createToken);
      expect(localAuditRaw).not.toContain(snapDecide.consentToken!);
    } finally {
      if (childNoVBox && !childNoVBox.killed) {
        childNoVBox.kill();
      }
      if (childWithVBox && !childWithVBox.killed) {
        childWithVBox.kill();
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30000);
});
