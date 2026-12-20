import 'reflect-metadata';
import { createHmac, generateKeyPairSync, randomBytes, createVerify } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Module,
  ServiceUnavailableException,
  UnauthorizedException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ListGithubRepositoriesQuery } from '@atlas/contracts';
import type { GithubInstallationStatus, PrismaClient } from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  GithubStatusResponse,
  PaginatedResponse,
  RepositorySyncPolicySummary,
  SyncPolicyMode,
  WebhookProcessResult,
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
import { TokenEncryptionService } from '../common/crypto/token-encryption.service';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv, type ApiEnvConfig } from '../config/env.schema';
import type { DriveClientPort } from '../drive/drive-client.service';
import type { DriveRepositoryPort } from '../drive/drive.repository';
import { DriveService } from '../drive/drive.service';
import type { DriveJobsRepositoryPort } from '../jobs/jobs.repository';
import type { QueueDispatcherPort } from '../jobs/queue-dispatcher';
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
import {
  GITHUB_CLIENT_PORT,
  GithubAuthError,
  GithubConfigurationError,
  HttpGithubClient,
  type GithubClientPort,
  type GithubInstallationRepositoriesPage,
  type GithubInstallationTokenResponse,
  type GithubOAuthTokenResponse,
  type GithubRemoteRepository,
  type GithubUserInstallationInfo,
  type GithubUserProfile,
} from './github-client.service';
import { GithubWebhookController } from './github-webhook.controller';
import { GithubController } from './github.controller';
import {
  GITHUB_REPOSITORY_PORT,
  PrismaGithubRepository,
  type CreateWebhookDeliveryInput,
  type GithubInstallationRecord,
  type GithubRepositoryPort,
  type GithubRepositoryWithContext,
  type IntegrationRecord,
  type UpdateRepositorySelectionRecordInput,
  type UpdateSyncPolicyRecordInput,
  type UpsertCatalogRepositoriesInput,
  type UpsertGithubInstallationInput,
  type UpsertGithubIntegrationInput,
  type UpsertGithubIntegrationResult,
  type WebhookEligibleRepository,
  type WebhookInstallationRecord,
} from './github.repository';
import {
  GITHUB_SYNC_LIFECYCLE_HOOK,
  GithubService,
  type GithubSyncLifecycleHook,
  type WebhookPushEligibleEvent,
} from './github.service';


interface StoredRepoRecord {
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
}

interface StoredPolicyRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  mode: SyncPolicyMode;
  scheduleCron: string | null;
  autoSyncOnWebhook: boolean;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredWebhookDelivery {
  id: string;
  deliveryId: string;
  eventType: string;
  status: string;
  reason: string | null;
}

