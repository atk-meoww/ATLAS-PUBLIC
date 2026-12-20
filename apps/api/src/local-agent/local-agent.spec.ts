import 'reflect-metadata';
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ConflictException,
  Inject,
  Module,
  ServiceUnavailableException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ListLocalActionsQuery } from '@atlas/contracts';
import {
  createPrismaClient,
  type GithubInstallationStatus,
  type IntegrationStatus,
} from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  CreatePairingCodeResponse,
  DecideLocalActionResponse,
  ExchangePairingCodeResponse,
  ListLocalActionsResponse,
  ListLocalAllowlistResponse,
  ListLocalDevicesResponse,
  LocalActionStatus,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceSessionResponse,
  LocalDeviceStatus,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  VerifyLocalConsentResponse,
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
import { loadApiEnv, parseAllowedCorsOrigins, type ApiEnvConfig } from '../config/env.schema';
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
import { LocalAgentDeviceController } from './local-agent-device.controller';
import { LocalAgentPairingController } from './local-agent-pairing.controller';
import { LocalAgentController } from './local-agent.controller';
import {
  LOCAL_AGENT_REPOSITORY_PORT,
  PrismaLocalAgentRepository,
  toConsumedConsentTokenHash,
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
} from './local-agent.repository';
import { LocalAgentService } from './local-agent.service';
import { LocalDeviceGuard, sha256Hex } from './local-device.guard';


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

interface StoredTestAction {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  allowlistId: string | null;
  approvedRoot: string | null;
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

class InMemoryLocalAgentTestStore
  implements AuthRepository, WorkspacesRepository, AuditLogRepository, LocalAgentRepositoryPort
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
  readonly actions = new Map<string, StoredTestAction>();