class InMemoryGithubAtlasStore
  implements AuthRepository, WorkspacesRepository, AuditLogRepository, GithubRepositoryPort
{
  private seq = 0;
  readonly users = new Map<string, AuthUserRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly workspaces = new Map<
    string,
    { id: string; name: string; slug: string; createdAt: Date; updatedAt: Date }
  >();
  readonly members = new Map<
    string,
    { id: string; workspaceId: string; userId: string; role: WorkspaceRole; createdAt: Date }
  >();
  readonly auditLogs: AuditLogEntry[] = [];

  readonly integrations = new Map<string, IntegrationRecord>();
  readonly installations = new Map<string, GithubInstallationRecord>();
  readonly repositories = new Map<string, StoredRepoRecord>();
  readonly policies = new Map<string, StoredPolicyRecord>();
  readonly webhookDeliveries = new Map<string, StoredWebhookDelivery>();

  private nextId(prefix: string): string {
    return `${prefix}_${++this.seq}`;
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    for (const user of this.users.values()) {
      if (user.email === email) return user;
    }
    return null;
  }
  async findUserById(id: string): Promise<AuthUserRecord | null> {
    return this.users.get(id) ?? null;
  }
  async createUser(input: CreateUserInput): Promise<AuthUserRecord> {
    const now = new Date();
    const user: AuthUserRecord = {
      id: this.nextId('usr'),
      ...input,
      createdAt: now,
      updatedAt: now,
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
      userAgent: input.userAgent ?? null,
      ipAddress: input.ipAddress ?? null,
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return session;
  }
  async findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) {
        const user = this.users.get(session.userId);
        return user ? { session, user } : null;
      }
    }
    return null;
  }
  async findSessionById(sessionId: string): Promise<SessionWithUserRecord | null> {
    const session = this.sessions.get(sessionId);
    const user = session ? this.users.get(session.userId) : undefined;
    return session && user ? { session, user } : null;
  }
  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) session.revokedAt = revokedAt;
  }

  async createWorkspace(input: CreateWorkspaceRecordInput): Promise<WorkspaceSummary> {
    const now = new Date();
    const ws = {
      id: this.nextId('ws'),
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(ws.id, ws);
    const mem = {
      id: this.nextId('mem'),
      workspaceId: ws.id,
      userId: input.ownerUserId,
      role: 'OWNER' as WorkspaceRole,
      createdAt: now,
    };
    this.members.set(mem.id, mem);
    return { ...ws, role: 'OWNER', createdAt: now.toISOString(), updatedAt: now.toISOString() };
  }
  async listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    const out: WorkspaceSummary[] = [];
    for (const mem of this.members.values()) {
      if (mem.userId === userId) {
        const ws = this.workspaces.get(mem.workspaceId);
        if (ws)
          out.push({
            ...ws,
            role: mem.role,
            createdAt: ws.createdAt.toISOString(),
            updatedAt: ws.updatedAt.toISOString(),
          });
      }
    }
    return out;
  }
  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMembershipRecord | null> {
    for (const mem of this.members.values()) {
      if (mem.workspaceId === workspaceId && mem.userId === userId) return { ...mem };
    }
    return null;
  }
  async getWorkspaceForMember(): Promise<WorkspaceSummary | null> {
    return null;
  }
  async updateWorkspace(): Promise<WorkspaceSummary | null> {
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
    const mem = {
      id: this.nextId('mem'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      createdAt: new Date(),
    };
    this.members.set(mem.id, mem);
    const user = this.users.get(input.userId)!;
    return {
      id: mem.id,
      workspaceId: mem.workspaceId,
      userId: mem.userId,
      email: user.email,
      displayName: user.displayName,
      role: mem.role,
      createdAt: mem.createdAt.toISOString(),
    };
  }
  async countOwners() {
    return 1;
  }
  async updateMemberRole() {
    return null;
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
      .filter((e) => e.workspaceId === workspaceId)
      .slice(-limit)
      .reverse();
  }

  async findActiveIntegration(workspaceId: string): Promise<IntegrationRecord | null> {
    const matches = await this.findActiveIntegrations(workspaceId);
    return matches[0] ?? null;
  }

  async findActiveIntegrations(workspaceId: string): Promise<IntegrationRecord[]> {
    return Array.from(this.integrations.values())
      .filter((i) => i.workspaceId === workspaceId && i.status === 'ACTIVE')
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((i) => ({ ...i }));
  }

  async findLatestIntegration(workspaceId: string): Promise<IntegrationRecord | null> {
    const active = await this.findActiveIntegration(workspaceId);
    if (active) return active;
    const matches = Array.from(this.integrations.values())
      .filter((i) => i.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return matches[0] ?? null;
  }

  async upsertGithubIntegration(
    input: UpsertGithubIntegrationInput,
  ): Promise<UpsertGithubIntegrationResult> {
    const now = new Date();
    const retentionDeleteAfter =
      input.retentionDeleteAfter ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const supersededIntegrations: Array<{ id: string; encryptedAccessToken: string | null }> = [];
    const supersededInstallationIds: string[] = [];
    const supersededProviderIntegrationIds = new Set<string>();

    for (const existing of this.integrations.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.provider === 'GITHUB' &&
        existing.providerAccountId !== input.providerAccountId
      ) {
        supersededProviderIntegrationIds.add(existing.id);
        if (existing.status === 'ACTIVE') {
          supersededIntegrations.push({
            id: existing.id,
            encryptedAccessToken: existing.encryptedAccessToken,
          });
          existing.status = 'DISCONNECTED';
          existing.encryptedAccessToken = null;
          existing.encryptedRefreshToken = null;
          existing.tokenExpiresAt = null;
          existing.refreshTokenExpiresAt = null;
          existing.disconnectedAt = now;
          existing.updatedAt = now;
        }
      }
    }

    for (const inst of this.installations.values()) {
      if (
        inst.workspaceId === input.workspaceId &&
        (inst.status === 'ACTIVE' || inst.status === 'SUSPENDED') &&
        supersededProviderIntegrationIds.has(inst.integrationId)
      ) {
        inst.status = 'DISCONNECTED';
        inst.encryptedToken = null;
        inst.tokenExpiresAt = null;
        inst.updatedAt = now;
        supersededInstallationIds.push(inst.id);
      }
    }

    if (supersededInstallationIds.length > 0) {
      const supersededSet = new Set(supersededInstallationIds);
      for (const repo of this.repositories.values()) {
        if (repo.workspaceId === input.workspaceId && supersededSet.has(repo.installationId)) {
          repo.selected = false;
          repo.deselectedAt = now;
          repo.retentionDeleteAfter = retentionDeleteAfter;
          repo.updatedAt = now;
        }
      }
    }

    for (const existing of this.integrations.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.providerAccountId === input.providerAccountId
      ) {
        existing.providerLogin = input.providerLogin;
        existing.status = 'ACTIVE';
        existing.scopes = input.scopes;
        existing.encryptedAccessToken = input.encryptedAccessToken;
        existing.encryptedRefreshToken = input.encryptedRefreshToken;
        existing.keyVersion = input.keyVersion;
        existing.tokenExpiresAt = input.tokenExpiresAt;
        existing.refreshTokenExpiresAt = input.refreshTokenExpiresAt;
        existing.connectedByUserId = input.connectedByUserId;
        existing.disconnectedAt = null;
        existing.updatedAt = now;
        return {
          integration: existing,
          supersededIntegrations,
          supersededInstallationIds,
        };
      }
    }

    const record: IntegrationRecord = {
      id: this.nextId('int'),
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
      createdAt: now,
      updatedAt: now,
    };
    this.integrations.set(record.id, record);
    return {
      integration: record,
      supersededIntegrations,
      supersededInstallationIds,
    };
  }

  async disconnectIntegration(
    workspaceId: string,
    integrationId: string,
    disconnectedAt: Date,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const rec = this.integrations.get(integrationId);
    if (rec && rec.workspaceId === workspaceId) {
      rec.status = 'DISCONNECTED';
      rec.disconnectedAt = disconnectedAt;
      rec.encryptedAccessToken = null;
      rec.encryptedRefreshToken = null;
      rec.tokenExpiresAt = null;
      rec.refreshTokenExpiresAt = null;
      rec.updatedAt = disconnectedAt;
    }
    const effectiveRetention =
      retentionDeleteAfter ?? new Date(disconnectedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    for (const repo of this.repositories.values()) {
      const inst = this.installations.get(repo.installationId);
      if (
        repo.workspaceId === workspaceId &&
        inst &&
        inst.workspaceId === workspaceId &&
        inst.integrationId === integrationId
      ) {
        repo.selected = false;
        repo.deselectedAt = disconnectedAt;
        repo.retentionDeleteAfter = effectiveRetention;
        repo.updatedAt = disconnectedAt;
      }
    }
  }

  async listInstallations(workspaceId: string): Promise<GithubInstallationRecord[]> {
    return Array.from(this.installations.values()).filter((i) => i.workspaceId === workspaceId);
  }

  async findInstallationByExternalId(
    workspaceId: string,
    installationId: string,
  ): Promise<GithubInstallationRecord | null> {
    for (const inst of this.installations.values()) {
      if (inst.workspaceId === workspaceId && inst.installationId === installationId) {
        return inst;
      }
    }
    return null;
  }

  async upsertInstallation(
    input: UpsertGithubInstallationInput,
  ): Promise<GithubInstallationRecord> {
    const now = new Date();
    const existing = await this.findInstallationByExternalId(
      input.workspaceId,
      input.installationId,
    );
    if (existing) {
      existing.integrationId = input.integrationId;
      existing.accountLogin = input.accountLogin;
      existing.accountType = input.accountType;
      existing.targetId = input.targetId;
      existing.permissions = input.permissions;
      existing.status = input.status;
      existing.suspendedAt = input.suspendedAt;
      existing.revokedAt = null;
      if (input.encryptedToken !== undefined) existing.encryptedToken = input.encryptedToken;
      if (input.tokenExpiresAt !== undefined) existing.tokenExpiresAt = input.tokenExpiresAt;
      if (input.keyVersion !== undefined) existing.keyVersion = input.keyVersion;
      existing.updatedAt = now;
      return existing;
    }

    const record: GithubInstallationRecord = {
      id: this.nextId('inst'),
      workspaceId: input.workspaceId,
      integrationId: input.integrationId,
      installationId: input.installationId,
      accountLogin: input.accountLogin,
      accountType: input.accountType,
      targetId: input.targetId,
      permissions: input.permissions,
      status: input.status,
      encryptedToken: input.encryptedToken ?? null,
      tokenExpiresAt: input.tokenExpiresAt ?? null,
      keyVersion: input.keyVersion ?? null,
      suspendedAt: input.suspendedAt,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.installations.set(record.id, record);
    return record;
  }

  async disconnectInstallation(
    workspaceId: string,
    installationRecordId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const now = new Date();
    const effectiveRetention =
      retentionDeleteAfter ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const inst = this.installations.get(installationRecordId);
    if (inst && inst.workspaceId === workspaceId) {
      inst.status = 'DISCONNECTED';
      inst.encryptedToken = null;
      inst.tokenExpiresAt = null;
      inst.updatedAt = now;
    }
    for (const repo of this.repositories.values()) {
      if (repo.workspaceId === workspaceId && repo.installationId === installationRecordId) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = effectiveRetention;
        repo.updatedAt = now;
      }
    }
  }

  async disconnectAllInstallationsForIntegration(
    workspaceId: string,
    integrationId: string,
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const now = new Date();
    const effectiveRetention =
      retentionDeleteAfter ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    for (const inst of this.installations.values()) {
      if (inst.workspaceId === workspaceId && inst.integrationId === integrationId) {
        inst.status = 'DISCONNECTED';
        inst.encryptedToken = null;
        inst.tokenExpiresAt = null;
        inst.updatedAt = now;
      }
    }
    for (const repo of this.repositories.values()) {
      const inst = this.installations.get(repo.installationId);
      if (
        repo.workspaceId === workspaceId &&
        inst &&
        inst.workspaceId === workspaceId &&
        inst.integrationId === integrationId
      ) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = effectiveRetention;
        repo.updatedAt = now;
      }
    }
  }

  async disconnectAllInstallationsForWorkspace(
    workspaceId: string,
    retentionDeleteAfter?: Date,
  ): Promise<string[]> {
    const now = new Date();
    const effectiveRetention =
      retentionDeleteAfter ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const ids: string[] = [];
    for (const inst of this.installations.values()) {
      if (
        inst.workspaceId === workspaceId &&
        (inst.status === 'ACTIVE' || inst.status === 'SUSPENDED')
      ) {
        inst.status = 'DISCONNECTED';
        inst.encryptedToken = null;
        inst.tokenExpiresAt = null;
        inst.updatedAt = now;
        ids.push(inst.id);
      }
    }
    for (const repo of this.repositories.values()) {
      if (repo.workspaceId === workspaceId) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = effectiveRetention;
        repo.updatedAt = now;
      }
    }
    return ids;
  }

  async countRemainingActiveOrSuspendedInstallations(
    workspaceId: string,
    integrationId: string,
  ): Promise<number> {
    let count = 0;
    for (const inst of this.installations.values()) {
      if (
        inst.workspaceId === workspaceId &&
        inst.integrationId === integrationId &&
        (inst.status === 'ACTIVE' || inst.status === 'SUSPENDED')
      ) {
        count += 1;
      }
    }
    return count;
  }

  async upsertCatalogRepositories(input: UpsertCatalogRepositoriesInput): Promise<number> {
    const now = new Date();
    for (const remote of input.repositories) {
      let matched: StoredRepoRecord | undefined;
      for (const r of this.repositories.values()) {
        if (r.workspaceId === input.workspaceId && r.githubRepoId === remote.id) {
          matched = r;
          break;
        }
      }
      if (matched) {
        matched.installationId = input.installationRecordId;
        matched.owner = remote.owner;
        matched.name = remote.name;
        matched.fullName = remote.fullName;
        matched.defaultBranch = remote.defaultBranch;
        matched.isPrivate = remote.isPrivate;
        matched.updatedAt = now;
      } else {
        const repoId = this.nextId('repo');
        const created: StoredRepoRecord = {
          id: repoId,
          workspaceId: input.workspaceId,
          installationId: input.installationRecordId,
          githubRepoId: remote.id,
          owner: remote.owner,
          name: remote.name,
          fullName: remote.fullName,
          defaultBranch: remote.defaultBranch,
          isPrivate: remote.isPrivate,
          selected: false,
          selectedByUserId: null,
          selectedAt: null,
          deselectedAt: null,
          retentionDeleteAfter: null,
          lastKnownCommitSha: null,
          lastIndexedCommitSha: null,
          lastSyncedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        this.repositories.set(repoId, created);
        this.policies.set(repoId, {
          id: this.nextId('pol'),
          workspaceId: input.workspaceId,
          repositoryId: repoId,
          mode: 'manual',
          scheduleCron: null,
          autoSyncOnWebhook: false,
          updatedByUserId: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    return input.repositories.length;
  }

  private toRepoSummary(repo: StoredRepoRecord): GithubRepositorySummary {
    const policy = this.policies.get(repo.id);
    return {
      id: repo.id,
      workspaceId: repo.workspaceId,
      installationId: repo.installationId,
      githubRepoId: repo.githubRepoId,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      isPrivate: repo.isPrivate,
      selected: repo.selected,
      syncPolicyMode: policy?.mode ?? 'manual',
      scheduleCron: policy?.scheduleCron ?? null,
      autoSyncOnWebhook: policy?.autoSyncOnWebhook ?? false,
      selectedByUserId: repo.selectedByUserId,
      selectedAt: repo.selectedAt ? repo.selectedAt.toISOString() : null,
      deselectedAt: repo.deselectedAt ? repo.deselectedAt.toISOString() : null,
      retentionDeleteAfter: repo.retentionDeleteAfter
        ? repo.retentionDeleteAfter.toISOString()
        : null,
      lastKnownCommitSha: repo.lastKnownCommitSha,
      lastIndexedCommitSha: repo.lastIndexedCommitSha,
      lastSyncedAt: repo.lastSyncedAt ? repo.lastSyncedAt.toISOString() : null,
      createdAt: repo.createdAt.toISOString(),
      updatedAt: repo.updatedAt.toISOString(),
    };
  }

  async listRepositories(
    workspaceId: string,
    query: ListGithubRepositoriesQuery,
  ): Promise<PaginatedResponse<GithubRepositorySummary>> {
    let items = Array.from(this.repositories.values()).filter((r) => r.workspaceId === workspaceId);
    if (query.selectedOnly) {
      items = items.filter((r) => r.selected);
    }
    if (query.installationId) {
      items = items.filter((r) => {
        const inst = this.installations.get(r.installationId);
        return (
          r.installationId === query.installationId || inst?.installationId === query.installationId
        );
      });
    }
    if (query.search) {
      const needle = query.search.toLowerCase();
      items = items.filter(
        (r) => r.fullName.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle),
      );
    }
    items.sort(
      (a, b) => Number(b.selected) - Number(a.selected) || a.fullName.localeCompare(b.fullName),
    );
    const total = items.length;
    const start = (query.page - 1) * query.perPage;
    const paged = items.slice(start, start + query.perPage).map((r) => this.toRepoSummary(r));
    return {
      items: paged,
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.perPage),
    };
  }

  async countRepositories(workspaceId: string): Promise<{ total: number; selected: number }> {
    let total = 0;
    let selected = 0;
    for (const r of this.repositories.values()) {
      if (r.workspaceId === workspaceId) {
        total += 1;
        if (r.selected) selected += 1;
      }
    }
    return { total, selected };
  }

  async findRepositoryWithContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<GithubRepositoryWithContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    const inst = this.installations.get(repo.installationId);
    const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
    if (!inst || !integration) return null;
    return {
      repository: this.toRepoSummary(repo),
      installationStatus: inst.status,
      integrationStatus: integration.status,
    };
  }

  async updateRepositorySelection(
    input: UpdateRepositorySelectionRecordInput,
  ): Promise<GithubRepositorySummary | null> {
    const repo = this.repositories.get(input.repositoryId);
    if (!repo || repo.workspaceId !== input.workspaceId) return null;
    if (input.selected) {
      repo.selected = true;
      repo.selectedByUserId = input.actorUserId;
      repo.selectedAt = input.now;
      repo.deselectedAt = null;
      repo.retentionDeleteAfter = null;
    } else {
      repo.selected = false;
      repo.deselectedAt = input.now;
      repo.retentionDeleteAfter = input.retentionDeleteAfter;
    }
    repo.updatedAt = input.now;
    return this.toRepoSummary(repo);
  }

  async updateRepositorySyncPolicy(
    input: UpdateSyncPolicyRecordInput,
  ): Promise<RepositorySyncPolicySummary | null> {
    const repo = this.repositories.get(input.repositoryId);
    if (!repo || repo.workspaceId !== input.workspaceId) return null;
    const now = new Date();
    const existing = this.policies.get(repo.id);
    const policy: StoredPolicyRecord = existing ?? {
      id: this.nextId('pol'),
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      mode: input.mode,
      scheduleCron: input.scheduleCron,
      autoSyncOnWebhook: input.autoSyncOnWebhook,
      updatedByUserId: input.updatedByUserId,
      createdAt: now,
      updatedAt: now,
    };
    policy.mode = input.mode;
    policy.scheduleCron = input.scheduleCron;
    policy.autoSyncOnWebhook = input.autoSyncOnWebhook;
    policy.updatedByUserId = input.updatedByUserId;
    policy.updatedAt = now;
    this.policies.set(repo.id, policy);

    return {
      ...policy,
      createdAt: policy.createdAt.toISOString(),
      updatedAt: policy.updatedAt.toISOString(),
    };
  }

  async createWebhookDelivery(input: CreateWebhookDeliveryInput): Promise<{ id: string }> {
    if (this.webhookDeliveries.has(input.deliveryId)) {
      throw new ConflictException('Duplicate webhook delivery rejected');
    }
    const id = this.nextId('wh');
    this.webhookDeliveries.set(input.deliveryId, {
      id,
      deliveryId: input.deliveryId,
      eventType: input.eventType,
      status: input.status,
      reason: input.reason ?? null,
    });
    return { id };
  }

  async updateWebhookDeliveryStatus(
    deliveryId: string,
    status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
    reason?: string | null,
  ): Promise<void> {
    const row = this.webhookDeliveries.get(deliveryId);
    if (row) {
      row.status = status;
      row.reason = reason ?? null;
    }
  }

  async deleteWebhookDelivery(deliveryId: string): Promise<void> {
    this.webhookDeliveries.delete(deliveryId);
  }

  async findInstallationsByExternalId(
    installationId: string,
  ): Promise<WebhookInstallationRecord[]> {
    return Array.from(this.installations.values())
      .filter((i) => i.installationId === installationId)
      .map((i) => ({
        ...i,
        integrationStatus: this.integrations.get(i.integrationId)?.status ?? 'DISCONNECTED',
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
    const inst = this.installations.get(installationRecordId);
    if (!inst || inst.workspaceId !== workspaceId) return false;
    if (options?.allowedCurrentStatuses && !options.allowedCurrentStatuses.includes(inst.status)) {
      return false;
    }
    if (options?.requireActiveIntegration) {
      const integration = this.integrations.get(inst.integrationId);
      if (!integration || integration.status !== 'ACTIVE') {
        return false;
      }
    }
    inst.status = status;
    if (timestamps.suspendedAt !== undefined) inst.suspendedAt = timestamps.suspendedAt;
    if (timestamps.revokedAt !== undefined) inst.revokedAt = timestamps.revokedAt;
    if (clearToken) {
      inst.encryptedToken = null;
      inst.tokenExpiresAt = null;
    }
    inst.updatedAt = new Date();
    if (status === 'REVOKED') {
      const now = timestamps.revokedAt ?? new Date();
      const effectiveRetention =
        options?.retentionDeleteAfter ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      for (const repo of this.repositories.values()) {
        if (repo.workspaceId === workspaceId && repo.installationId === installationRecordId) {
          repo.selected = false;
          repo.deselectedAt = now;
          repo.retentionDeleteAfter = effectiveRetention;
          repo.updatedAt = now;
        }
      }
    }
    return true;
  }

  async deselectRepositoriesRemovedFromInstallation(
    workspaceId: string,
    installationRecordId: string,
    githubRepoIds: string[],
    now: Date,
    retentionDeleteAfter: Date,
  ): Promise<string[]> {
    const affected: string[] = [];
    for (const repo of this.repositories.values()) {
      if (
        repo.workspaceId === workspaceId &&
        repo.installationId === installationRecordId &&
        githubRepoIds.includes(repo.githubRepoId) &&
        repo.selected === true
      ) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = retentionDeleteAfter;
        repo.updatedAt = now;
        affected.push(repo.id);
      }
    }
    return affected;
  }

  async findEligibleRepositoriesForWebhookPush(
    githubRepoId: string,
  ): Promise<WebhookEligibleRepository[]> {
    const out: WebhookEligibleRepository[] = [];
    for (const repo of this.repositories.values()) {
      if (repo.githubRepoId !== githubRepoId || !repo.selected) continue;
      const inst = this.installations.get(repo.installationId);
      const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
      const policy = this.policies.get(repo.id);
      if (
        inst &&
        integration &&
        inst.status === 'ACTIVE' &&
        integration.status === 'ACTIVE' &&
        policy?.mode === 'webhook'
      ) {
        out.push({
          id: repo.id,
          workspaceId: repo.workspaceId,
          installationRecordId: inst.id,
          installationExternalId: inst.installationId,
          githubRepoId: repo.githubRepoId,
          fullName: repo.fullName,
          defaultBranch: repo.defaultBranch,
        });
      }
    }
    return out;
  }

  async updateRepositoryLastKnownCommit(
    workspaceId: string,
    repositoryId: string,
    commitSha: string,
  ): Promise<void> {
    const repo = this.repositories.get(repositoryId);
    if (repo && repo.workspaceId === workspaceId) {
      repo.lastKnownCommitSha = commitSha;
    }
  }
}

class FakeGithubClient implements GithubClientPort {
  userByCode = new Map<string, { profile: GithubUserProfile; installationIds: string[] }>();
  installations = new Map<string, GithubUserInstallationInfo>();
  reposByInstallation = new Map<string, GithubRemoteRepository[]>();
  revokedTokens: string[] = [];
  oauthExchanges: Array<{ code: string; redirectUri?: string }> = [];
  installationTokenCalls: string[] = [];
  branchHeadCommits = new Map<string, string>();

  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    return `https://github.com/login/oauth/authorize?client_id=fake-client&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
  }
  async exchangeOAuthCode(code: string, redirectUri?: string): Promise<GithubOAuthTokenResponse> {
    this.oauthExchanges.push({ code, redirectUri });
    return {
      accessToken: `gho_token_for_${code}`,
      refreshToken: `${'ghr_'}refresh_for_${code}`,
      expiresIn: 28800,
      refreshTokenExpiresIn: 15552000,
      scopes: ['read:user'],
    };
  }
  async getAuthenticatedUser(accessToken: string): Promise<GithubUserProfile> {
    const code = accessToken.replace('gho_token_for_', '');
    return this.userByCode.get(code)?.profile ?? { id: '9001', login: 'octocat' };
  }
  async listUserInstallations(accessToken: string): Promise<GithubUserInstallationInfo[]> {
    const code = accessToken.replace('gho_token_for_', '');
    const allowedIds = this.userByCode.get(code)?.installationIds ?? [];
    return allowedIds
      .map((id) => this.installations.get(id))
      .filter((x): x is GithubUserInstallationInfo => Boolean(x));
  }
  createAppJwt(): string {
    return 'fake.app.jwt';
  }
  async getInstallation(installationId: string): Promise<GithubUserInstallationInfo> {
    const inst = this.installations.get(installationId);
    if (!inst) throw new Error(`Unknown installation ${installationId}`);
    return inst;
  }
  async createInstallationAccessToken(
    installationId: string,
  ): Promise<GithubInstallationTokenResponse> {
    this.installationTokenCalls.push(installationId);
    const inst = this.installations.get(installationId);
    if (inst?.suspendedAt) {
      throw new GithubAuthError('GitHub App installation is suspended (403)');
    }
    return {
      token: `${'ghs_'}install_token_${installationId}`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      permissions: { contents: 'read' },
    };
  }
  async listInstallationRepositories(
    installationToken: string,
    page = 1,
    perPage = 100,
  ): Promise<GithubInstallationRepositoriesPage> {
    const installationId = installationToken.replace('ghs_' + 'install_token_', '');
    const all = this.reposByInstallation.get(installationId) ?? [];
    const start = (page - 1) * perPage;
    return {
      totalCount: all.length,
      repositories: all.slice(start, start + perPage),
    };
  }
  async getBranchHeadCommit(
    _installationToken: string,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string> {
    return (
      this.branchHeadCommits.get(`${owner}/${repo}:${branch}`) ??
      '1111111111111111111111111111111111111111'
    );
  }
  async revokeOAuthToken(accessToken: string): Promise<void> {
    this.revokedTokens.push(accessToken);
  }
}

class RecordingSyncLifecycleHook implements GithubSyncLifecycleHook {
  deselectedCalls: Array<{ workspaceId: string; repositoryId: string }> = [];
  disconnectedCalls: Array<{ workspaceId: string; installationId?: string }> = [];
  webhookPushCalls: WebhookPushEligibleEvent[] = [];
  throwNextWebhookPushError: Error | null = null;

  async onRepositoryDeselected(workspaceId: string, repositoryId: string): Promise<void> {
    this.deselectedCalls.push({ workspaceId, repositoryId });
  }
  async onIntegrationDisconnected(workspaceId: string, installationId?: string): Promise<void> {
    this.disconnectedCalls.push({ workspaceId, installationId });
  }
  async onWebhookPushEligible(event: WebhookPushEligibleEvent): Promise<void> {
    if (this.throwNextWebhookPushError) {
      const err = this.throwNextWebhookPushError;
      this.throwNextWebhookPushError = null;
      throw err;
    }
    this.webhookPushCalls.push(event);
  }
  reset(): void {
    this.deselectedCalls = [];
    this.disconnectedCalls = [];
    this.webhookPushCalls = [];
    this.throwNextWebhookPushError = null;
  }
}

const WEBHOOK_SECRET = 'whsec_test_secret_12345';
const ENCRYPTION_KEY = randomBytes(32).toString('base64');

const store = new InMemoryGithubAtlasStore();
const fakeGithubClient = new FakeGithubClient();
const recordingHook = new RecordingSyncLifecycleHook();

@Module({
  controllers: [AuthController, WorkspacesController, GithubController, GithubWebhookController],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig =>
        loadApiEnv({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          CORS_ORIGIN: 'http://localhost:3000',
          TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
          TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
          GITHUB_STATE_SECRET: 'test-oauth-state-secret-32-bytes-minimum',
          GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
          RETENTION_DAYS_AFTER_DESELECT: '7',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger =>
        createLogger({ service: 'api-github-policy-test', level: 'silent' }),
    },
    { provide: AUDIT_LOG_REPOSITORY, useValue: store },
    {
      provide: AuditService,
      inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
      useFactory: (repo: AuditLogRepository, logger: AtlasLogger) => new AuditService(repo, logger),
    },
    PasswordService,
    { provide: AUTH_REPOSITORY, useValue: store },
    AuthService,
    SessionGuard,
    { provide: WORKSPACES_REPOSITORY, useValue: store },
    RbacGuard,
    WorkspacesService,
    TokenEncryptionService,
    { provide: GITHUB_REPOSITORY_PORT, useValue: store },
    { provide: GITHUB_CLIENT_PORT, useValue: fakeGithubClient },
    { provide: GITHUB_SYNC_LIFECYCLE_HOOK, useValue: recordingHook },
    GithubService,
  ],
})
class GithubPolicyTestModule implements OnModuleDestroy {
  constructor(@Inject(API_LOGGER_TOKEN) private readonly _logger: AtlasLogger) {}
  onModuleDestroy(): void {}
}

async function apiRequest<T = unknown>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; setCookie: string | null }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const setCookieHeader = response.headers.get('set-cookie');
  const setCookie = setCookieHeader ? (setCookieHeader.split(';')[0] ?? null) : null;
  const text = await response.text();
  const data = (text ? JSON.parse(text) : undefined) as T;
  return { status: response.status, data, setCookie };
}

function signWebhookPayload(rawPayload: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(Buffer.from(rawPayload, 'utf8')).digest('hex')}`;
}

describe('Phase 3 GitHub Source Policy, Tenancy, Crypto & Webhooks', () => {
  let app: INestApplication;
  let baseUrl: string;

  let cookieA: string;
  let cookieB: string;
  let cookieAdminA: string;
  let cookieViewerA: string;
  let cookieDevA: string;

  let wsA: WorkspaceSummary;
  let wsB: WorkspaceSummary;

  beforeAll(async () => {
    app = await NestFactory.create(GithubPolicyTestModule, { logger: false, rawBody: true });
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const regA = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'owner-a@example.com', password: 'PasswordA123!', displayName: 'Owner A' },
    });
    cookieA = regA.setCookie!;

    const regB = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'owner-b@example.com', password: 'PasswordB123!', displayName: 'Owner B' },
    });
    cookieB = regB.setCookie!;

    const regViewer = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'viewer-a@example.com', password: 'PasswordV123!', displayName: 'Viewer A' },
    });
    cookieViewerA = regViewer.setCookie!;

    const regDev = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'dev-a@example.com', password: 'PasswordD123!', displayName: 'Dev A' },
    });
    cookieDevA = regDev.setCookie!;

    const regAdmin = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'admin-a@example.com', password: 'PasswordM123!', displayName: 'Admin A' },
    });
    cookieAdminA = regAdmin.setCookie!;

    wsA = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieA,
        body: { name: 'Alpha', slug: 'alpha' },
      })
    ).data;

    wsB = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieB,
        body: { name: 'Beta', slug: 'beta' },
      })
    ).data;

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'viewer-a@example.com', role: 'VIEWER' },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'dev-a@example.com', role: 'DEVELOPER' },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'admin-a@example.com', role: 'ADMIN' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.integrations.clear();
    store.installations.clear();
    store.repositories.clear();
    store.policies.clear();
    store.webhookDeliveries.clear();
    fakeGithubClient.userByCode.clear();
    fakeGithubClient.installations.clear();
    fakeGithubClient.reposByInstallation.clear();
    fakeGithubClient.revokedTokens = [];
    fakeGithubClient.oauthExchanges = [];
    fakeGithubClient.installationTokenCalls = [];
    recordingHook.reset();
  });

  async function connectAndLinkWorkspace(
    workspaceId: string,
    cookie: string,
    oauthCode: string,
    githubUser: GithubUserProfile,
    installation: GithubUserInstallationInfo,
    repos: GithubRemoteRepository[],
  ): Promise<{ integration: GithubIntegrationSummary; installation: GithubInstallationSummary }> {
    fakeGithubClient.userByCode.set(oauthCode, {
      profile: githubUser,
      installationIds: [installation.installationId],
    });
    fakeGithubClient.installations.set(installation.installationId, installation);
    fakeGithubClient.reposByInstallation.set(installation.installationId, repos);

    const startRes = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${workspaceId}/github/oauth/start`,
      {
        method: 'POST',
        cookie,
        body: { redirectUri: `http://localhost:3000/workspaces/${workspaceId}/github` },
      },
    );
    expect(startRes.status).toBe(200);

    const cbRes = await apiRequest<GithubIntegrationSummary>(
      baseUrl,
      `/workspaces/${workspaceId}/github/oauth/callback`,
      {
        method: 'POST',
        cookie,
        body: {
          code: oauthCode,
          state: startRes.data.state,
          redirectUri: `http://localhost:3000/workspaces/${workspaceId}/github`,
        },
      },
    );
    expect(cbRes.status).toBe(200);

    const linkRes = await apiRequest<GithubInstallationSummary>(
      baseUrl,
      `/workspaces/${workspaceId}/github/installations`,
      {
        method: 'POST',
        cookie,
        body: { installationId: installation.installationId },
      },
    );
    expect(linkRes.status).toBe(201);
    return { integration: cbRes.data, installation: linkRes.data };
  }

  it('rejects untrusted OAuth redirectUri and tampered/cross-tenant/cross-user state', async () => {
    const evilUrls = [
      'https://evil.example.com/workspaces/alpha/github',
      'http://localhost:3000/login',
      'http://localhost:3000/workspaces/../evil',
      'http://attacker@localhost:3000/workspaces/alpha/github',
    ];
    for (const redirectUri of evilUrls) {
      const res = await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/start`, {
        method: 'POST',
        cookie: cookieA,
        body: { redirectUri },
      });
      expect(res.status).toBe(400);
    }

    const startA = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/start`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(startA.status).toBe(200);

    const tampered = `${startA.data.state}x`;
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/callback`, {
          method: 'POST',
          cookie: cookieA,
          body: { code: 'code_1', state: tampered },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/oauth/callback`, {
          method: 'POST',
          cookie: cookieB,
          body: { code: 'code_1', state: startA.data.state },
        })
      ).status,
    ).toBe(400);
  });

  it('enforces installation ownership, defaults repos to unselected/manual, and preserves selection on refresh', async () => {
    fakeGithubClient.userByCode.set('code_a', {
      profile: { id: '101', login: 'alice' },
      installationIds: ['5001'],
    });
    fakeGithubClient.installations.set('5001', {
      installationId: '5001',
      accountLogin: 'alice-org',
      accountType: 'Organization',
      targetId: '7001',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    fakeGithubClient.installations.set('9999', {
      installationId: '9999',
      accountLogin: 'stranger-org',
      accountType: 'Organization',
      targetId: '7999',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    fakeGithubClient.reposByInstallation.set('5001', [
      {
        id: '10001',
        owner: 'alice-org',
        name: 'core-api',
        fullName: 'alice-org/core-api',
        defaultBranch: 'main',
        isPrivate: true,
      },
      {
        id: '10002',
        owner: 'alice-org',
        name: 'web-app',
        fullName: 'alice-org/web-app',
        defaultBranch: 'main',
        isPrivate: false,
      },
    ]);

    const startRes = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/start`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    const cbRes = await apiRequest<GithubIntegrationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/callback`,
      { method: 'POST', cookie: cookieA, body: { code: 'code_a', state: startRes.data.state } },
    );
    expect(cbRes.status).toBe(200);
    expect(JSON.stringify(cbRes.data)).not.toContain('gho_' + 'token_for_code_a');
    const storedInt = Array.from(store.integrations.values())[0]!;
    expect(storedInt.encryptedAccessToken?.startsWith('enc:v1:v1:')).toBe(true);
    expect(JSON.stringify(store.auditLogs)).not.toContain('gho_' + 'token_for_code_a');

    const unownedLink = await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/installations`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: '9999' },
    });
    expect(unownedLink.status).toBe(403);

    const ownedLink = await apiRequest<GithubInstallationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/installations`,
      { method: 'POST', cookie: cookieA, body: { installationId: '5001' } },
    );
    expect(ownedLink.status).toBe(201);

    const listRes = await apiRequest<PaginatedResponse<GithubRepositorySummary>>(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories`,
      { cookie: cookieA },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.total).toBe(2);
    expect(
      listRes.data.items.every((r) => r.selected === false && r.syncPolicyMode === 'manual'),
    ).toBe(true);

    const targetRepo = listRes.data.items.find((r) => r.name === 'core-api')!;
    const selectRes = await apiRequest<GithubRepositorySummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${targetRepo.id}/selection`,
      { method: 'PATCH', cookie: cookieDevA, body: { selected: true } },
    );
    expect(selectRes.status).toBe(200);
    expect(selectRes.data.selected).toBe(true);
    expect(selectRes.data.retentionDeleteAfter).toBeNull();

    const policyRes = await apiRequest<RepositorySyncPolicySummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${targetRepo.id}/sync-policy`,
      { method: 'PATCH', cookie: cookieDevA, body: { mode: 'webhook' } },
    );
    expect(policyRes.status).toBe(200);
    expect(policyRes.data.autoSyncOnWebhook).toBe(true);

    fakeGithubClient.reposByInstallation.get('5001')!.push({
      id: '10003',
      owner: 'alice-org',
      name: 'docs',
      fullName: 'alice-org/docs',
      defaultBranch: 'main',
      isPrivate: true,
    });

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories?refresh=true`, {
          cookie: cookieViewerA,
        })
      ).status,
    ).toBe(403);

    const refreshRes = await apiRequest<PaginatedResponse<GithubRepositorySummary>>(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories?refresh=true`,
      { cookie: cookieDevA },
    );
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.data.total).toBe(3);
    const refreshedCore = refreshRes.data.items.find((r) => r.id === targetRepo.id)!;
    expect(refreshedCore.selected).toBe(true);
    expect(refreshedCore.syncPolicyMode).toBe('webhook');
    const refreshedDocs = refreshRes.data.items.find((r) => r.name === 'docs')!;
    expect(refreshedDocs.selected).toBe(false);
    expect(refreshedDocs.syncPolicyMode).toBe('manual');

    const deselectRes = await apiRequest<GithubRepositorySummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${targetRepo.id}/selection`,
      { method: 'PATCH', cookie: cookieDevA, body: { selected: false } },
    );
    expect(deselectRes.status).toBe(200);
    expect(deselectRes.data.selected).toBe(false);
    expect(deselectRes.data.retentionDeleteAfter).not.toBeNull();
    expect(recordingHook.deselectedCalls).toEqual([
      { workspaceId: wsA.id, repositoryId: targetRepo.id },
    ]);
  });

  it('enforces tenant isolation and RBAC across workspaces and repository IDs', async () => {
    await connectAndLinkWorkspace(
      wsB.id,
      cookieB,
      'code_b',
      { id: '202', login: 'bob' },
      {
        installationId: '6001',
        accountLogin: 'bob-org',
        accountType: 'Organization',
        targetId: '8001',
        permissions: { contents: 'read' },
        suspendedAt: null,
      },
      [
        {
          id: '20001',
          owner: 'bob-org',
          name: 'secret-repo',
          fullName: 'bob-org/secret-repo',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    const reposB = (
      await apiRequest<PaginatedResponse<GithubRepositorySummary>>(
        baseUrl,
        `/workspaces/${wsB.id}/github/repositories`,
        { cookie: cookieB },
      )
    ).data.items;
    const repoB = reposB[0]!;

    expect((await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/status`)).status).toBe(401);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/status`, { cookie: cookieA }))
        .status,
    ).toBe(403);
    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/repositories`, { cookie: cookieA }))
        .status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/disconnect`, {
          method: 'POST',
          cookie: cookieA,
          body: {},
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(
          baseUrl,
          `/workspaces/${wsA.id}/github/repositories/${repoB.id}/selection`,
          { method: 'PATCH', cookie: cookieA, body: { selected: true } },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiRequest(
          baseUrl,
          `/workspaces/${wsA.id}/github/repositories/${repoB.id}/sync-policy`,
          { method: 'PATCH', cookie: cookieA, body: { mode: 'webhook' } },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/start`, {
          method: 'POST',
          cookie: cookieViewerA,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/start`, {
          method: 'POST',
          cookie: cookieDevA,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
          method: 'POST',
          cookie: cookieDevA,
          body: {},
        })
      ).status,
    ).toBe(403);
  });

  it('handles single-installation vs full disconnect, wiping tokens and halting syncs', async () => {
    const inst1: GithubUserInstallationInfo = {
      installationId: '7001',
      accountLogin: 'org-one',
      accountType: 'Organization',
      targetId: '7001',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };
    const inst2: GithubUserInstallationInfo = {
      installationId: '7002',
      accountLogin: 'org-two',
      accountType: 'Organization',
      targetId: '7002',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };

    const { installation: linked1 } = await connectAndLinkWorkspace(
      wsA.id,
      cookieA,
      'code_multi',
      { id: '303', login: 'alice' },
      inst1,
      [
        {
          id: '30001',
          owner: 'org-one',
          name: 'repo-one',
          fullName: 'org-one/repo-one',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    fakeGithubClient.userByCode.get('code_multi')!.installationIds.push('7002');
    fakeGithubClient.installations.set('7002', inst2);
    fakeGithubClient.reposByInstallation.set('7002', [
      {
        id: '30002',
        owner: 'org-two',
        name: 'repo-two',
        fullName: 'org-two/repo-two',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const linked2Res = await apiRequest<GithubInstallationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/installations`,
      { method: 'POST', cookie: cookieA, body: { installationId: '7002' } },
    );
    expect(linked2Res.status).toBe(201);

    const singleDisc = await apiRequest<GithubStatusResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/disconnect`,
      { method: 'POST', cookie: cookieA, body: { installationId: linked1.installationId } },
    );
    expect(singleDisc.status).toBe(200);
    expect(singleDisc.data.connected).toBe(true);
    expect(store.installations.get(linked1.id)!.status).toBe('DISCONNECTED');
    expect(store.installations.get(linked1.id)!.encryptedToken).toBeNull();
    expect(store.installations.get(linked2Res.data.id)!.status).toBe('ACTIVE');
    expect(fakeGithubClient.revokedTokens).toEqual([]);
    expect(recordingHook.disconnectedCalls).toEqual([
      { workspaceId: wsA.id, installationId: linked1.id },
    ]);

    const repoOne = Array.from(store.repositories.values()).find((r) => r.name === 'repo-one')!;
    const selectDisconnectedRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${repoOne.id}/selection`,
      { method: 'PATCH', cookie: cookieA, body: { selected: true } },
    );
    expect(selectDisconnectedRes.status).toBe(409);

    const fullDisc = await apiRequest<GithubStatusResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/disconnect`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(fullDisc.status).toBe(200);
    expect(fullDisc.data.connected).toBe(false);
    expect(fullDisc.data.integration?.status).toBe('DISCONNECTED');

    const storedInt = Array.from(store.integrations.values())[0]!;
    expect(storedInt.encryptedAccessToken).toBeNull();
    expect(storedInt.encryptedRefreshToken).toBeNull();
    expect(store.installations.get(linked2Res.data.id)!.status).toBe('DISCONNECTED');
    expect(store.installations.get(linked2Res.data.id)!.encryptedToken).toBeNull();
    expect(fakeGithubClient.revokedTokens).toEqual(['gho_' + 'token_for_code_multi']);
    expect(recordingHook.disconnectedCalls).toContainEqual({
      workspaceId: wsA.id,
      installationId: undefined,
    });
  });

  it('verifies webhook HMAC signatures, enforces atomic replay protection, ignores unselected/revoked events, and fans out multi-workspace pushes', async () => {
    const sharedRepo: GithubRemoteRepository = {
      id: '88888',
      owner: 'shared-org',
      name: 'monorepo',
      fullName: 'shared-org/monorepo',
      defaultBranch: 'main',
      isPrivate: true,
    };
    const sharedInstallation: GithubUserInstallationInfo = {
      installationId: '8800',
      accountLogin: 'shared-org',
      accountType: 'Organization',
      targetId: '8800',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };

    await connectAndLinkWorkspace(
      wsA.id,
      cookieA,
      'code_shared_a',
      { id: '401', login: 'alice' },
      sharedInstallation,
      [sharedRepo],
    );
    await connectAndLinkWorkspace(
      wsB.id,
      cookieB,
      'code_shared_b',
      { id: '402', login: 'bob' },
      sharedInstallation,
      [sharedRepo],
    );

    const repoA = Array.from(store.repositories.values()).find((r) => r.workspaceId === wsA.id)!;
    const repoB = Array.from(store.repositories.values()).find((r) => r.workspaceId === wsB.id)!;

    const pushCommitSha = 'abc123def4560000000000000000000000000000';
    const pushPayload = JSON.stringify({
      ref: 'refs/heads/main',
      after: pushCommitSha,
      repository: { id: 88888, full_name: 'shared-org/monorepo' },
      installation: { id: 8800 },
    });

    const badSigRes = await apiRequest(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload,
      headers: {
        'x-github-delivery': 'deliv-bad-sig',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload, 'wrong-secret'),
      },
    });
    expect(badSigRes.status).toBe(401);
    expect(store.webhookDeliveries.size).toBe(0);

    const ignoredPush = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload,
      headers: {
        'x-github-delivery': 'deliv-ignored-1',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload),
      },
    });
    expect(ignoredPush.status).toBe(202);
    expect(ignoredPush.data.status).toBe('ignored');
    expect(recordingHook.webhookPushCalls).toHaveLength(0);

    const replayRes = await apiRequest(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload,
      headers: {
        'x-github-delivery': 'deliv-ignored-1',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload),
      },
    });
    expect(replayRes.status).toBe(409);

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: true },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA.id}/sync-policy`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { mode: 'webhook' },
    });

    await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/repositories/${repoB.id}/selection`, {
      method: 'PATCH',
      cookie: cookieB,
      body: { selected: true },
    });
    await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/repositories/${repoB.id}/sync-policy`, {
      method: 'PATCH',
      cookie: cookieB,
      body: { mode: 'webhook' },
    });

    const multiPush = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload,
      headers: {
        'x-github-delivery': 'deliv-multi-push',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload),
      },
    });
    expect(multiPush.status).toBe(200);
    expect(multiPush.data.status).toBe('processed');
    expect(multiPush.data.affectedWorkspaces).toBe(2);
    expect(recordingHook.webhookPushCalls).toHaveLength(2);
    expect(recordingHook.webhookPushCalls.map((c) => c.workspaceId).sort()).toEqual(
      [wsA.id, wsB.id].sort(),
    );
    expect(store.repositories.get(repoA.id)!.lastKnownCommitSha).toBe(pushCommitSha);
    expect(store.repositories.get(repoB.id)!.lastKnownCommitSha).toBe(pushCommitSha);

    const removedPayload = JSON.stringify({
      action: 'removed',
      installation: { id: 8800 },
      repositories_removed: [{ id: 88888 }],
    });
    const removedRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: removedPayload,
      headers: {
        'x-github-delivery': 'deliv-removed-1',
        'x-github-event': 'installation_repositories',
        'x-hub-signature-256': signWebhookPayload(removedPayload),
      },
    });
    expect(removedRes.status).toBe(200);
    expect(removedRes.data.affectedWorkspaces).toBe(2);
    expect(store.repositories.get(repoA.id)!.selected).toBe(false);
    expect(store.repositories.get(repoB.id)!.selected).toBe(false);
    expect(recordingHook.deselectedCalls).toHaveLength(2);

    const deletedPayload = JSON.stringify({
      action: 'deleted',
      installation: { id: 8800 },
    });
    const deletedRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: deletedPayload,
      headers: {
        'x-github-delivery': 'deliv-deleted-1',
        'x-github-event': 'installation',
        'x-hub-signature-256': signWebhookPayload(deletedPayload),
      },
    });
    expect(deletedRes.status).toBe(200);
    expect(deletedRes.data.affectedWorkspaces).toBe(2);
    for (const inst of store.installations.values()) {
      expect(inst.status).toBe('REVOKED');
      expect(inst.encryptedToken).toBeNull();
    }
  });

  it('Gate 2 regression: strict redirectUri matching, CORS fallback parity on callback, and same-workspace cross-user state rejection', async () => {
    const evilRedirectUris = [
      `http://localhost.evil.com:3000/workspaces/${wsA.id}/github`,
      `http://localhost:3000/workspaces/${wsB.id}/github`,
      `http://localhost:3000/workspaces/${wsA.id}/github?next=https://evil.example.com`,
      `http://localhost:3000/workspaces/${wsA.id}/github#fragment`,
      `http://localhost:3000/workspaces/${wsA.id}/github?`,
      `http://localhost:3000/workspaces/${wsA.id}/github/extra`,
    ];
    for (const redirectUri of evilRedirectUris) {
      const startRejected = await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/start`, {
        method: 'POST',
        cookie: cookieA,
        body: { redirectUri },
      });
      expect(startRejected.status).toBe(400);
    }

    fakeGithubClient.userByCode.set('code_fallback', {
      profile: { id: '501', login: 'fallback-user' },
      installationIds: [],
    });
    const startDefault = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/start`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(startDefault.status).toBe(200);
    const expectedRedirect = `http://localhost:3000/workspaces/${encodeURIComponent(wsA.id)}/github`;
    expect(new URL(startDefault.data.authorizeUrl).searchParams.get('redirect_uri')).toBe(
      expectedRedirect,
    );

    const crossUserCallback = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/callback`,
      {
        method: 'POST',
        cookie: cookieAdminA,
        body: { code: 'code_fallback', state: startDefault.data.state },
      },
    );
    expect(crossUserCallback.status).toBe(400);

    const validCallback = await apiRequest<GithubIntegrationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/callback`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { code: 'code_fallback', state: startDefault.data.state },
      },
    );
    expect(validCallback.status).toBe(200);
    expect(fakeGithubClient.oauthExchanges).toEqual([
      { code: 'code_fallback', redirectUri: expectedRedirect },
    ]);
  });

  it('Gate 2 regression: installation unsuspend/suspend never revives DISCONNECTED/REVOKED or inactive-integration installations, and refresh checks integration status', async () => {
    const sharedRepo: GithubRemoteRepository = {
      id: '91001',
      owner: 'guard-org',
      name: 'guarded-repo',
      fullName: 'guard-org/guarded-repo',
      defaultBranch: 'main',
      isPrivate: true,
    };
    const instInfo: GithubUserInstallationInfo = {
      installationId: '9100',
      accountLogin: 'guard-org',
      accountType: 'Organization',
      targetId: '9100',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };

    const { installation: instA } = await connectAndLinkWorkspace(
      wsA.id,
      cookieA,
      'code_guard_a',
      { id: '601', login: 'alice-guard' },
      instInfo,
      [sharedRepo],
    );

    const secondInstInfo: GithubUserInstallationInfo = {
      installationId: '9101',
      accountLogin: 'guard-org-2',
      accountType: 'Organization',
      targetId: '9101',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };
    fakeGithubClient.userByCode.get('code_guard_a')!.installationIds.push('9101');
    fakeGithubClient.installations.set('9101', secondInstInfo);
    fakeGithubClient.reposByInstallation.set('9101', []);
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/installations`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: '9101' },
    });

    const repoA = Array.from(store.repositories.values()).find(
      (r) => r.workspaceId === wsA.id && r.githubRepoId === '91001',
    )!;
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: true },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA.id}/sync-policy`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { mode: 'webhook' },
    });

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: instA.installationId },
    });
    expect(store.installations.get(instA.id)!.status).toBe('DISCONNECTED');

    const idorDisc = await apiRequest(baseUrl, `/workspaces/${wsB.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieB,
      body: { installationId: instA.installationId },
    });
    expect(idorDisc.status).toBe(404);

    const unsuspendPayload = JSON.stringify({
      action: 'unsuspend',
      installation: { id: 9100 },
    });
    const unsuspendDisconnected = await apiRequest<WebhookProcessResult>(
      baseUrl,
      '/webhooks/github',
      {
        method: 'POST',
        rawBody: unsuspendPayload,
        headers: {
          'x-github-delivery': 'deliv-unsuspend-disconnected',
          'x-github-event': 'installation',
          'x-hub-signature-256': signWebhookPayload(unsuspendPayload),
        },
      },
    );
    expect(unsuspendDisconnected.status).toBe(202);
    expect(unsuspendDisconnected.data.status).toBe('ignored');
    expect(store.installations.get(instA.id)!.status).toBe('DISCONNECTED');

    const suspendPayload = JSON.stringify({
      action: 'suspend',
      installation: { id: 9100 },
    });
    const suspendDisconnected = await apiRequest<WebhookProcessResult>(
      baseUrl,
      '/webhooks/github',
      {
        method: 'POST',
        rawBody: suspendPayload,
        headers: {
          'x-github-delivery': 'deliv-suspend-disconnected',
          'x-github-event': 'installation',
          'x-hub-signature-256': signWebhookPayload(suspendPayload),
        },
      },
    );
    expect(suspendDisconnected.status).toBe(202);
    expect(suspendDisconnected.data.status).toBe('ignored');
    expect(store.installations.get(instA.id)!.status).toBe('DISCONNECTED');

    const addedPayload = JSON.stringify({
      action: 'added',
      installation: { id: 9100 },
      repositories_added: [{ id: 91099, full_name: 'guard-org/sneaky-repo', private: true }],
    });
    const addedDisconnected = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: addedPayload,
      headers: {
        'x-github-delivery': 'deliv-added-disconnected',
        'x-github-event': 'installation_repositories',
        'x-hub-signature-256': signWebhookPayload(addedPayload),
      },
    });
    expect(addedDisconnected.status).toBe(202);
    expect(Array.from(store.repositories.values()).some((r) => r.githubRepoId === '91099')).toBe(
      false,
    );

    const suspendSecondPayload = JSON.stringify({
      action: 'suspend',
      installation: { id: 9101 },
    });
    const suspendSecond = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: suspendSecondPayload,
      headers: {
        'x-github-delivery': 'deliv-suspend-9101',
        'x-github-event': 'installation',
        'x-hub-signature-256': signWebhookPayload(suspendSecondPayload),
      },
    });
    expect(suspendSecond.status).toBe(200);
    const inst9101 = Array.from(store.installations.values()).find(
      (i) => i.installationId === '9101',
    )!;
    expect(inst9101.status).toBe('SUSPENDED');

    const unsuspendSecondPayload = JSON.stringify({
      action: 'unsuspend',
      installation: { id: 9101 },
    });
    const unsuspendSecond = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: unsuspendSecondPayload,
      headers: {
        'x-github-delivery': 'deliv-unsuspend-9101',
        'x-github-event': 'installation',
        'x-hub-signature-256': signWebhookPayload(unsuspendSecondPayload),
      },
    });
    expect(unsuspendSecond.status).toBe(200);
    expect(inst9101.status).toBe('ACTIVE');

    const intA = Array.from(store.integrations.values()).find((i) => i.workspaceId === wsA.id)!;
    intA.status = 'DISCONNECTED';
    inst9101.status = 'SUSPENDED';

    const unsuspendInactiveInt = await apiRequest<WebhookProcessResult>(
      baseUrl,
      '/webhooks/github',
      {
        method: 'POST',
        rawBody: unsuspendSecondPayload,
        headers: {
          'x-github-delivery': 'deliv-unsuspend-inactive-int',
          'x-github-event': 'installation',
          'x-hub-signature-256': signWebhookPayload(unsuspendSecondPayload),
        },
      },
    );
    expect(unsuspendInactiveInt.status).toBe(202);
    expect(inst9101.status).toBe('SUSPENDED');

    inst9101.status = 'ACTIVE';
    fakeGithubClient.installationTokenCalls = [];
    const refreshRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories?refresh=true`,
      { cookie: cookieA },
    );
    expect(refreshRes.status).toBe(200);
    expect(fakeGithubClient.installationTokenCalls).toEqual([]);

    inst9101.status = 'REVOKED';
    const suspendRevoked = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: suspendSecondPayload,
      headers: {
        'x-github-delivery': 'deliv-suspend-revoked',
        'x-github-event': 'installation',
        'x-hub-signature-256': signWebhookPayload(suspendSecondPayload),
      },
    });
    expect(suspendRevoked.status).toBe(202);
    expect(inst9101.status).toBe('REVOKED');

    const unsuspendRevoked = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: unsuspendSecondPayload,
      headers: {
        'x-github-delivery': 'deliv-unsuspend-revoked',
        'x-github-event': 'installation',
        'x-hub-signature-256': signWebhookPayload(unsuspendSecondPayload),
      },
    });
    expect(unsuspendRevoked.status).toBe(202);
    expect(inst9101.status).toBe('REVOKED');
  });

  it('Gate 2 regression: multi-account OAuth reconnect wipes prior integration & installations and full disconnect cleans everything', async () => {
    const { integration: int1, installation: inst1 } = await connectAndLinkWorkspace(
      wsA.id,
      cookieA,
      'code_alice_switch',
      { id: '701', login: 'alice-one' },
      {
        installationId: '7100',
        accountLogin: 'alice-org',
        accountType: 'Organization',
        targetId: '7100',
        permissions: { contents: 'read' },
        suspendedAt: null,
      },
      [
        {
          id: '71001',
          owner: 'alice-org',
          name: 'alice-repo',
          fullName: 'alice-org/alice-repo',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    expect(store.installations.get(inst1.id)!.status).toBe('ACTIVE');
    expect(store.installations.get(inst1.id)!.encryptedToken).not.toBeNull();
    recordingHook.reset();

    fakeGithubClient.userByCode.set('code_bob_switch', {
      profile: { id: '702', login: 'bob-two' },
      installationIds: ['7200'],
    });
    fakeGithubClient.installations.set('7200', {
      installationId: '7200',
      accountLogin: 'bob-org',
      accountType: 'Organization',
      targetId: '7200',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    fakeGithubClient.reposByInstallation.set('7200', []);

    const startBob = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/start`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    const cbBob = await apiRequest<GithubIntegrationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/callback`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { code: 'code_bob_switch', state: startBob.data.state },
      },
    );
    expect(cbBob.status).toBe(200);
    expect(cbBob.data.providerAccountId).toBe('702');

    const storedInt1 = store.integrations.get(int1.id)!;
    expect(storedInt1.status).toBe('DISCONNECTED');
    expect(storedInt1.encryptedAccessToken).toBeNull();
    expect(storedInt1.encryptedRefreshToken).toBeNull();
    expect(storedInt1.tokenExpiresAt).toBeNull();

    const storedInst1 = store.installations.get(inst1.id)!;
    expect(storedInst1.status).toBe('DISCONNECTED');
    expect(storedInst1.encryptedToken).toBeNull();
    expect(storedInst1.tokenExpiresAt).toBeNull();
    expect(recordingHook.disconnectedCalls).toContainEqual({
      workspaceId: wsA.id,
      installationId: inst1.id,
    });
    expect(fakeGithubClient.revokedTokens).toContain('gho_' + 'token_for_code_alice_switch');

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/installations`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: '7200' },
    });
    storedInst1.status = 'ACTIVE';

    const fullDisc = await apiRequest<GithubStatusResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/disconnect`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(fullDisc.status).toBe(200);
    expect(fullDisc.data.connected).toBe(false);
    for (const integration of store.integrations.values()) {
      if (integration.workspaceId === wsA.id) {
        expect(integration.status).toBe('DISCONNECTED');
        expect(integration.encryptedAccessToken).toBeNull();
      }
    }
    for (const inst of store.installations.values()) {
      if (inst.workspaceId === wsA.id) {
        expect(inst.status).toBe('DISCONNECTED');
        expect(inst.encryptedToken).toBeNull();
      }
    }
  });

  it('Gate 2 regression: suspended linkInstallation avoids 502, tag push ignored, empty-body bad signature returns 401, removed skips null id & already-deselected, and transient webhook failure allows retry', async () => {
    fakeGithubClient.userByCode.set('code_susp', {
      profile: { id: '801', login: 'susp-user' },
      installationIds: ['8100', '8101'],
    });
    fakeGithubClient.installations.set('8100', {
      installationId: '8100',
      accountLogin: 'suspended-org',
      accountType: 'Organization',
      targetId: '8100',
      permissions: { contents: 'read' },
      suspendedAt: '2026-12-01T00:00:00.000Z',
    });
    fakeGithubClient.installations.set('8101', {
      installationId: '8101',
      accountLogin: 'active-org',
      accountType: 'Organization',
      targetId: '8101',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    fakeGithubClient.reposByInstallation.set('8101', [
      {
        id: '81001',
        owner: 'active-org',
        name: 'active-repo',
        fullName: 'active-org/active-repo',
        defaultBranch: 'main',
        isPrivate: true,
      },
      {
        id: '81002',
        owner: 'active-org',
        name: 'already-deselected',
        fullName: 'active-org/already-deselected',
        defaultBranch: 'main',
        isPrivate: false,
      },
    ]);

    const startRes = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/github/oauth/start`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/oauth/callback`, {
      method: 'POST',
      cookie: cookieA,
      body: { code: 'code_susp', state: startRes.data.state },
    });

    const linkSuspendedRes = await apiRequest<GithubInstallationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/github/installations`,
      { method: 'POST', cookie: cookieA, body: { installationId: '8100' } },
    );
    expect(linkSuspendedRes.status).toBe(201);
    expect(linkSuspendedRes.data.status).toBe('SUSPENDED');
    expect(fakeGithubClient.installationTokenCalls).not.toContain('8100');

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/installations`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: '8101' },
    });
    const activeRepo = Array.from(store.repositories.values()).find(
      (r) => r.githubRepoId === '81001',
    )!;
    const alreadyDeselectedRepo = Array.from(store.repositories.values()).find(
      (r) => r.githubRepoId === '81002',
    )!;
    const originalDeselectedAt = new Date('2026-11-01T00:00:00.000Z');
    const originalRetentionAfter = new Date('2026-11-08T00:00:00.000Z');
    alreadyDeselectedRepo.deselectedAt = originalDeselectedAt;
    alreadyDeselectedRepo.retentionDeleteAfter = originalRetentionAfter;

    await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${activeRepo.id}/selection`,
      {
        method: 'PATCH',
        cookie: cookieA,
        body: { selected: true },
      },
    );
    await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${activeRepo.id}/sync-policy`,
      { method: 'PATCH', cookie: cookieA, body: { mode: 'webhook' } },
    );

    const tagPushPayload = JSON.stringify({
      ref: 'refs/tags/v1.0.0',
      after: 'tagsha999',
      repository: { id: 81001, full_name: 'active-org/active-repo' },
      installation: { id: 8101 },
    });
    const tagPushRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: tagPushPayload,
      headers: {
        'x-github-delivery': 'deliv-tag-push',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(tagPushPayload),
      },
    });
    expect(tagPushRes.status).toBe(202);
    expect(tagPushRes.data.status).toBe('ignored');
    expect(tagPushRes.data.reason).toBe('non_branch_or_missing_commit');
    expect(activeRepo.lastKnownCommitSha).toBeNull();
    expect(recordingHook.webhookPushCalls).toHaveLength(0);

    const emptyNoSig = await apiRequest(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: '',
      headers: {
        'x-github-delivery': 'deliv-empty-nosig',
        'x-github-event': 'push',
      },
    });
    expect(emptyNoSig.status).toBe(401);

    const malformedSigs = ['sha256=nothex', 'sha256=abcd', 'invalid-prefix'];
    for (const sig of malformedSigs) {
      const badHexRes = await apiRequest(baseUrl, '/webhooks/github', {
        method: 'POST',
        rawBody: tagPushPayload,
        headers: {
          'x-github-delivery': 'deliv-malformed-sig',
          'x-github-event': 'push',
          'x-hub-signature-256': sig,
        },
      });
      expect(badHexRes.status).toBe(401);
    }

    const branchPushPayload = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'b1a2c3d4e5f60000000000000000000000000123',
      repository: { id: 81001, full_name: 'active-org/active-repo' },
      installation: { id: 8101 },
    });
    recordingHook.throwNextWebhookPushError = new Error('Simulated Redis outage');
    const failedPushRes = await apiRequest(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: branchPushPayload,
      headers: {
        'x-github-delivery': 'deliv-retryable',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(branchPushPayload),
      },
    });
    expect(failedPushRes.status).toBe(500);
    expect(store.webhookDeliveries.has('deliv-retryable')).toBe(false);

    const retriedPushRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: branchPushPayload,
      headers: {
        'x-github-delivery': 'deliv-retryable',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(branchPushPayload),
      },
    });
    expect(retriedPushRes.status).toBe(200);
    expect(retriedPushRes.data.status).toBe('processed');
    expect(recordingHook.webhookPushCalls).toHaveLength(1);

    const removedMixedPayload = JSON.stringify({
      action: 'removed',
      installation: { id: 8101 },
      repositories_removed: [{ id: null }, { id: 'not-a-number' }, { id: 81002 }, { id: 81001 }],
    });
    const removedMixedRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: removedMixedPayload,
      headers: {
        'x-github-delivery': 'deliv-removed-mixed',
        'x-github-event': 'installation_repositories',
        'x-hub-signature-256': signWebhookPayload(removedMixedPayload),
      },
    });
    expect(removedMixedRes.status).toBe(200);
    expect(activeRepo.selected).toBe(false);
    expect(alreadyDeselectedRepo.deselectedAt).toEqual(originalDeselectedAt);
    expect(alreadyDeselectedRepo.retentionDeleteAfter).toEqual(originalRetentionAfter);
    expect(recordingHook.deselectedCalls).toEqual([
      { workspaceId: wsA.id, repositoryId: activeRepo.id },
    ]);
  });
});

describe('HttpGithubClient configuration and RS256 App JWT', () => {
  it('throws GithubConfigurationError (503) when GitHub credentials are missing', async () => {
    const client = new HttpGithubClient(loadApiEnv({}));
    expect(() => client.createAppJwt()).toThrow(GithubConfigurationError);
    expect(() =>
      client.buildOAuthAuthorizeUrl('state', 'http://localhost:3000/workspaces/1/github'),
    ).toThrow(GithubConfigurationError);
    await expect(client.exchangeOAuthCode('code')).rejects.toThrow(GithubConfigurationError);
  });

  it('signs a valid RS256 GitHub App JWT verifiable with the corresponding public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pemEscaped = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()
      .replace(/\n/g, '\\n');

    const client = new HttpGithubClient(
      loadApiEnv({
        GITHUB_APP_ID: '12345',
        GITHUB_APP_PRIVATE_KEY: pemEscaped,
      }),
    );

    const jwt = client.createAppJwt();
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload.iss).toBe('12345');
    expect(payload.exp - payload.iat).toBe(600);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(parts[2]!, 'base64url'))).toBe(true);
  });

  it('enforces exact origin+pathname without query/hash when GITHUB_OAUTH_CALLBACK_URL is set and rejects empty Buffer webhooks without valid signature (401)', async () => {
    const fixedEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'http://localhost:3000',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
      GITHUB_STATE_SECRET: 'test-oauth-state-secret-32-bytes-minimum',
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      GITHUB_OAUTH_CALLBACK_URL: 'http://localhost:3000/oauth/callback',
    });
    const fixedService = new GithubService(
      store,
      fakeGithubClient,
      new TokenEncryptionService(fixedEnv),
      new AuditService(store, createLogger({ service: 'api-fixed-cb-test', level: 'silent' })),
      fixedEnv,
      recordingHook,
    );

    const okStart = await fixedService.startOAuth('ws_1', 'usr_1', {
      redirectUri: 'http://localhost:3000/oauth/callback',
    });
    expect(new URL(okStart.authorizeUrl).searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/oauth/callback',
    );

    await expect(
      fixedService.startOAuth('ws_1', 'usr_1', {
        redirectUri: 'http://localhost:3000/oauth/callback?next=https://evil.example.com',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      fixedService.startOAuth('ws_1', 'usr_1', {
        redirectUri: 'http://localhost:3000/oauth/callback#frag',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      fixedService.handleWebhook({
        rawBody: Buffer.alloc(0),
        signature256: undefined,
        deliveryId: 'deliv-empty-buf',
        eventType: 'push',
      }),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      fixedService.handleWebhook({
        rawBody: Buffer.alloc(0),
        signature256: signWebhookPayload(''),
        deliveryId: 'deliv-empty-buf-signed',
        eventType: 'push',
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('Milestone S4 Security Hardening (L7 selection reset, L10 OAuth domain separation & prod secrets, push SHA hygiene)', () => {
  it('L7: PrismaGithubRepository resets selected=false, deselectedAt, and retentionDeleteAfter across all disconnect, switch, and revocation paths with strict workspaceId + installation scoping', async () => {
    const calls: Array<{ model: string; op: string; args: unknown }> = [];
    const fakeTx = {
      integration: {
        findMany: async () => [{ id: 'int_old', encryptedAccessToken: 'enc_old' }],
        updateMany: async (args: unknown) => {
          calls.push({ model: 'integration', op: 'updateMany', args });
          return { count: 1 };
        },
        upsert: async () => ({
          id: 'int_new',
          workspaceId: 'ws_l7',
          provider: 'GITHUB',
          providerAccountId: 'acct_new',
          providerLogin: 'new-user',
          status: 'ACTIVE',
          scopes: ['read:user'],
          encryptedAccessToken: 'enc_new',
          encryptedRefreshToken: null,
          keyVersion: 'v1',
          tokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          connectedByUserId: 'usr_1',
          disconnectedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      githubInstallation: {
        findMany: async () => [{ id: 'inst_old_1' }],
        updateMany: async (args: unknown) => {
          calls.push({ model: 'githubInstallation', op: 'updateMany', args });
          return { count: 1 };
        },
      },
      githubRepository: {
        updateMany: async (args: unknown) => {
          calls.push({ model: 'githubRepository', op: 'updateMany', args });
          return { count: 2 };
        },
      },
    };
    const fakePrisma = {
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as PrismaClient;

    const repo = new PrismaGithubRepository(fakePrisma);
    const retention = new Date('2027-01-15T00:00:00.000Z');
    const disconnectedAt = new Date('2026-12-19T12:00:00.000Z');

    await repo.disconnectIntegration('ws_l7', 'int_1', disconnectedAt, retention);
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: {
          workspaceId: 'ws_l7',
          installation: { workspaceId: 'ws_l7', integrationId: 'int_1' },
        },
        data: {
          selected: false,
          deselectedAt: disconnectedAt,
          retentionDeleteAfter: retention,
        },
      },
    });

    calls.length = 0;
    await repo.disconnectInstallation('ws_l7', 'inst_1', retention);
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: { workspaceId: 'ws_l7', installationId: 'inst_1' },
        data: {
          selected: false,
          deselectedAt: expect.any(Date),
          retentionDeleteAfter: retention,
        },
      },
    });

    calls.length = 0;
    await repo.disconnectAllInstallationsForIntegration('ws_l7', 'int_1', retention);
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: {
          workspaceId: 'ws_l7',
          installation: { workspaceId: 'ws_l7', integrationId: 'int_1' },
        },
        data: {
          selected: false,
          deselectedAt: expect.any(Date),
          retentionDeleteAfter: retention,
        },
      },
    });

    calls.length = 0;
    await repo.disconnectAllInstallationsForWorkspace('ws_l7', retention);
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: { workspaceId: 'ws_l7' },
        data: {
          selected: false,
          deselectedAt: expect.any(Date),
          retentionDeleteAfter: retention,
        },
      },
    });

    calls.length = 0;
    await repo.upsertGithubIntegration({
      workspaceId: 'ws_l7',
      providerAccountId: 'acct_new',
      providerLogin: 'new-user',
      scopes: ['read:user'],
      encryptedAccessToken: 'enc_new',
      encryptedRefreshToken: null,
      keyVersion: 'v1',
      tokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      connectedByUserId: 'usr_1',
      retentionDeleteAfter: retention,
    });
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: { workspaceId: 'ws_l7', installationId: { in: ['inst_old_1'] } },
        data: {
          selected: false,
          deselectedAt: expect.any(Date),
          retentionDeleteAfter: retention,
        },
      },
    });

    calls.length = 0;
    await repo.updateInstallationStatusFromWebhook(
      'ws_l7',
      'inst_1',
      'SUSPENDED',
      { suspendedAt: disconnectedAt },
      true,
    );
    expect(calls.some((c) => c.model === 'githubRepository')).toBe(false);

    calls.length = 0;
    await repo.updateInstallationStatusFromWebhook(
      'ws_l7',
      'inst_1',
      'REVOKED',
      { revokedAt: disconnectedAt },
      true,
      { retentionDeleteAfter: retention },
    );
    expect(calls.find((c) => c.model === 'githubRepository')).toEqual({
      model: 'githubRepository',
      op: 'updateMany',
      args: {
        where: { workspaceId: 'ws_l7', installationId: 'inst_1' },
        data: {
          selected: false,
          deselectedAt: disconnectedAt,
          retentionDeleteAfter: retention,
        },
      },
    });
  });

  it('L7: GithubService resets repo selection on disconnect, account switch, and installation deleted webhook, keeping selected=false on reconnect', async () => {
    const localStore = new InMemoryGithubAtlasStore();
    const localClient = new FakeGithubClient();
    const localHook = new RecordingSyncLifecycleHook();
    const localEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'http://localhost:3000',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
      GITHUB_STATE_SECRET: 'test-oauth-state-secret-32-bytes-minimum',
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      RETENTION_DAYS_AFTER_DESELECT: '7',
    });
    const service = new GithubService(
      localStore,
      localClient,
      new TokenEncryptionService(localEnv),
      new AuditService(localStore, createLogger({ service: 'l7-test', level: 'silent' })),
      localEnv,
      localHook,
    );

    const wsId = 'ws_l7_svc';
    const userId = 'usr_l7_1';

    const linkAndSelect = async (
      code: string,
      account: GithubUserProfile,
      inst: GithubUserInstallationInfo,
      repos: GithubRemoteRepository[],
    ) => {
      localClient.userByCode.set(code, {
        profile: account,
        installationIds: [inst.installationId],
      });
      localClient.installations.set(inst.installationId, inst);
      localClient.reposByInstallation.set(inst.installationId, repos);
      const start = await service.startOAuth(wsId, userId, {});
      await service.completeOAuthCallback(wsId, userId, { code, state: start.state });
      const linked = await service.linkInstallation(wsId, userId, {
        installationId: inst.installationId,
      });
      const list = await service.listRepositories(wsId, 'OWNER', { page: 1, perPage: 20 });
      const target = list.items.find((r) => r.installationId === linked.id)!;
      await service.updateRepositorySelection(wsId, target.id, userId, { selected: true });
      return { linked, repoId: target.id };
    };

    const instInfo1: GithubUserInstallationInfo = {
      installationId: '7701',
      accountLogin: 'l7-org-1',
      accountType: 'Organization',
      targetId: '7701',
      permissions: { contents: 'read' },
      suspendedAt: null,
    };
    const remoteRepo1: GithubRemoteRepository = {
      id: '77001',
      owner: 'l7-org-1',
      name: 'app-1',
      fullName: 'l7-org-1/app-1',
      defaultBranch: 'main',
      isPrivate: true,
    };

    const first = await linkAndSelect('code_l7_1', { id: 'u1', login: 'alice' }, instInfo1, [
      remoteRepo1,
    ]);
    await service.disconnect(wsId, userId, { installationId: instInfo1.installationId });
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(false);
    expect(localStore.repositories.get(first.repoId)!.deselectedAt).not.toBeNull();
    expect(localStore.repositories.get(first.repoId)!.retentionDeleteAfter).not.toBeNull();

    const startRe = await service.startOAuth(wsId, userId, {});
    await service.completeOAuthCallback(wsId, userId, { code: 'code_l7_1', state: startRe.state });
    await service.linkInstallation(wsId, userId, { installationId: instInfo1.installationId });
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(false);

    await service.updateRepositorySelection(wsId, first.repoId, userId, { selected: true });
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(true);

    localClient.userByCode.set('code_l7_2', {
      profile: { id: 'u2', login: 'bob' },
      installationIds: ['7702'],
    });
    localClient.installations.set('7702', {
      installationId: '7702',
      accountLogin: 'l7-org-2',
      accountType: 'Organization',
      targetId: '7702',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    localClient.reposByInstallation.set('7702', [
      {
        id: '77002',
        owner: 'l7-org-2',
        name: 'app-2',
        fullName: 'l7-org-2/app-2',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const startSwitch = await service.startOAuth(wsId, userId, {});
    await service.completeOAuthCallback(wsId, userId, {
      code: 'code_l7_2',
      state: startSwitch.state,
    });
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(false);
    expect(localStore.repositories.get(first.repoId)!.deselectedAt).not.toBeNull();

    const linked2 = await service.linkInstallation(wsId, userId, { installationId: '7702' });
    const repo2 = Array.from(localStore.repositories.values()).find(
      (r) => r.installationId === linked2.id,
    )!;
    await service.updateRepositorySelection(wsId, repo2.id, userId, { selected: true });
    localHook.reset();

    const deletedBody = JSON.stringify({
      action: 'deleted',
      installation: { id: 7702 },
    });
    const deletedRes = await service.handleWebhook({
      rawBody: Buffer.from(deletedBody, 'utf8'),
      signature256: signWebhookPayload(deletedBody),
      deliveryId: 'deliv-l7-deleted',
      eventType: 'installation',
    });
    expect(deletedRes.status).toBe('processed');
    expect(localStore.installations.get(linked2.id)!.status).toBe('REVOKED');
    expect(repo2.selected).toBe(false);
    expect(repo2.deselectedAt).not.toBeNull();
    expect(repo2.retentionDeleteAfter).not.toBeNull();
    expect(localHook.disconnectedCalls).toEqual([
      { workspaceId: wsId, installationId: linked2.id },
    ]);

    const startRe2 = await service.startOAuth(wsId, userId, {});
    await service.completeOAuthCallback(wsId, userId, { code: 'code_l7_1', state: startRe2.state });
    await service.linkInstallation(wsId, userId, { installationId: instInfo1.installationId });
    await service.updateRepositorySelection(wsId, first.repoId, userId, { selected: true });
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(true);

    await service.disconnect(wsId, userId, {});
    expect(localStore.repositories.get(first.repoId)!.selected).toBe(false);
    expect(localStore.repositories.get(first.repoId)!.deselectedAt).not.toBeNull();
  });

  it('L10: enforces OAuth state domain separation (cross-provider replay rejected) and requires GITHUB_STATE_SECRET exclusively in production', async () => {
    const sharedRawSecret = 'shared-raw-state-secret-used-by-both-providers-32bytes';
    const localStore = new InMemoryGithubAtlasStore();
    const localClient = new FakeGithubClient();
    localClient.userByCode.set('code_l10', {
      profile: { id: '1010', login: 'l10-user' },
      installationIds: [],
    });

    const sharedEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'http://localhost:3000',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
      GITHUB_STATE_SECRET: sharedRawSecret,
      GOOGLE_DRIVE_STATE_SECRET: sharedRawSecret,
    });
    const audit = new AuditService(
      localStore,
      createLogger({ service: 'l10-test', level: 'silent' }),
    );
    const enc = new TokenEncryptionService(sharedEnv);

    const githubService = new GithubService(
      localStore,
      localClient,
      enc,
      audit,
      sharedEnv,
      new RecordingSyncLifecycleHook(),
    );
    const driveService = new DriveService(
      {} as DriveRepositoryPort,
      {
        buildOAuthAuthorizeUrl: (state: string, redirectUri: string) =>
          `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      } as DriveClientPort,
      {} as DriveJobsRepositoryPort,
      {} as QueueDispatcherPort,
      enc,
      audit,
      sharedEnv,
    );

    const driveStart = await driveService.startOAuth('ws_l10', 'usr_l10', {});
    await expect(
      githubService.completeOAuthCallback('ws_l10', 'usr_l10', {
        code: 'code_l10',
        state: driveStart.state,
      }),
    ).rejects.toThrow(BadRequestException);

    const legacyPayload = Buffer.from(
      JSON.stringify({
        workspaceId: 'ws_l10',
        userId: 'usr_l10',
        nonce: 'n1',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const legacySig = createHmac('sha256', sharedRawSecret)
      .update(legacyPayload)
      .digest('base64url');
    await expect(
      githubService.completeOAuthCallback('ws_l10', 'usr_l10', {
        code: 'code_l10',
        state: `${legacyPayload}.${legacySig}`,
      }),
    ).rejects.toThrow(BadRequestException);

    const wrongPurposePayload = Buffer.from(
      JSON.stringify({
        purpose: 'google_drive_oauth_state',
        workspaceId: 'ws_l10',
        userId: 'usr_l10',
        nonce: 'n2',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const githubDomainKey = createHmac('sha256', sharedRawSecret)
      .update('atlas:oauth-state:v1:github_oauth_state')
      .digest();
    const wrongPurposeSig = createHmac('sha256', githubDomainKey)
      .update(wrongPurposePayload)
      .digest('base64url');
    await expect(
      githubService.completeOAuthCallback('ws_l10', 'usr_l10', {
        code: 'code_l10',
        state: `${wrongPurposePayload}.${wrongPurposeSig}`,
      }),
    ).rejects.toThrow(BadRequestException);

    const validStart = await githubService.startOAuth('ws_l10', 'usr_l10', {});
    const completed = await githubService.completeOAuthCallback('ws_l10', 'usr_l10', {
      code: 'code_l10',
      state: validStart.state,
    });
    expect(completed.status).toBe('ACTIVE');

    const prodMissingSecretEnv = loadApiEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'https://atlas.example.com',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: 'prod-session-secret-not-for-oauth-state',
    });
    const prodMissingService = new GithubService(
      localStore,
      localClient,
      new TokenEncryptionService(prodMissingSecretEnv),
      audit,
      prodMissingSecretEnv,
      new RecordingSyncLifecycleHook(),
    );

    await expect(prodMissingService.startOAuth('ws_l10', 'usr_l10', {})).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      prodMissingService.completeOAuthCallback('ws_l10', 'usr_l10', {
        code: 'code_l10',
        state: validStart.state,
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    const prodValidEnv = loadApiEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'https://atlas.example.com',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      GITHUB_CLIENT_ID: 'gh-prod-id',
      GITHUB_CLIENT_SECRET: 'gh-prod-secret',
      GITHUB_STATE_SECRET: 'prod-dedicated-github-state-secret',
    });
    const prodValidService = new GithubService(
      localStore,
      localClient,
      new TokenEncryptionService(prodValidEnv),
      audit,
      prodValidEnv,
      new RecordingSyncLifecycleHook(),
    );
    const prodStart = await prodValidService.startOAuth('ws_l10', 'usr_l10', {});
    const prodCompleted = await prodValidService.completeOAuthCallback('ws_l10', 'usr_l10', {
      code: 'code_l10',
      state: prodStart.state,
    });
    expect(prodCompleted.status).toBe('ACTIVE');
  });

  it('Webhook Hygiene: rejects invalid or all-zero push after SHAs cleanly as IGNORED without updating lastKnownCommitSha or triggering sync', async () => {
    const localStore = new InMemoryGithubAtlasStore();
    const localClient = new FakeGithubClient();
    const localHook = new RecordingSyncLifecycleHook();
    const localEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'http://localhost:3000',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
      GITHUB_STATE_SECRET: 'test-oauth-state-secret-32-bytes-minimum',
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    const service = new GithubService(
      localStore,
      localClient,
      new TokenEncryptionService(localEnv),
      new AuditService(localStore, createLogger({ service: 'sha-hygiene-test', level: 'silent' })),
      localEnv,
      localHook,
    );

    const wsId = 'ws_sha';
    const userId = 'usr_sha';
    localClient.userByCode.set('code_sha', {
      profile: { id: '551', login: 'sha-user' },
      installationIds: ['5501'],
    });
    localClient.installations.set('5501', {
      installationId: '5501',
      accountLogin: 'sha-org',
      accountType: 'Organization',
      targetId: '5501',
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    localClient.reposByInstallation.set('5501', [
      {
        id: '55001',
        owner: 'sha-org',
        name: 'sha-repo',
        fullName: 'sha-org/sha-repo',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);

    const start = await service.startOAuth(wsId, userId, {});
    await service.completeOAuthCallback(wsId, userId, { code: 'code_sha', state: start.state });
    await service.linkInstallation(wsId, userId, { installationId: '5501' });
    const repo = Array.from(localStore.repositories.values())[0]!;
    await service.updateRepositorySelection(wsId, repo.id, userId, { selected: true });
    await service.updateRepositorySyncPolicy(wsId, repo.id, userId, { mode: 'webhook' });

    const initialSha = '1111111111111111111111111111111111111111';
    repo.lastKnownCommitSha = initialSha;

    const zeroShaBody = JSON.stringify({
      ref: 'refs/heads/feature-old',
      after: '0000000000000000000000000000000000000000',
      deleted: true,
      repository: { id: 55001, full_name: 'sha-org/sha-repo' },
      installation: { id: 5501 },
    });
    const zeroShaRes = await service.handleWebhook({
      rawBody: Buffer.from(zeroShaBody, 'utf8'),
      signature256: signWebhookPayload(zeroShaBody),
      deliveryId: 'deliv-zero-sha',
      eventType: 'push',
    });
    expect(zeroShaRes).toEqual({
      deliveryId: 'deliv-zero-sha',
      eventType: 'push',
      status: 'ignored',
      reason: 'branch_deleted_all_zero_sha',
      affectedWorkspaces: 0,
    });
    expect(localStore.webhookDeliveries.get('deliv-zero-sha')).toEqual(
      expect.objectContaining({ status: 'IGNORED', reason: 'branch_deleted_all_zero_sha' }),
    );

    const badAfterValues: Array<{ label: string; after?: unknown }> = [
      { label: 'missing' },
      { label: 'branch-name', after: 'main' },
      { label: 'traversal', after: '../x' },
      { label: 'short-hex', after: '1234' },
      { label: 'non-hex-40', after: 'z'.repeat(40) },
      { label: 'too-long', after: 'a'.repeat(41) },
    ];

    for (const item of badAfterValues) {
      const deliveryId = `deliv-bad-${item.label}`;
      const bodyObj: Record<string, unknown> = {
        ref: 'refs/heads/main',
        repository: { id: 55001, full_name: 'sha-org/sha-repo' },
        installation: { id: 5501 },
      };
      if ('after' in item) {
        bodyObj.after = item.after;
      }
      const raw = JSON.stringify(bodyObj);
      const res = await service.handleWebhook({
        rawBody: Buffer.from(raw, 'utf8'),
        signature256: signWebhookPayload(raw),
        deliveryId,
        eventType: 'push',
      });
      expect(res).toEqual({
        deliveryId,
        eventType: 'push',
        status: 'ignored',
        reason: 'invalid_push_after_sha',
        affectedWorkspaces: 0,
      });
      expect(localStore.webhookDeliveries.get(deliveryId)).toEqual(
        expect.objectContaining({ status: 'IGNORED', reason: 'invalid_push_after_sha' }),
      );
    }

    const replayRaw = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'main',
      repository: { id: 55001, full_name: 'sha-org/sha-repo' },
      installation: { id: 5501 },
    });
    await expect(
      service.handleWebhook({
        rawBody: Buffer.from(replayRaw, 'utf8'),
        signature256: signWebhookPayload(replayRaw),
        deliveryId: 'deliv-bad-branch-name',
        eventType: 'push',
      }),
    ).rejects.toThrow(ConflictException);

    expect(repo.lastKnownCommitSha).toBe(initialSha);
    expect(localHook.webhookPushCalls).toHaveLength(0);
  });
});