  private nextId(prefix: string): string {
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
    this.actions.clear();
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

  private toDeviceSummary(row: StoredTestDevice): LocalDeviceSummary {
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

  private toAllowlistSummary(row: StoredTestAllowlist): LocalDirectoryAllowlistSummary {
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

  private toActionSummary(row: StoredTestAction): LocalAgentActionRequestSummary {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      deviceId: row.deviceId,
      repositoryId: row.repositoryId,
      allowlistId: row.allowlistId ?? null,
      approvedRoot: row.approvedRoot ?? null,
      requestedByUserId: row.requestedByUserId,
      actionType: row.actionType,
      targetPath: row.targetPath,
      previewTitle: row.previewTitle,
      previewDetail: row.previewDetail,
      previewSha256: row.previewSha256,
      commandArgs: [...row.commandArgs],
      writeContent: row.writeContent,
      status: row.status,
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

  async createPairing(input: CreatePairingRecordInput): Promise<LocalPairingRecord> {
    const row: StoredTestPairing = {
      id: this.nextId('pair'),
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
    this.pairings.set(row.id, row);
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
    for (const pairing of this.pairings.values()) {
      if (pairing.codeHash === input.codeHash) {
        matched = pairing;
        break;
      }
    }
    if (!matched) {
      return { ok: false, reason: 'INVALID_CODE' };
    }
    if (matched.consumedAt !== null) {
      return { ok: false, reason: 'ALREADY_CONSUMED' };
    }
    if (matched.expiresAt <= input.now) {
      return { ok: false, reason: 'EXPIRED' };
    }

    matched.consumedAt = input.now;
    const now = new Date();
    const device: StoredTestDevice = {
      id: this.nextId('dev'),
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
    this.devices.set(device.id, device);
    matched.deviceId = device.id;
    return { ok: true, device: this.toDeviceSummary(device) };
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<LocalDeviceAuthRecord | null> {
    for (const device of this.devices.values()) {
      if (device.tokenHash === tokenHash) {
        return {
          device: this.toDeviceSummary(device),
          status: device.status,
          tokenExpiresAt: device.tokenExpiresAt,
          revokedAt: device.revokedAt,
        };
      }
    }
    return null;
  }

  async touchDeviceLastSeen(workspaceId: string, deviceId: string, now: Date): Promise<void> {
    const dev = this.devices.get(deviceId);
    if (dev && dev.workspaceId === workspaceId && dev.status === 'ACTIVE') {
      dev.lastSeenAt = now;
      dev.updatedAt = now;
    }
  }

  async listDevices(workspaceId: string): Promise<LocalDeviceSummary[]> {
    return Array.from(this.devices.values())
      .filter((d) => d.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((d) => this.toDeviceSummary(d));
  }

  async findDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary | null> {
    const dev = this.devices.get(deviceId);
    if (!dev || dev.workspaceId !== workspaceId) return null;
    return this.toDeviceSummary(dev);
  }

  async revokeDevice(
    workspaceId: string,
    deviceId: string,
    actorUserId: string,
    now: Date,
  ): Promise<LocalDeviceSummary | null> {
    const dev = this.devices.get(deviceId);
    if (!dev || dev.workspaceId !== workspaceId) return null;

    dev.status = 'REVOKED';
    dev.revokedAt = now;
    dev.revokedByUserId = actorUserId;
    dev.tokenHash = null;
    dev.tokenPrefix = null;
    dev.updatedAt = now;

    for (const entry of this.allowlists.values()) {
      if (entry.workspaceId === workspaceId && entry.deviceId === deviceId && !entry.revokedAt) {
        entry.revokedAt = now;
        entry.updatedAt = now;
      }
    }
    for (const action of this.actions.values()) {
      if (
        action.workspaceId === workspaceId &&
        action.deviceId === deviceId &&
        (action.status === 'PENDING_CONSENT' || action.status === 'APPROVED') &&
        action.executedAt === null
      ) {
        action.status = 'EXPIRED';
        action.consentTokenHash = null;
        action.updatedAt = now;
      }
    }

    return this.toDeviceSummary(dev);
  }

  async findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<LocalAgentRepositoryContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    return { ...repo };
  }

  async listAllowlists(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    return Array.from(this.allowlists.values())
      .filter((a) => a.workspaceId === workspaceId && a.deviceId === deviceId && !a.revokedAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((a) => this.toAllowlistSummary(a));
  }

  async listActiveAllowlistsForDevice(
    workspaceId: string,
    deviceId: string,
  ): Promise<LocalDirectoryAllowlistSummary[]> {
    return Array.from(this.allowlists.values())
      .filter((a) => {
        if (a.workspaceId !== workspaceId || a.deviceId !== deviceId || a.revokedAt !== null) {
          return false;
        }
        const repo = this.repositories.get(a.repositoryId);
        return (
          Boolean(repo) &&
          repo!.workspaceId === workspaceId &&
          repo!.selected &&
          repo!.installationStatus === 'ACTIVE' &&
          repo!.integrationStatus === 'ACTIVE'
        );
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((a) => this.toAllowlistSummary(a));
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
    for (const existing of this.allowlists.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.deviceId === input.deviceId &&
        existing.repositoryId === input.repositoryId &&
        existing.revokedAt === null
      ) {
        throw new ConflictException(
          'An active allowlist directory already exists for this repository on this device; remove it first',
        );
      }
    }
    for (const existing of this.allowlists.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.deviceId === input.deviceId &&
        existing.localPath === input.localPath
      ) {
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
        existing.approvedByUserId = input.approvedByUserId;
        existing.revokedAt = null;
        existing.updatedAt = now;
        return this.toAllowlistSummary(existing);
      }
    }

    const row: StoredTestAllowlist = {
      id: this.nextId('alw'),
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      repositoryId: input.repositoryId,
      localPath: input.localPath,
      approvedByUserId: input.approvedByUserId,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.allowlists.set(row.id, row);
    return this.toAllowlistSummary(row);
  }

  async revokeAllowlist(
    workspaceId: string,
    deviceId: string,
    entryId: string,
    now: Date,
  ): Promise<LocalDirectoryAllowlistSummary | null> {
    const entry = this.allowlists.get(entryId);
    if (!entry || entry.workspaceId !== workspaceId || entry.deviceId !== deviceId) return null;
    if (entry.revokedAt === null) {
      entry.revokedAt = now;
      entry.updatedAt = now;
    }
    return this.toAllowlistSummary(entry);
  }

  async createActionRequest(
    input: CreateActionRequestRecordInput,
  ): Promise<LocalAgentActionRequestSummary> {
    const now = new Date();
    const row: StoredTestAction = {
      id: this.nextId('act'),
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
      commandArgs: [...input.commandArgs],
      writeContent: input.writeContent,
      status: 'PENDING_CONSENT',
      consentedByUserId: null,
      consentedAt: null,
      consentTokenHash: null,
      expiresAt: input.expiresAt,
      executedAt: null,
      executionExitCode: null,
      executionSummary: null,
      createdAt: now,
      updatedAt: now,
    };
    this.actions.set(row.id, row);
    return this.toActionSummary(row);
  }

  async listActionRequests(
    workspaceId: string,
    query: ListLocalActionsQuery,
  ): Promise<LocalAgentActionRequestSummary[]> {
    return Array.from(this.actions.values())
      .filter((a) => {
        if (a.workspaceId !== workspaceId) return false;
        if (query.deviceId && a.deviceId !== query.deviceId) return false;
        if (query.status && a.status !== query.status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, query.limit)
      .map((a) => this.toActionSummary(a));
  }

  async findActionRequestWithContext(
    workspaceId: string,
    actionId: string,
  ): Promise<LocalActionWithContext | null> {
    const action = this.actions.get(actionId);
    if (!action || action.workspaceId !== workspaceId) return null;
    const device = this.devices.get(action.deviceId);
    const repo = this.repositories.get(action.repositoryId);
    if (!device || !repo) return null;
    const hasActiveAllowlist = Boolean(
      action.allowlistId &&
      Array.from(this.allowlists.values()).some(
        (a) =>
          a.id === action.allowlistId &&
          a.workspaceId === workspaceId &&
          a.deviceId === action.deviceId &&
          a.repositoryId === action.repositoryId &&
          a.revokedAt === null,
      ),
    );
    return {
      action: this.toActionSummary(action),
      deviceStatus: device.status,
      deviceTokenExpiresAt: device.tokenExpiresAt,
      devicePairedByUserId: device.pairedByUserId,
      repository: { ...repo },
      hasActiveAllowlist,
    };
  }

  async decideActionRequest(input: DecideActionRecordInput): Promise<DecideActionResult> {
    const action = this.actions.get(input.actionId);
    if (!action || action.workspaceId !== input.workspaceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (action.status !== 'PENDING_CONSENT') {
      return { ok: false, reason: 'INVALID_STATUS' };
    }
    if (action.expiresAt <= input.now) {
      action.status = 'EXPIRED';
      action.consentTokenHash = null;
      action.updatedAt = input.now;
      return { ok: false, reason: 'EXPIRED' };
    }
    action.status = input.decision === 'approve' ? 'APPROVED' : 'DENIED';
    action.consentedByUserId = input.actorUserId;
    action.consentedAt = input.now;
    action.consentTokenHash = input.decision === 'approve' ? input.consentTokenHash : null;
    action.updatedAt = input.now;
    return { ok: true, action: this.toActionSummary(action) };
  }

  async verifyAndConsumeConsent(input: VerifyConsentRecordInput): Promise<VerifyConsentResult> {
    const action = this.actions.get(input.actionId);
    if (!action || action.workspaceId !== input.workspaceId || action.deviceId !== input.deviceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    const device = this.devices.get(input.deviceId);
    if (
      !device ||
      device.status !== 'ACTIVE' ||
      device.revokedAt !== null ||
      !device.tokenExpiresAt ||
      device.tokenExpiresAt <= input.now
    ) {
      return { ok: false, reason: 'DEVICE_INACTIVE' };
    }
    if (action.status === 'DENIED') return { ok: false, reason: 'DENIED' };
    if (action.status === 'PENDING_CONSENT') return { ok: false, reason: 'NOT_APPROVED' };
    if (action.status === 'EXECUTED' || action.status === 'FAILED' || action.executedAt) {
      return { ok: false, reason: 'ALREADY_EXECUTED' };
    }
    if (action.status === 'EXPIRED' || action.expiresAt <= input.now) {
      if (action.status === 'APPROVED' && action.expiresAt <= input.now) {
        action.status = 'EXPIRED';
        action.consentTokenHash = null;
      }
      return { ok: false, reason: 'EXPIRED' };
    }
    if (action.previewSha256 !== input.previewSha256) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    if (input.allowlistId !== undefined && action.allowlistId !== input.allowlistId) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    if (input.approvedRoot !== undefined && action.approvedRoot !== input.approvedRoot) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    const consumedHash = toConsumedConsentTokenHash(input.consentTokenHash);
    if (action.consentTokenHash === consumedHash) {
      return { ok: false, reason: 'CONSENT_ALREADY_CONSUMED' };
    }
    if (action.consentTokenHash !== input.consentTokenHash) {
      return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
    }

    const repo = this.repositories.get(action.repositoryId);
    if (!repo || !repo.selected) return { ok: false, reason: 'REPO_UNSELECTED' };
    if (repo.installationStatus !== 'ACTIVE' || repo.integrationStatus !== 'ACTIVE') {
      return { ok: false, reason: 'REPO_INACTIVE' };
    }
    if (!action.allowlistId) return { ok: false, reason: 'ALLOWLIST_MISSING' };
    const hasAllowlist = Array.from(this.allowlists.values()).some(
      (a) =>
        a.id === action.allowlistId &&
        a.workspaceId === input.workspaceId &&
        a.deviceId === input.deviceId &&
        a.repositoryId === action.repositoryId &&
        a.revokedAt === null,
    );
    if (!hasAllowlist) return { ok: false, reason: 'ALLOWLIST_MISSING' };

    action.consentTokenHash = consumedHash;
    action.updatedAt = input.now;
    return { ok: true, action: this.toActionSummary(action) };
  }

  async completeActionExecution(
    input: CompleteActionExecutionRecordInput,
  ): Promise<CompleteActionExecutionResult> {
    const action = this.actions.get(input.actionId);
    if (!action || action.workspaceId !== input.workspaceId || action.deviceId !== input.deviceId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (action.status === 'DENIED') return { ok: false, reason: 'DENIED' };
    if (action.status === 'PENDING_CONSENT') return { ok: false, reason: 'NOT_APPROVED' };
    if (action.status === 'EXECUTED' || action.status === 'FAILED' || action.executedAt) {
      return { ok: false, reason: 'ALREADY_EXECUTED' };
    }
    if (action.status === 'EXPIRED') return { ok: false, reason: 'EXPIRED' };
    if (action.previewSha256 !== input.previewSha256) {
      return { ok: false, reason: 'PREVIEW_MISMATCH' };
    }
    const consumedHash = toConsumedConsentTokenHash(input.consentTokenHash);
    const isDirect = action.consentTokenHash === input.consentTokenHash;
    const isPreConsumed = action.consentTokenHash === consumedHash;
    if (!isDirect && !isPreConsumed) {
      return { ok: false, reason: 'INVALID_CONSENT_TOKEN' };
    }
    if (isDirect && action.expiresAt <= input.now) {
      action.status = 'EXPIRED';
      action.consentTokenHash = null;
      return { ok: false, reason: 'EXPIRED' };
    }

    action.status = input.executionStatus;
    action.executedAt = input.now;
    action.executionExitCode = input.exitCode;
    action.executionSummary = input.executionSummary;
    action.consentTokenHash = null;
    action.updatedAt = input.now;
    return { ok: true, action: this.toActionSummary(action) };
  }
}

const store = new InMemoryLocalAgentTestStore();

@Module({
  controllers: [
    AuthController,
    WorkspacesController,
    LocalAgentController,
    LocalAgentPairingController,
    LocalAgentDeviceController,
  ],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig =>
        loadApiEnv({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          CORS_ORIGIN: 'http://localhost:3000,http://127.0.0.1:3000',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger =>
        createLogger({ service: 'api-local-agent-test', level: 'silent' }),
    },
    {
      provide: AUDIT_LOG_REPOSITORY,
      useValue: store,
    },
    {
      provide: AuditService,
      inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
      useFactory: (repo: AuditLogRepository, logger: AtlasLogger) => new AuditService(repo, logger),
    },
    PasswordService,
    {
      provide: AUTH_REPOSITORY,
      useValue: store,
    },
    AuthService,
    SessionGuard,
    {
      provide: WORKSPACES_REPOSITORY,
      useValue: store,
    },
    RbacGuard,
    WorkspacesService,
    {
      provide: LOCAL_AGENT_REPOSITORY_PORT,
      useValue: store,
    },
    LocalDeviceGuard,
    LocalAgentService,
  ],
})
class LocalAgentTestModule implements OnModuleDestroy {
  constructor(@Inject(API_LOGGER_TOKEN) private readonly logger: AtlasLogger) {}
  onModuleDestroy(): void {
    this.logger.flush();
  }
}

async function registerUserAndLogin(
  baseUrl: string,
  email: string,
  displayName: string,
): Promise<{ userId: string; cookie: string }> {
  const res = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      displayName,
      password: 'StrongPassword123!',
    }),
  });
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  const body = (await res.json()) as AuthSessionInfo;
  return { userId: body.user.id, cookie };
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

describe('Phase 9 Local Agent API (Pairing, Allowlist, Consent, Revoke & Isolation)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    app = await NestFactory.create(LocalAgentTestModule, { logger: false });
    const env = app.get<ApiEnvConfig>(API_ENV_TOKEN);
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    const allowedOrigins = new Set(parseAllowedCorsOrigins(env.corsOrigin));

    app.enableCors({
      origin: (
        requestOrigin: string | undefined,
        callback: (error: Error | null, allow?: boolean) => void,
      ) => {
        if (!requestOrigin) {
          callback(null, true);
          return;
        }
        callback(null, allowedOrigins.has(requestOrigin.trim().replace(/\/+$/, '')));
      },
      credentials: true,
    });
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.reset();
  });

  it('fails closed in PrismaLocalAgentRepository when database client is unconfigured', async () => {
    const repo = new PrismaLocalAgentRepository(undefined);
    await expect(repo.listDevices('ws_1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('allows configured Web origins and omits CORS headers for unlisted origins', async () => {
    for (const allowedOrigin of ['http://localhost:3000', 'http://127.0.0.1:3000']) {
      const res = await fetch(`${baseUrl}/auth/me`, {
        headers: { origin: allowedOrigin },
      });
      expect(res.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
      expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    }

    const blockedRes = await fetch(`${baseUrl}/auth/me`, {
      headers: { origin: 'https://untrusted.attacker.invalid' },
    });
    expect(blockedRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('hashes pairing codes & device tokens at rest, enforces single-use & expiry, and returns tokens once', async () => {
    const alice = await registerUserAndLogin(baseUrl, 'alice@example.com', 'Alice');
    const wsA = await createWorkspace(baseUrl, alice.cookie, 'Workspace A', 'ws-a');

    const pairRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceName: 'Alice Workstation',
        capabilities: ['read', 'file_write', 'run_tests'],
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;
    expect(pairBody.pairingCode.startsWith('atlas_pair_')).toBe(true);
    expect(pairBody.capabilities).toEqual(['read', 'file_write', 'run_tests']);

    const storedPairing = store.pairings.get(pairBody.pairingId)!;
    expect(storedPairing.codeHash).toBe(sha256Hex(pairBody.pairingCode));
    expect(storedPairing.codeHash).not.toBe(pairBody.pairingCode);
    expect(JSON.stringify(pairBody)).not.toContain(storedPairing.codeHash);

    const exchangeRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'windows',
        agentVersion: '0.1.0',
        loopbackPort: 4765,
      }),
    });
    expect(exchangeRes.status).toBe(200);
    const exchangeBody = (await exchangeRes.json()) as ExchangePairingCodeResponse;
    expect(exchangeBody.deviceToken.startsWith('atlas_dev_')).toBe(true);
    expect(exchangeBody.device.status).toBe('ACTIVE');
    expect(exchangeBody.device.workspaceId).toBe(wsA.id);
    expect(exchangeBody.device.tokenPrefix).toBe(exchangeBody.deviceToken.slice(0, 14));

    const storedDevice = store.devices.get(exchangeBody.device.id)!;
    expect(storedDevice.tokenHash).toBe(sha256Hex(exchangeBody.deviceToken));
    expect(storedDevice.tokenHash).not.toBe(exchangeBody.deviceToken);

    const listRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices`, {
      headers: { cookie: alice.cookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as ListLocalDevicesResponse;
    expect(listBody.total).toBe(1);
    expect(JSON.stringify(listBody)).not.toContain(storedDevice.tokenHash!);
    expect(JSON.stringify(listBody)).not.toContain(exchangeBody.deviceToken);

    const replayRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'windows',
        agentVersion: '0.1.0',
      }),
    });
    expect(replayRes.status).toBe(409);

    const invalidRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: 'atlas_pair_unknown_code',
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    expect(invalidRes.status).toBe(401);

    const pair2Res = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ deviceName: 'Expired Box' }),
    });
    const pair2Body = (await pair2Res.json()) as CreatePairingCodeResponse;
    store.pairings.get(pair2Body.pairingId)!.expiresAt = new Date(Date.now() - 1000);

    const expiredExchangeRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pair2Body.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    expect(expiredExchangeRes.status).toBe(401);
  });

  it('enforces selected/active GitHub repository & safe paths on allowlists and wipes access on revoke', async () => {
    const alice = await registerUserAndLogin(baseUrl, 'alice2@example.com', 'Alice2');
    const wsA = await createWorkspace(baseUrl, alice.cookie, 'Workspace Allowlist', 'ws-allowlist');

    store.seedRepo({
      id: 'repo_selected',
      workspaceId: wsA.id,
      fullName: 'acme/selected-repo',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });
    store.seedRepo({
      id: 'repo_unselected',
      workspaceId: wsA.id,
      fullName: 'acme/unselected-repo',
      selected: false,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });
    store.seedRepo({
      id: 'repo_inactive',
      workspaceId: wsA.id,
      fullName: 'acme/suspended-repo',
      selected: true,
      installationStatus: 'SUSPENDED',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ deviceName: 'Dev Laptop', capabilities: ['read', 'file_write'] }),
    });
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;
    const exRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'windows',
        agentVersion: '0.1.0',
      }),
    });
    const exBody = (await exRes.json()) as ExchangePairingCodeResponse;
    const deviceId = exBody.device.id;
    const deviceToken = exBody.deviceToken;

    const unselectedRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          repositoryId: 'repo_unselected',
          localPath: 'D:\\Code\\unselected',
        }),
      },
    );
    expect(unselectedRes.status).toBe(403);

    const inactiveRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          repositoryId: 'repo_inactive',
          localPath: 'D:\\Code\\inactive',
        }),
      },
    );
    expect(inactiveRes.status).toBe(409);

    for (const badPath of [
      '../outside',
      'relative/dir',
      '/',
      'C:\\',
      '\\\\server\\share\\repo',
      'D:\\Code\\ATLAS\\.git',
    ]) {
      const badRes = await fetch(
        `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/allowlist`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({
            repositoryId: 'repo_selected',
            localPath: badPath,
          }),
        },
      );
      expect(badRes.status).toBe(400);
    }

    const okAllowlistRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          repositoryId: 'repo_selected',
          localPath: 'd:\\Code\\ATLAS\\',
        }),
      },
    );
    expect(okAllowlistRes.status).toBe(201);
    const entry = (await okAllowlistRes.json()) as LocalDirectoryAllowlistSummary;
    expect(entry.localPath).toBe('D:\\Code\\ATLAS');

    const sessionOkRes = await fetch(`${baseUrl}/local-agent/device/session`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(sessionOkRes.status).toBe(200);
    const sessionOkBody = (await sessionOkRes.json()) as LocalDeviceSessionResponse;
    expect(sessionOkBody.allowlists).toHaveLength(1);

    store.repositories.get('repo_selected')!.selected = false;
    const sessionDeselectedRes = await fetch(`${baseUrl}/local-agent/device/session`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(sessionDeselectedRes.status).toBe(200);
    const sessionDeselectedBody = (await sessionDeselectedRes.json()) as LocalDeviceSessionResponse;
    expect(sessionDeselectedBody.allowlists).toHaveLength(0);
    store.repositories.get('repo_selected')!.selected = true;

    const revokeRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/revoke`,
      {
        method: 'POST',
        headers: { cookie: alice.cookie },
      },
    );
    expect(revokeRes.status).toBe(200);
    const revokedDevice = (await revokeRes.json()) as LocalDeviceSummary;
    expect(revokedDevice.status).toBe('REVOKED');
    expect(store.devices.get(deviceId)!.tokenHash).toBeNull();
    expect(store.allowlists.get(entry.id)!.revokedAt).not.toBeNull();

    const blockedAfterRevoke = await fetch(`${baseUrl}/local-agent/device/session`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(blockedAfterRevoke.status).toBe(401);

    const pair2Res = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ deviceName: 'Dev Laptop 2', capabilities: ['read'] }),
    });
    const pair2Body = (await pair2Res.json()) as CreatePairingCodeResponse;
    const ex2Res = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pair2Body.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    const ex2Body = (await ex2Res.json()) as ExchangePairingCodeResponse;
    const alw2Res = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${ex2Body.device.id}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          repositoryId: 'repo_selected',
          localPath: '/home/alice/atlas',
        }),
      },
    );
    const alw2 = (await alw2Res.json()) as LocalDirectoryAllowlistSummary;
    const delRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${ex2Body.device.id}/allowlist/${alw2.id}`,
      {
        method: 'DELETE',
        headers: { cookie: alice.cookie },
      },
    );
    expect(delRes.status).toBe(200);
    const listAlwAfterDel = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${ex2Body.device.id}/allowlist`,
      { headers: { cookie: alice.cookie } },
    );
    expect(((await listAlwAfterDel.json()) as ListLocalAllowlistResponse).total).toBe(0);

    store.devices.get(ex2Body.device.id)!.tokenExpiresAt = new Date(Date.now() - 1000);
    const expiredDeviceReq = await fetch(`${baseUrl}/local-agent/device/session`, {
      headers: { authorization: `Bearer ${ex2Body.deviceToken}` },
    });
    expect(expiredDeviceReq.status).toBe(401);
  });

  it('enforces previewSha256 integrity, single-use consent, denied/expired blocking, secret redaction, and audit sync', async () => {
    const alice = await registerUserAndLogin(baseUrl, 'alice3@example.com', 'Alice3');
    const wsA = await createWorkspace(baseUrl, alice.cookie, 'Workspace Consent', 'ws-consent');

    store.seedRepo({
      id: 'repo_main',
      workspaceId: wsA.id,
      fullName: 'acme/atlas',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceName: 'Consent Box',
        capabilities: ['read', 'file_write', 'run_tests'],
      }),
    });
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;
    const exRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'windows',
        agentVersion: '0.1.0',
      }),
    });
    const exBody = (await exRes.json()) as ExchangePairingCodeResponse;
    const deviceId = exBody.device.id;
    const deviceToken = exBody.deviceToken;

    await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceId}/allowlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        repositoryId: 'repo_main',
        localPath: 'D:\\Code\\ATLAS',
      }),
    });

    const missingCapRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_main',
        actionType: 'SHELL_COMMAND',
        targetPath: '.',
        previewTitle: 'Run shell',
        previewDetail: 'ls',
        commandArgs: ['ls'],
      }),
    });
    expect(missingCapRes.status).toBe(403);

    const writeReqRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_main',
        actionType: 'FILE_WRITE',
        targetPath: 'src\\fix.ts',
        previewTitle: 'Apply fix',
        previewDetail:
          'Using sk-' + 'supersecretvalue12345678 and Bearer secretBearerToken999 to patch src/fix.ts',
        writeContent: 'export const fixed = true;\n',
      }),
    });
    expect(writeReqRes.status).toBe(201);
    const writeAction = (await writeReqRes.json()) as LocalAgentActionRequestSummary;
    expect(writeAction.status).toBe('PENDING_CONSENT');
    expect(writeAction.targetPath).toBe('src/fix.ts');
    expect(writeAction.previewSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(writeAction.previewDetail).not.toContain('sk-' + 'supersecretvalue12345678');
    expect(writeAction.previewDetail).not.toContain('secretBearerToken999');
    expect(writeAction.previewDetail).toContain('[REDACTED]');

    const approveRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/actions/${writeAction.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve', comment: 'Looks safe' }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as DecideLocalActionResponse;
    expect(approveBody.action.status).toBe('APPROVED');
    expect(approveBody.consentToken?.startsWith('atlas_con_')).toBe(true);
    const consentToken = approveBody.consentToken!;

    const listActionsRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
      headers: { cookie: alice.cookie },
    });
    expect(listActionsRes.status).toBe(200);
    const listActionsBody = (await listActionsRes.json()) as ListLocalActionsResponse;
    expect(JSON.stringify(listActionsBody)).not.toContain(consentToken);
    expect(JSON.stringify(listActionsBody)).not.toContain(sha256Hex(consentToken));

    const tamperedVerifyRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${writeAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken,
          previewSha256: 'f'.repeat(64),
        }),
      },
    );
    expect(tamperedVerifyRes.status).toBe(403);

    const verifyOkRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${writeAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken,
          previewSha256: writeAction.previewSha256,
        }),
      },
    );
    expect(verifyOkRes.status).toBe(200);
    const verifyOkBody = (await verifyOkRes.json()) as VerifyLocalConsentResponse;
    expect(verifyOkBody.approved).toBe(true);

    const replayVerifyRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${writeAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken,
          previewSha256: writeAction.previewSha256,
        }),
      },
    );
    expect(replayVerifyRes.status).toBe(409);

    const completeRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${writeAction.id}/complete`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken,
          previewSha256: writeAction.previewSha256,
          executionStatus: 'EXECUTED',
          exitCode: 0,
          summary: `Wrote file with token ${deviceToken} successfully`,
        }),
      },
    );
    expect(completeRes.status).toBe(200);
    const completedAction = (await completeRes.json()) as LocalAgentActionRequestSummary;
    expect(completedAction.status).toBe('EXECUTED');
    expect(completedAction.executionSummary).not.toContain(deviceToken);
    expect(completedAction.executionSummary).toContain('[REDACTED]');

    const denyReqRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_main',
        actionType: 'RUN_TESTS',
        targetPath: '.',
        previewTitle: 'Run tests',
        previewDetail: 'pnpm test',
        commandArgs: ['pnpm', 'test'],
      }),
    });
    const denyAction = (await denyReqRes.json()) as LocalAgentActionRequestSummary;
    const denyDecisionRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/actions/${denyAction.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'deny', comment: 'Not now' }),
      },
    );
    expect(denyDecisionRes.status).toBe(200);
    const denyDecisionBody = (await denyDecisionRes.json()) as DecideLocalActionResponse;
    expect(denyDecisionBody.action.status).toBe('DENIED');
    expect(denyDecisionBody.consentToken).toBeNull();

    const deniedVerifyRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${denyAction.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: 'atlas_con_forged',
          previewSha256: denyAction.previewSha256,
        }),
      },
    );
    expect(deniedVerifyRes.status).toBe(403);

    const expReqRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_main',
        actionType: 'RUN_TESTS',
        targetPath: '.',
        previewTitle: 'Expired test run',
        previewDetail: 'pnpm test',
        commandArgs: ['pnpm', 'test'],
      }),
    });
    const expAction = (await expReqRes.json()) as LocalAgentActionRequestSummary;
    store.actions.get(expAction.id)!.expiresAt = new Date(Date.now() - 1000);

    const expDecideRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/local-agent/actions/${expAction.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    expect(expDecideRes.status).toBe(409);

    const auditSyncRes = await fetch(`${baseUrl}/local-agent/device/audit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${deviceToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            eventType: 'fs.write',
            actionType: 'FILE_WRITE',
            targetPath: 'src/fix.ts',
            allowed: true,
            detail: `Applied patch with ${'ghp_'}1234567890abcdef1234567890`,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });
    expect(auditSyncRes.status).toBe(200);
    const syncedAudit = store.auditLogs.find(
      (entry) => entry.action === 'local_agent.agent_event.fs.write',
    );
    expect(syncedAudit).toBeDefined();
    expect(syncedAudit!.workspaceId).toBe(wsA.id);
    expect(JSON.stringify(syncedAudit!.metadata)).not.toContain('ghp_' + '1234567890abcdef1234567890');
    expect(JSON.stringify(syncedAudit!.metadata)).toContain('[REDACTED]');
  });

  it('enforces VIEWER read-only RBAC (403) and Workspace A vs Workspace B tenant isolation (403/404)', async () => {
    const ownerA = await registerUserAndLogin(baseUrl, 'owner-a@example.com', 'Owner A');
    const viewerA = await registerUserAndLogin(baseUrl, 'viewer-a@example.com', 'Viewer A');
    const ownerB = await registerUserAndLogin(baseUrl, 'owner-b@example.com', 'Owner B');

    const wsA = await createWorkspace(baseUrl, ownerA.cookie, 'Workspace A', 'iso-ws-a');
    const wsB = await createWorkspace(baseUrl, ownerB.cookie, 'Workspace B', 'iso-ws-b');

    await store.addMember({
      workspaceId: wsA.id,
      userId: viewerA.userId,
      role: 'VIEWER',
    });

    store.seedRepo({
      id: 'repo_a',
      workspaceId: wsA.id,
      fullName: 'acme/repo-a',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });
    store.seedRepo({
      id: 'repo_b',
      workspaceId: wsB.id,
      fullName: 'acme/repo-b',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairBRes = await fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
      body: JSON.stringify({ deviceName: 'Box B', capabilities: ['read', 'file_write'] }),
    });
    const pairB = (await pairBRes.json()) as CreatePairingCodeResponse;
    const exBRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairB.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    const exB = (await exBRes.json()) as ExchangePairingCodeResponse;
    const deviceBId = exB.device.id;

    const alwBRes = await fetch(
      `${baseUrl}/workspaces/${wsB.id}/local-agent/devices/${deviceBId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
        body: JSON.stringify({ repositoryId: 'repo_b', localPath: '/srv/repo-b' }),
      },
    );
    const alwB = (await alwBRes.json()) as LocalDirectoryAllowlistSummary;
    const actBRes = await fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
      body: JSON.stringify({
        deviceId: deviceBId,
        repositoryId: 'repo_b',
        actionType: 'FILE_WRITE',
        targetPath: 'README.md',
        previewTitle: 'Edit readme',
        previewDetail: 'Update readme',
        writeContent: '# updated\n',
      }),
    });
    const actB = (await actBRes.json()) as LocalAgentActionRequestSummary;

    const pairARes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
      body: JSON.stringify({ deviceName: 'Box A', capabilities: ['read'] }),
    });
    const pairA = (await pairARes.json()) as CreatePairingCodeResponse;
    const exARes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairA.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    const exA = (await exARes.json()) as ExchangePairingCodeResponse;

    expect(
      (
        await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices`, {
          headers: { cookie: viewerA.cookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${exA.device.id}/allowlist`,
          { headers: { cookie: viewerA.cookie } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
          headers: { cookie: viewerA.cookie },
        })
      ).status,
    ).toBe(200);

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({ deviceName: 'Viewer Box' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${exA.device.id}/revoke`, {
        method: 'POST',
        headers: { cookie: viewerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${exA.device.id}/allowlist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({ repositoryId: 'repo_a', localPath: '/srv/repo-a' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerA.cookie },
        body: JSON.stringify({
          deviceId: exA.device.id,
          repositoryId: 'repo_a',
          actionType: 'READ_FILE',
          targetPath: 'README.md',
          previewTitle: 'Read',
          previewDetail: 'Read readme',
        }),
      }),
    ]) {
      expect((await req).status).toBe(403);
    }

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/devices`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/devices/${deviceBId}/revoke`, {
        method: 'POST',
        headers: { cookie: ownerA.cookie },
      }),
      fetch(
        `${baseUrl}/workspaces/${wsB.id}/local-agent/devices/${deviceBId}/allowlist/${alwB.id}`,
        { method: 'DELETE', headers: { cookie: ownerA.cookie } },
      ),
      fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      expect((await req).status).toBe(403);
    }

    for (const req of [
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceBId}/revoke`, {
        method: 'POST',
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${deviceBId}/allowlist`, {
        headers: { cookie: ownerA.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices/${exA.device.id}/allowlist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ repositoryId: 'repo_b', localPath: '/srv/repo-b' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerA.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      expect((await req).status).toBe(404);
    }

    const approveB = (await (
      await fetch(`${baseUrl}/workspaces/${wsB.id}/local-agent/actions/${actB.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerB.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      })
    ).json()) as DecideLocalActionResponse;

    const crossDeviceVerify = await fetch(
      `${baseUrl}/local-agent/device/actions/${actB.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${exA.deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: approveB.consentToken!,
          previewSha256: actB.previewSha256,
        }),
      },
    );
    expect(crossDeviceVerify.status).toBe(404);
  });

  it('runs real Node->Python Local Agent loopback HTTP roundtrips (pair, list, read, git status, consented write, audit sync, revoke 401)', async () => {
    const alice = await registerUserAndLogin(baseUrl, 'py-alice@example.com', 'Py Alice');
    const wsPy = await createWorkspace(baseUrl, alice.cookie, 'Python Agent WS', 'py-agent-ws');

    store.seedRepo({
      id: 'repo_py',
      workspaceId: wsPy.id,
      fullName: 'acme/py-agent-repo',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${wsPy.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceName: 'Live Python Workstation',
        capabilities: ['read', 'file_write', 'run_tests'],
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-node-py-'));
    const repoDir = path.join(tempRoot, 'repo');
    const auditLogPath = path.join(tempRoot, 'audit.jsonl');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Python Local Agent Repo\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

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

    let child: ChildProcessWithoutNullStreams | null = null;
    try {
      const started = await new Promise<{ proc: ChildProcessWithoutNullStreams; port: number }>(
        (resolve, reject) => {
          const proc = spawn(pythonExe, ['-m', 'atlas_local_agent'], {
            cwd: agentRoot,
            env: {
              ...process.env,
              PYTHONPATH: agentRoot,
              ATLAS_LOCAL_AGENT_HOST: '127.0.0.1',
              ATLAS_LOCAL_AGENT_PORT: '0',
              ATLAS_API_URL: baseUrl,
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
      child = started.proc;
      const agentBaseUrl = `http://127.0.0.1:${started.port}`;

      const healthRes = await fetch(`${agentBaseUrl}/health`, {
        headers: { origin: 'http://localhost:3000' },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
      const healthJson = (await healthRes.json()) as {
        status: string;
        service: string;
        port: number;
      };
      expect(healthJson.status).toBe('ok');
      expect(healthJson.service).toBe('atlas-local-agent');
      expect(healthJson.port).toBe(started.port);

      const pairAgentRes = await fetch(`${agentBaseUrl}/v1/pair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          pairingCode: pairBody.pairingCode,
          deviceName: 'Live Python Box',
        }),
      });
      expect(pairAgentRes.status).toBe(200);
      const pairAgentJson = (await pairAgentRes.json()) as ExchangePairingCodeResponse;
      expect(pairAgentJson.deviceToken.startsWith('atlas_dev_')).toBe(true);
      const deviceId = pairAgentJson.device.id;
      const deviceToken = pairAgentJson.deviceToken;

      const alwRes = await fetch(
        `${baseUrl}/workspaces/${wsPy.id}/local-agent/devices/${deviceId}/allowlist`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({
            repositoryId: 'repo_py',
            localPath: repoDir,
          }),
        },
      );
      expect(alwRes.status).toBe(201);

      const listRes = await fetch(`${agentBaseUrl}/v1/fs/list`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({ repositoryId: 'repo_py', path: '.' }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        entries: Array<{ name: string; kind: string }>;
      };
      expect(listJson.entries.some((e) => e.name === 'README.md')).toBe(true);
      expect(listJson.entries.some((e) => e.name === '.git')).toBe(false);

      const readRes = await fetch(`${agentBaseUrl}/v1/fs/read`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({ repositoryId: 'repo_py', path: 'README.md' }),
      });
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as { content: string };
      expect(readJson.content).toBe('# Python Local Agent Repo\n');

      const gitRes = await fetch(`${agentBaseUrl}/v1/git/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({ repositoryId: 'repo_py', path: '.' }),
      });
      expect(gitRes.status).toBe(200);
      const gitJson = (await gitRes.json()) as { exitCode: number };
      expect(gitJson.exitCode).toBe(0);

      const writeContent = 'hello from python agent\n';
      const reqActionRes = await fetch(`${baseUrl}/workspaces/${wsPy.id}/local-agent/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({
          deviceId,
          repositoryId: 'repo_py',
          actionType: 'FILE_WRITE',
          targetPath: 'notes/live.txt',
          previewTitle: 'Write live note',
          previewDetail: 'Create notes/live.txt',
          writeContent,
        }),
      });
      expect(reqActionRes.status).toBe(201);
      const actionReq = (await reqActionRes.json()) as LocalAgentActionRequestSummary;

      const decideRes = await fetch(
        `${baseUrl}/workspaces/${wsPy.id}/local-agent/actions/${actionReq.id}/decide`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      expect(decideRes.status).toBe(200);
      const decideJson = (await decideRes.json()) as DecideLocalActionResponse;
      const consentToken = decideJson.consentToken!;

      const execRes = await fetch(`${agentBaseUrl}/v1/actions/execute`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          actionId: actionReq.id,
          repositoryId: 'repo_py',
          actionType: 'FILE_WRITE',
          targetPath: 'notes/live.txt',
          consentToken,
          previewSha256: actionReq.previewSha256,
          writeContent,
        }),
      });
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as {
        reportSynced: boolean;
        bytesWritten: number;
      };
      expect(execJson.reportSynced).toBe(true);
      expect(execJson.bytesWritten).toBe(Buffer.byteLength(writeContent, 'utf8'));
      expect(fs.readFileSync(path.join(repoDir, 'notes', 'live.txt'), 'utf8')).toBe(writeContent);
      expect(store.actions.get(actionReq.id)?.status).toBe('EXECUTED');
      expect(
        store.auditLogs.some(
          (entry) =>
            entry.workspaceId === wsPy.id &&
            entry.action === 'local_agent.agent_event.action.file_write',
        ),
      ).toBe(true);

      const localAuditRaw = fs.readFileSync(auditLogPath, 'utf8');
      expect(localAuditRaw).not.toContain(pairBody.pairingCode);
      expect(localAuditRaw).not.toContain(deviceToken);
      expect(localAuditRaw).not.toContain(consentToken);

      const revokeRes = await fetch(
        `${baseUrl}/workspaces/${wsPy.id}/local-agent/devices/${deviceId}/revoke`,
        {
          method: 'POST',
          headers: { cookie: alice.cookie },
        },
      );
      expect(revokeRes.status).toBe(200);

      const blockedRes = await fetch(`${agentBaseUrl}/v1/fs/read`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({ repositoryId: 'repo_py', path: 'README.md' }),
      });
      expect(blockedRes.status).toBe(401);
    } finally {
      if (child && !child.killed) {
        child.kill();
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30000);

  it('H1: enforces strict device ownership on allowlist/request/decide while allowing ADMIN/OWNER override on revoke/remove with audit', async () => {
    const aliceOwner = await registerUserAndLogin(baseUrl, 'h1-alice@example.com', 'Alice Owner');
    const bobOwner = await registerUserAndLogin(baseUrl, 'h1-bob@example.com', 'Bob CoOwner');
    const carolAdmin = await registerUserAndLogin(baseUrl, 'h1-carol@example.com', 'Carol Admin');
    const daveDev = await registerUserAndLogin(baseUrl, 'h1-dave@example.com', 'Dave Dev');

    const ws = await createWorkspace(baseUrl, aliceOwner.cookie, 'H1 Ownership WS', 'h1-own-ws');
    await store.addMember({ workspaceId: ws.id, userId: bobOwner.userId, role: 'OWNER' });
    await store.addMember({ workspaceId: ws.id, userId: carolAdmin.userId, role: 'ADMIN' });
    await store.addMember({ workspaceId: ws.id, userId: daveDev.userId, role: 'DEVELOPER' });

    store.seedRepo({
      id: 'repo_h1_own',
      workspaceId: ws.id,
      fullName: 'acme/h1-own',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceOwner.cookie },
      body: JSON.stringify({ deviceName: 'Alice Box', capabilities: ['read', 'file_write'] }),
    });
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;
    const exRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    const exBody = (await exRes.json()) as ExchangePairingCodeResponse;
    const deviceId = exBody.device.id;

    for (const other of [bobOwner, carolAdmin, daveDev]) {
      const addOtherRes = await fetch(
        `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: other.cookie },
          body: JSON.stringify({ repositoryId: 'repo_h1_own', localPath: '/srv/alice-repo' }),
        },
      );
      expect(addOtherRes.status).toBe(403);
    }

    const addOwnerRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: aliceOwner.cookie },
        body: JSON.stringify({ repositoryId: 'repo_h1_own', localPath: '/srv/alice-repo' }),
      },
    );
    expect(addOwnerRes.status).toBe(201);
    const alw = (await addOwnerRes.json()) as LocalDirectoryAllowlistSummary;

    for (const other of [bobOwner, carolAdmin, daveDev]) {
      const reqOtherRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: other.cookie },
        body: JSON.stringify({
          deviceId,
          repositoryId: 'repo_h1_own',
          actionType: 'FILE_WRITE',
          targetPath: 'x.txt',
          previewTitle: 'Unauthorized',
          previewDetail: 'Should fail 403',
          writeContent: 'nope',
        }),
      });
      expect(reqOtherRes.status).toBe(403);
    }

    const reqOwnerRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceOwner.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_h1_own',
        actionType: 'FILE_WRITE',
        targetPath: 'x.txt',
        previewTitle: 'Alice write',
        previewDetail: 'Alice authorized write',
        writeContent: 'ok\n',
      }),
    });
    expect(reqOwnerRes.status).toBe(201);
    const action = (await reqOwnerRes.json()) as LocalAgentActionRequestSummary;
    expect(action.allowlistId).toBe(alw.id);
    expect(action.approvedRoot).toBe('/srv/alice-repo');

    for (const other of [bobOwner, carolAdmin, daveDev]) {
      for (const decision of ['approve', 'deny'] as const) {
        const decideOtherRes = await fetch(
          `${baseUrl}/workspaces/${ws.id}/local-agent/actions/${action.id}/decide`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: other.cookie },
            body: JSON.stringify({ decision }),
          },
        );
        expect(decideOtherRes.status).toBe(403);
      }
    }

    const devRemoveRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist/${alw.id}`,
      { method: 'DELETE', headers: { cookie: daveDev.cookie } },
    );
    expect(devRemoveRes.status).toBe(403);

    const devRevokeRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/revoke`,
      { method: 'POST', headers: { cookie: daveDev.cookie } },
    );
    expect(devRevokeRes.status).toBe(403);

    const adminRemoveRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist/${alw.id}`,
      { method: 'DELETE', headers: { cookie: carolAdmin.cookie } },
    );
    expect(adminRemoveRes.status).toBe(200);
    const removeAudit = store.auditLogs.find(
      (log) => log.action === 'local_agent.allowlist.removed' && log.resourceId === alw.id,
    );
    expect(removeAudit?.metadata).toMatchObject({
      adminOverride: true,
      pairedByUserId: aliceOwner.userId,
    });

    const ownerRevokeRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/revoke`,
      { method: 'POST', headers: { cookie: bobOwner.cookie } },
    );
    expect(ownerRevokeRes.status).toBe(200);
    const revokeAudit = store.auditLogs.find(
      (log) => log.action === 'local_agent.device.revoked' && log.resourceId === deviceId,
    );
    expect(revokeAudit?.metadata).toMatchObject({
      adminOverride: true,
      pairedByUserId: aliceOwner.userId,
    });
  });

  it('H1: binds action to exact allowlistId + approvedRoot and rejects stale/re-added allowlists & mismatched verify-consent payloads', async () => {
    const alice = await registerUserAndLogin(baseUrl, 'h1-bind@example.com', 'Alice Bind');
    const ws = await createWorkspace(baseUrl, alice.cookie, 'H1 Bind WS', 'h1-bind-ws');

    store.seedRepo({
      id: 'repo_h1_bind',
      workspaceId: ws.id,
      fullName: 'acme/h1-bind',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
    });

    const pairRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ deviceName: 'Bind Box', capabilities: ['read', 'file_write'] }),
    });
    const pairBody = (await pairRes.json()) as CreatePairingCodeResponse;
    const exRes = await fetch(`${baseUrl}/local-agent/pairings/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        platform: 'linux',
        agentVersion: '0.1.0',
      }),
    });
    const exBody = (await exRes.json()) as ExchangePairingCodeResponse;
    const deviceId = exBody.device.id;
    const deviceToken = exBody.deviceToken;

    const alw1Res = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ repositoryId: 'repo_h1_bind', localPath: '/srv/root-one' }),
      },
    );
    expect(alw1Res.status).toBe(201);
    const alw1 = (await alw1Res.json()) as LocalDirectoryAllowlistSummary;

    const dupRepoAlwRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ repositoryId: 'repo_h1_bind', localPath: '/srv/root-two' }),
      },
    );
    expect(dupRepoAlwRes.status).toBe(409);

    const actARes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_h1_bind',
        actionType: 'FILE_WRITE',
        targetPath: 'a.txt',
        previewTitle: 'Write A',
        previewDetail: 'Write A',
        writeContent: 'A',
      }),
    });
    expect(actARes.status).toBe(201);
    const actA = (await actARes.json()) as LocalAgentActionRequestSummary;
    expect(actA.allowlistId).toBe(alw1.id);
    expect(actA.approvedRoot).toBe('/srv/root-one');

    const actBRes = await fetch(`${baseUrl}/workspaces/${ws.id}/local-agent/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        deviceId,
        repositoryId: 'repo_h1_bind',
        actionType: 'FILE_WRITE',
        targetPath: 'b.txt',
        previewTitle: 'Write B',
        previewDetail: 'Write B',
        writeContent: 'B',
      }),
    });
    const actB = (await actBRes.json()) as LocalAgentActionRequestSummary;

    const approveBRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/actions/${actB.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    const approveB = (await approveBRes.json()) as DecideLocalActionResponse;

    const mismatchAlwVerify = await fetch(
      `${baseUrl}/local-agent/device/actions/${actB.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: approveB.consentToken!,
          previewSha256: actB.previewSha256,
          allowlistId: 'alw_wrong',
          approvedRoot: '/srv/root-one',
        }),
      },
    );
    expect(mismatchAlwVerify.status).toBe(403);

    const mismatchRootVerify = await fetch(
      `${baseUrl}/local-agent/device/actions/${actB.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: approveB.consentToken!,
          previewSha256: actB.previewSha256,
          allowlistId: alw1.id,
          approvedRoot: '/srv/wrong-root',
        }),
      },
    );
    expect(mismatchRootVerify.status).toBe(403);

    await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist/${alw1.id}`,
      { method: 'DELETE', headers: { cookie: alice.cookie } },
    );
    const alw2Res = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/devices/${deviceId}/allowlist`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ repositoryId: 'repo_h1_bind', localPath: '/srv/root-two' }),
      },
    );
    expect(alw2Res.status).toBe(201);

    const decideStaleRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/local-agent/actions/${actA.id}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: alice.cookie },
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    expect(decideStaleRes.status).toBe(403);

    const verifyStaleRes = await fetch(
      `${baseUrl}/local-agent/device/actions/${actB.id}/verify-consent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          consentToken: approveB.consentToken!,
          previewSha256: actB.previewSha256,
          allowlistId: alw1.id,
          approvedRoot: '/srv/root-one',
        }),
      },
    );
    expect(verifyStaleRes.status).toBe(403);
  });

  it('H1: PrismaLocalAgentRepository.createAllowlist enforces single active allowlist per (deviceId, repoId) and maps P2002 to 409 ConflictException on real SQLite', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-local-agent-sqlite-'));
    const dbFile = path.join(tempDir, 'test.db').replace(/\\/g, '/');
    const dbUrl = `file:${dbFile}`;
    const databasePkgRoot = path.resolve(__dirname, '../../../../packages/database');
    const prismaCliPath = require.resolve('prisma/build/index.js');

    const migrateRes = spawnSync(
      process.execPath,
      [prismaCliPath, 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
      {
        cwd: databasePkgRoot,
        env: { ...process.env, DATABASE_URL: dbUrl },
        encoding: 'utf8',
      },
    );
    expect(migrateRes.status).toBe(0);

    const prisma = createPrismaClient(dbUrl);
    try {
      await prisma.user.create({
        data: {
          id: 'u_sql_1',
          email: 'sql@example.com',
          passwordHash: 'hash',
          displayName: 'SQL User',
        },
      });
      await prisma.workspace.create({
        data: { id: 'ws_sql_1', name: 'SQL WS', slug: 'ws-sql-1' },
      });
      await prisma.integration.create({
        data: {
          id: 'int_sql_1',
          workspaceId: 'ws_sql_1',
          provider: 'GITHUB',
          providerAccountId: 'acct_sql_1',
          providerLogin: 'octo',
          keyVersion: 'v1',
          scopes: ['repo'],
        },
      });
      await prisma.githubInstallation.create({
        data: {
          id: 'inst_sql_1',
          workspaceId: 'ws_sql_1',
          integrationId: 'int_sql_1',
          installationId: '101',
          accountLogin: 'octo',
          accountType: 'User',
          targetId: '1',
          permissions: {},
        },
      });
      await prisma.githubRepository.createMany({
        data: [
          {
            id: 'repo_sql_1',
            workspaceId: 'ws_sql_1',
            installationId: 'inst_sql_1',
            githubRepoId: '1001',
            owner: 'octo',
            name: 'one',
            fullName: 'octo/one',
            defaultBranch: 'main',
            selected: true,
          },
          {
            id: 'repo_sql_2',
            workspaceId: 'ws_sql_1',
            installationId: 'inst_sql_1',
            githubRepoId: '1002',
            owner: 'octo',
            name: 'two',
            fullName: 'octo/two',
            defaultBranch: 'main',
            selected: true,
          },
        ],
      });
      await prisma.localDevice.create({
        data: {
          id: 'dev_sql_1',
          workspaceId: 'ws_sql_1',
          pairedByUserId: 'u_sql_1',
          deviceName: 'SQL Box',
          platform: 'linux',
          agentVersion: '0.1.0',
        },
      });

      const repo = new PrismaLocalAgentRepository(prisma);
      const first = await repo.createAllowlist({
        workspaceId: 'ws_sql_1',
        deviceId: 'dev_sql_1',
        repositoryId: 'repo_sql_1',
        localPath: '/srv/repo-one',
        approvedByUserId: 'u_sql_1',
      });

      await expect(
        repo.createAllowlist({
          workspaceId: 'ws_sql_1',
          deviceId: 'dev_sql_1',
          repositoryId: 'repo_sql_1',
          localPath: '/srv/repo-one-second',
          approvedByUserId: 'u_sql_1',
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      await repo.revokeAllowlist('ws_sql_1', 'dev_sql_1', first.id, new Date());
      await expect(
        repo.createAllowlist({
          workspaceId: 'ws_sql_1',
          deviceId: 'dev_sql_1',
          repositoryId: 'repo_sql_2',
          localPath: '/srv/repo-one',
          approvedByUserId: 'u_sql_1',
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      const reactivated = await repo.createAllowlist({
        workspaceId: 'ws_sql_1',
        deviceId: 'dev_sql_1',
        repositoryId: 'repo_sql_1',
        localPath: '/srv/repo-one',
        approvedByUserId: 'u_sql_1',
      });
      expect(reactivated.id).toBe(first.id);
      expect(reactivated.revokedAt).toBeNull();

      const results = await Promise.allSettled([
        repo.createAllowlist({
          workspaceId: 'ws_sql_1',
          deviceId: 'dev_sql_1',
          repositoryId: 'repo_sql_2',
          localPath: '/srv/repo-two-a',
          approvedByUserId: 'u_sql_1',
        }),
        repo.createAllowlist({
          workspaceId: 'ws_sql_1',
          deviceId: 'dev_sql_1',
          repositoryId: 'repo_sql_2',
          localPath: '/srv/repo-two-b',
          approvedByUserId: 'u_sql_1',
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    } finally {
      await prisma.$disconnect();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30000);
});
