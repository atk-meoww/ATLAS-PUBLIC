import 'reflect-metadata';
import { createHmac, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  ConflictException,
  Inject,
  Module,
  ServiceUnavailableException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Job, type JobJson, type Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ATLAS_QUEUE_NAMES,
  type AiAnalysisJobPayload,
  type CodeIndexJobPayload,
  type DriveSyncJobPayload,
  type ListGithubRepositoriesQuery,
  type ListJobsQuery,
  type ListJobsResponse,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import type {
  BugReportStatus as PrismaBugReportStatus,
  GithubInstallationStatus,
  JobStatus,
  JobType,
  PrismaClient,
  SyncTrigger,
} from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  IndexingJobLogEntry,
  IndexingJobSummary,
  PaginatedResponse,
  QueueLimitsConfig,
  QueueMetricsSummary,
  SyncPolicyMode,
  SyncRunSummary,
  TriggerRepoSyncResponse,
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
import {
  GITHUB_CLIENT_PORT,
  GithubAuthError,
  type GithubClientPort,
  type GithubInstallationRepositoriesPage,
  type GithubInstallationTokenResponse,
  type GithubOAuthTokenResponse,
  type GithubRemoteRepository,
  type GithubUserInstallationInfo,
  type GithubUserProfile,
} from '../github/github-client.service';
import { GithubWebhookController } from '../github/github-webhook.controller';
import { GithubController } from '../github/github.controller';
import {
  GITHUB_REPOSITORY_PORT,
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
} from '../github/github.repository';
import { GITHUB_SYNC_LIFECYCLE_HOOK, GithubService } from '../github/github.service';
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
import { JobsController } from './jobs.controller';
import {
  JOBS_REPOSITORY_PORT,
  PrismaJobsRepository,
  toIndexingJobSummary,
  toSyncRunSummary,
  type BulkJobCancellationResult,
  type CreateAiAnalysisJobInput,
  type CreateRepoSyncJobInput,
  type DriveItemTargetContext,
  type EnqueueAiAnalysisRecordResult,
  type EnqueueRepoSyncRecordResult,
  type JobRepositoryTargetContext,
  type JobsRepositoryPort,
  type PreparedResumeJobResult,
} from './jobs.repository';
import { JobsService, QueueBackpressureError } from './jobs.service';
import {
  BullMqQueueDispatcher,
  QUEUE_DISPATCHER_PORT,
  buildBullmqJobId,
  type QueueDispatchResult,
  type QueueDispatcherPort,
} from './queue-dispatcher';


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

interface StoredSyncRunRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  installationId: string;
  trigger: SyncTrigger;
  targetBranch: string;
  baseCommitSha: string | null;
  targetCommitSha: string;
  status: JobStatus;
  isFullFallback: boolean;
  filesProcessed: number;
  filesSkipped: number;
  bytesProcessed: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredIndexingJobRecord {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  bugReportId: string | null;
  driveItemId?: string | null;
  jobType: JobType;
  status: JobStatus;
  commitSha: string | null;
  branch: string | null;
  idempotencyKey: string;
  dispatchGeneration: number;
  bullmqJobId: string | null;
  attempts: number;
  maxAttempts: number;
  pauseRequested: boolean;
  cancelRequested: boolean;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  lastHeartbeatAt: Date | null;
  nextRetryAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
  isPermanentFailure: boolean;
  logs: IndexingJobLogEntry[];
  queuedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
}

class InMemoryJobsAndGithubStore
  implements
    AuthRepository,
    WorkspacesRepository,
    AuditLogRepository,
    GithubRepositoryPort,
    JobsRepositoryPort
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
  readonly syncRuns = new Map<string, StoredSyncRunRecord>();
  readonly indexingJobs = new Map<string, StoredIndexingJobRecord>();
  readonly bugReports = new Map<
    string,
    { id: string; workspaceId: string; status: PrismaBugReportStatus; updatedAt: Date }
  >();
  readonly driveItems = new Map<string, DriveItemTargetContext>();

  nextId(prefix: string): string {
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
    return (await this.findActiveIntegration(workspaceId)) ?? null;
  }
  async upsertGithubIntegration(
    input: UpsertGithubIntegrationInput,
  ): Promise<UpsertGithubIntegrationResult> {
    const now = new Date();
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
    return { integration: record, supersededIntegrations: [], supersededInstallationIds: [] };
  }
  async disconnectIntegration(
    workspaceId: string,
    integrationId: string,
    disconnectedAt: Date,
  ): Promise<void> {
    const rec = this.integrations.get(integrationId);
    if (rec && rec.workspaceId === workspaceId) {
      rec.status = 'DISCONNECTED';
      rec.disconnectedAt = disconnectedAt;
      rec.encryptedAccessToken = null;
      rec.encryptedRefreshToken = null;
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
      if (inst.workspaceId === workspaceId && inst.installationId === installationId) return inst;
    }
    return null;
  }
  async upsertInstallation(
    input: UpsertGithubInstallationInput,
  ): Promise<GithubInstallationRecord> {
    const now = new Date();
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
  async disconnectInstallation(workspaceId: string, installationRecordId: string): Promise<void> {
    const inst = this.installations.get(installationRecordId);
    if (inst && inst.workspaceId === workspaceId) {
      inst.status = 'DISCONNECTED';
      inst.encryptedToken = null;
      inst.tokenExpiresAt = null;
    }
  }
  async disconnectAllInstallationsForIntegration(
    workspaceId: string,
    integrationId: string,
  ): Promise<void> {
    for (const inst of this.installations.values()) {
      if (inst.workspaceId === workspaceId && inst.integrationId === integrationId) {
        inst.status = 'DISCONNECTED';
        inst.encryptedToken = null;
      }
    }
  }
  async disconnectAllInstallationsForWorkspace(workspaceId: string): Promise<string[]> {
    const ids: string[] = [];
    for (const inst of this.installations.values()) {
      if (
        inst.workspaceId === workspaceId &&
        (inst.status === 'ACTIVE' || inst.status === 'SUSPENDED')
      ) {
        inst.status = 'DISCONNECTED';
        inst.encryptedToken = null;
        ids.push(inst.id);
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
      const repoId = this.nextId('repo');
      this.repositories.set(repoId, {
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
      });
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
    const items = Array.from(this.repositories.values())
      .filter((r) => r.workspaceId === workspaceId)
      .map((r) => this.toRepoSummary(r));
    return { items, page: query.page, perPage: query.perPage, total: items.length, totalPages: 1 };
  }
  async countRepositories(workspaceId: string) {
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
    repo.selected = input.selected;
    if (input.selected) {
      repo.selectedByUserId = input.actorUserId;
      repo.selectedAt = input.now;
      repo.deselectedAt = null;
      repo.retentionDeleteAfter = null;
    } else {
      repo.deselectedAt = input.now;
      repo.retentionDeleteAfter = input.retentionDeleteAfter;
    }
    repo.updatedAt = input.now;
    return this.toRepoSummary(repo);
  }
  async updateRepositorySyncPolicy(input: UpdateSyncPolicyRecordInput) {
    const repo = this.repositories.get(input.repositoryId);
    if (!repo || repo.workspaceId !== input.workspaceId) return null;
    const policy = this.policies.get(repo.id)!;
    policy.mode = input.mode;
    policy.scheduleCron = input.scheduleCron;
    policy.autoSyncOnWebhook = input.autoSyncOnWebhook;
    policy.updatedByUserId = input.updatedByUserId;
    policy.updatedAt = new Date();
    return {
      ...policy,
      createdAt: policy.createdAt.toISOString(),
      updatedAt: policy.updatedAt.toISOString(),
    };
  }
  async createWebhookDelivery(input: CreateWebhookDeliveryInput) {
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
  ) {
    const row = this.webhookDeliveries.get(deliveryId);
    if (row) {
      row.status = status;
      row.reason = reason ?? null;
    }
  }
  async deleteWebhookDelivery(deliveryId: string) {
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
  ): Promise<boolean> {
    const inst = this.installations.get(installationRecordId);
    if (!inst || inst.workspaceId !== workspaceId) return false;
    inst.status = status;
    if (timestamps.suspendedAt !== undefined) inst.suspendedAt = timestamps.suspendedAt;
    if (timestamps.revokedAt !== undefined) inst.revokedAt = timestamps.revokedAt;
    if (clearToken) {
      inst.encryptedToken = null;
      inst.tokenExpiresAt = null;
    }
    return true;
  }
  async deselectRepositoriesRemovedFromInstallation() {
    return [];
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

  async findRepositoryTargetContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<JobRepositoryTargetContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) {
      return null;
    }
    const inst = this.installations.get(repo.installationId);
    const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
    if (!inst || !integration) {
      return null;
    }
    return {
      id: repo.id,
      workspaceId: repo.workspaceId,
      installationRecordId: inst.id,
      installationExternalId: inst.installationId,
      githubRepoId: repo.githubRepoId,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      selected: repo.selected,
      lastKnownCommitSha: repo.lastKnownCommitSha,
      lastIndexedCommitSha: repo.lastIndexedCommitSha,
      installationStatus: inst.status,
      integrationStatus: integration.status,
    };
  }

  private isActiveStatus(status: JobStatus): boolean {
    return status === 'QUEUED' || status === 'PROCESSING' || status === 'PAUSED';
  }

  async findActiveJobByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null> {
    for (const job of this.indexingJobs.values()) {
      if (
        job.workspaceId === workspaceId &&
        job.idempotencyKey === idempotencyKey &&
        this.isActiveStatus(job.status)
      ) {
        const syncRun = job.syncRunId ? (this.syncRuns.get(job.syncRunId) ?? null) : null;
        return {
          job: toIndexingJobSummary(job),
          syncRun: syncRun ? toSyncRunSummary(syncRun) : null,
        };
      }
    }
    return null;
  }

  async getQueueDepthCounts(
    workspaceId: string,
  ): Promise<{ globalActive: number; workspaceActive: number }> {
    let globalActive = 0;
    let workspaceActive = 0;
    for (const job of this.indexingJobs.values()) {
      if (this.isActiveStatus(job.status)) {
        globalActive += 1;
        if (job.workspaceId === workspaceId) {
          workspaceActive += 1;
        }
      }
    }
    return { globalActive, workspaceActive };
  }

  async createOrReuseRepoSyncJob(
    input: CreateRepoSyncJobInput,
  ): Promise<EnqueueRepoSyncRecordResult> {
    const existing = await this.findActiveJobByIdempotencyKey(
      input.workspaceId,
      input.idempotencyKey,
    );
    if (existing && existing.syncRun) {
      return {
        job: existing.job,
        syncRun: existing.syncRun,
        deduplicated: true,
      };
    }

    const now = new Date();
    const syncRun: StoredSyncRunRecord = {
      id: this.nextId('sync'),
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      installationId: input.installationRecordId,
      trigger: input.trigger,
      targetBranch: input.branch,
      baseCommitSha: input.baseCommitSha,
      targetCommitSha: input.targetCommitSha,
      status: 'QUEUED',
      isFullFallback: false,
      filesProcessed: 0,
      filesSkipped: 0,
      bytesProcessed: 0,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.syncRuns.set(syncRun.id, syncRun);

    const jobId = this.nextId('job');
    const job: StoredIndexingJobRecord = {
      id: jobId,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      syncRunId: syncRun.id,
      bugReportId: null,
      jobType: 'REPO_SYNC',
      status: 'QUEUED',
      commitSha: input.targetCommitSha,
      branch: input.branch,
      idempotencyKey: input.idempotencyKey,
      dispatchGeneration: 0,
      bullmqJobId: buildBullmqJobId(jobId, 0),
      attempts: 0,
      maxAttempts: input.maxAttempts,
      pauseRequested: false,
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      isPermanentFailure: false,
      logs: [input.initialLog],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    this.indexingJobs.set(job.id, job);

    return {
      job: toIndexingJobSummary(job),
      syncRun: toSyncRunSummary(syncRun),
      deduplicated: false,
    };
  }

  async rollbackUndispatchedSyncRun(
    workspaceId: string,
    syncRunId: string,
    jobId: string,
  ): Promise<boolean> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId || job.status !== 'QUEUED' || job.attempts !== 0) {
      return false;
    }
    this.indexingJobs.delete(jobId);
    const syncRun = this.syncRuns.get(syncRunId);
    if (syncRun && syncRun.workspaceId === workspaceId && syncRun.status === 'QUEUED') {
      this.syncRuns.delete(syncRunId);
    }
    return true;
  }

  async createOrReuseAiAnalysisJob(
    input: CreateAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisRecordResult> {
    const existing = await this.findActiveJobByIdempotencyKey(
      input.workspaceId,
      input.idempotencyKey,
    );
    if (existing) {
      return {
        job: existing.job,
        deduplicated: true,
      };
    }

    const now = new Date();
    const jobId = this.nextId('job');
    const job: StoredIndexingJobRecord = {
      id: jobId,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      syncRunId: null,
      bugReportId: input.bugReportId,
      jobType: 'AI_ANALYSIS',
      status: 'QUEUED',
      commitSha: input.commitSha,
      branch: input.branch,
      idempotencyKey: input.idempotencyKey,
      dispatchGeneration: 0,
      bullmqJobId: buildBullmqJobId(jobId, 0),
      attempts: 0,
      maxAttempts: input.maxAttempts,
      pauseRequested: false,
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      isPermanentFailure: false,
      logs: [input.initialLog],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    this.indexingJobs.set(job.id, job);

    return {
      job: toIndexingJobSummary(job),
      deduplicated: false,
    };
  }

  async rollbackUndispatchedAiAnalysisJob(workspaceId: string, jobId: string): Promise<boolean> {
    const job = this.indexingJobs.get(jobId);
    if (
      !job ||
      job.workspaceId !== workspaceId ||
      job.jobType !== 'AI_ANALYSIS' ||
      job.status !== 'QUEUED' ||
      job.attempts !== 0
    ) {
      return false;
    }
    this.indexingJobs.delete(jobId);
    return true;
  }

  async listJobs(
    workspaceId: string,
    query: ListJobsQuery,
  ): Promise<{ items: IndexingJobSummary[]; total: number }> {
    const filtered = Array.from(this.indexingJobs.values())
      .filter((job) => {
        if (job.workspaceId !== workspaceId) return false;
        if (query.status && job.status !== query.status) return false;
        if (query.repositoryId && job.repositoryId !== query.repositoryId) return false;
        return true;
      })
      .sort((a, b) => b.queuedAt.getTime() - a.queuedAt.getTime());

    return {
      items: filtered.slice(0, query.limit).map(toIndexingJobSummary),
      total: filtered.length,
    };
  }

  async getJobById(workspaceId: string, jobId: string): Promise<IndexingJobSummary | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) {
      return null;
    }
    return toIndexingJobSummary(job);
  }

  async getJobWithSyncRun(
    workspaceId: string,
    jobId: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) {
      return null;
    }
    const syncRun = job.syncRunId ? (this.syncRuns.get(job.syncRunId) ?? null) : null;
    return {
      job: toIndexingJobSummary(job),
      syncRun: syncRun ? toSyncRunSummary(syncRun) : null,
    };
  }

  async pauseJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) {
      return null;
    }
    if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
      throw new ConflictException(`Cannot pause job in ${job.status} state`);
    }
    if (job.status === 'PAUSED') {
      return toIndexingJobSummary(job);
    }
    if (job.status === 'QUEUED') {
      job.status = 'PAUSED';
      job.pauseRequested = false;
      job.logs.push(logEntry);
      job.updatedAt = new Date();
      const syncRun = job.syncRunId ? this.syncRuns.get(job.syncRunId) : undefined;
      if (syncRun && syncRun.workspaceId === workspaceId && syncRun.status === 'QUEUED') {
        syncRun.status = 'PAUSED';
        syncRun.updatedAt = new Date();
      }
      return toIndexingJobSummary(job);
    }
    if (job.status === 'PROCESSING') {
      if (!job.pauseRequested) {
        job.pauseRequested = true;
        job.logs.push(logEntry);
        job.updatedAt = new Date();
      }
      return toIndexingJobSummary(job);
    }
    return toIndexingJobSummary(job);
  }

  async prepareResumeJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<PreparedResumeJobResult | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) {
      return null;
    }
    if (job.status !== 'PAUSED') {
      throw new ConflictException(`Only PAUSED jobs can be resumed (current: ${job.status})`);
    }
    const previousGeneration = job.dispatchGeneration;
    const previousBullmqJobId = job.bullmqJobId;

    job.dispatchGeneration += 1;
    job.bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    job.status = 'QUEUED';
    job.pauseRequested = false;
    job.cancelRequested = false;
    job.nextRetryAt = null;
    job.logs.push(logEntry);
    job.updatedAt = new Date();

    const syncRun = job.syncRunId ? (this.syncRuns.get(job.syncRunId) ?? null) : null;
    if (syncRun && syncRun.workspaceId === workspaceId && syncRun.status === 'PAUSED') {
      syncRun.status = 'QUEUED';
      syncRun.updatedAt = new Date();
    }

    return {
      job: toIndexingJobSummary(job),
      syncRun: syncRun ? toSyncRunSummary(syncRun) : null,
      previousGeneration,
      previousBullmqJobId,
    };
  }

  async revertFailedResume(
    workspaceId: string,
    jobId: string,
    previousGeneration: number,
    previousBullmqJobId: string | null,
  ): Promise<void> {
    const job = this.indexingJobs.get(jobId);
    if (
      job &&
      job.workspaceId === workspaceId &&
      job.status === 'QUEUED' &&
      job.dispatchGeneration === previousGeneration + 1
    ) {
      job.status = 'PAUSED';
      job.dispatchGeneration = previousGeneration;
      job.bullmqJobId = previousBullmqJobId;
      const syncRun = job.syncRunId ? this.syncRuns.get(job.syncRunId) : undefined;
      if (syncRun && syncRun.workspaceId === workspaceId && syncRun.status === 'QUEUED') {
        syncRun.status = 'PAUSED';
      }
    }
  }

  private failAbandonedAiAnalysisBugReports(
    workspaceId: string,
    bugReportIds: readonly string[],
    now: Date,
  ): void {
    const uniqueBugReportIds = Array.from(new Set(bugReportIds));
    for (const bugReportId of uniqueBugReportIds) {
      let hasActiveAiJob = false;
      for (const candidate of this.indexingJobs.values()) {
        if (
          candidate.workspaceId === workspaceId &&
          candidate.bugReportId === bugReportId &&
          candidate.jobType === 'AI_ANALYSIS' &&
          this.isActiveStatus(candidate.status)
        ) {
          hasActiveAiJob = true;
          break;
        }
      }
      if (!hasActiveAiJob) {
        const report = this.bugReports.get(bugReportId);
        if (report && report.workspaceId === workspaceId && report.status === 'ANALYZING') {
          report.status = 'FAILED';
          report.updatedAt = now;
        }
      }
    }
  }

  async cancelJob(
    workspaceId: string,
    jobId: string,
    now: Date,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) {
      return null;
    }
    if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
      throw new ConflictException(`Cannot cancel job in ${job.status} state`);
    }
    if (job.status === 'QUEUED' || job.status === 'PAUSED') {
      job.status = 'CANCELLED';
      job.cancelRequested = false;
      job.completedAt = now;
      job.logs.push(logEntry);
      job.updatedAt = now;
      const syncRun = job.syncRunId ? this.syncRuns.get(job.syncRunId) : undefined;
      if (
        syncRun &&
        syncRun.workspaceId === workspaceId &&
        (job.jobType === 'CODE_INDEX' || job.jobType === 'REPO_SYNC') &&
        (syncRun.status === 'QUEUED' ||
          syncRun.status === 'PROCESSING' ||
          syncRun.status === 'PAUSED')
      ) {
        syncRun.status = 'CANCELLED';
        syncRun.completedAt = now;
        syncRun.updatedAt = now;
      }
      if (job.jobType === 'AI_ANALYSIS' && job.bugReportId) {
        this.failAbandonedAiAnalysisBugReports(workspaceId, [job.bugReportId], now);
      }
      return toIndexingJobSummary(job);
    }
    if (job.status === 'PROCESSING' && !job.cancelRequested) {
      job.cancelRequested = true;
      job.logs.push(logEntry);
      job.updatedAt = now;
    }
    return toIndexingJobSummary(job);
  }

  private hasProcessingJobForSyncRun(syncRunId: string): boolean {
    for (const job of this.indexingJobs.values()) {
      if (job.syncRunId === syncRunId && job.status === 'PROCESSING') {
        return true;
      }
    }
    return false;
  }

  async cancelJobsForRepository(
    workspaceId: string,
    repositoryId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    let cancelledCount = 0;
    let cancelRequestedCount = 0;
    const cancelledSyncRunIds = new Set<string>();
    const affectedBugReportIds: string[] = [];
    for (const job of this.indexingJobs.values()) {
      if (job.workspaceId !== workspaceId || job.repositoryId !== repositoryId) {
        continue;
      }
      if (job.status === 'QUEUED' || job.status === 'PAUSED') {
        job.status = 'CANCELLED';
        job.cancelRequested = false;
        job.completedAt = now;
        job.updatedAt = now;
        cancelledCount += 1;
        if (job.syncRunId && (job.jobType === 'REPO_SYNC' || job.jobType === 'CODE_INDEX')) {
          cancelledSyncRunIds.add(job.syncRunId);
        }
        if (job.jobType === 'AI_ANALYSIS' && job.bugReportId) {
          affectedBugReportIds.push(job.bugReportId);
        }
      } else if (job.status === 'PROCESSING') {
        job.cancelRequested = true;
        job.updatedAt = now;
        cancelRequestedCount += 1;
      }
    }
    for (const syncRun of this.syncRuns.values()) {
      if (syncRun.workspaceId !== workspaceId || syncRun.repositoryId !== repositoryId) {
        continue;
      }
      const shouldCancelProcessingSyncRun =
        syncRun.status === 'PROCESSING' &&
        cancelledSyncRunIds.has(syncRun.id) &&
        !this.hasProcessingJobForSyncRun(syncRun.id);
      if (
        syncRun.status === 'QUEUED' ||
        syncRun.status === 'PAUSED' ||
        shouldCancelProcessingSyncRun
      ) {
        syncRun.status = 'CANCELLED';
        syncRun.completedAt = now;
        syncRun.updatedAt = now;
      }
    }
    this.failAbandonedAiAnalysisBugReports(workspaceId, affectedBugReportIds, now);
    return { cancelledCount, cancelRequestedCount };
  }

  async cancelJobsForWorkspaceOrInstallation(
    workspaceId: string,
    installationRecordId: string | undefined,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    let cancelledCount = 0;
    let cancelRequestedCount = 0;
    const cancelledSyncRunIds = new Set<string>();
    const affectedBugReportIds: string[] = [];
    for (const job of this.indexingJobs.values()) {
      if (job.workspaceId !== workspaceId) {
        continue;
      }
      if (job.jobType === 'DRIVE_SYNC') {
        continue;
      }
      if (installationRecordId) {
        const repo = job.repositoryId ? this.repositories.get(job.repositoryId) : undefined;
        const syncRun = job.syncRunId ? this.syncRuns.get(job.syncRunId) : undefined;
        const matchesInst =
          repo?.installationId === installationRecordId ||
          syncRun?.installationId === installationRecordId;
        if (!matchesInst) {
          continue;
        }
      }
      if (job.status === 'QUEUED' || job.status === 'PAUSED') {
        job.status = 'CANCELLED';
        job.cancelRequested = false;
        job.completedAt = now;
        job.updatedAt = now;
        cancelledCount += 1;
        if (job.syncRunId && (job.jobType === 'REPO_SYNC' || job.jobType === 'CODE_INDEX')) {
          cancelledSyncRunIds.add(job.syncRunId);
        }
        if (job.jobType === 'AI_ANALYSIS' && job.bugReportId) {
          affectedBugReportIds.push(job.bugReportId);
        }
      } else if (job.status === 'PROCESSING') {
        job.cancelRequested = true;
        job.updatedAt = now;
        cancelRequestedCount += 1;
      }
    }
    for (const syncRun of this.syncRuns.values()) {
      if (syncRun.workspaceId !== workspaceId) {
        continue;
      }
      if (installationRecordId && syncRun.installationId !== installationRecordId) {
        continue;
      }
      const shouldCancelProcessingSyncRun =
        syncRun.status === 'PROCESSING' &&
        cancelledSyncRunIds.has(syncRun.id) &&
        !this.hasProcessingJobForSyncRun(syncRun.id);
      if (
        syncRun.status === 'QUEUED' ||
        syncRun.status === 'PAUSED' ||
        shouldCancelProcessingSyncRun
      ) {
        syncRun.status = 'CANCELLED';
        syncRun.completedAt = now;
        syncRun.updatedAt = now;
      }
    }
    this.failAbandonedAiAnalysisBugReports(workspaceId, affectedBugReportIds, now);
    return { cancelledCount, cancelRequestedCount };
  }

  async getQueueMetrics(
    workspaceId: string,
    limits: QueueLimitsConfig,
  ): Promise<QueueMetricsSummary> {
    const counts: Record<JobStatus, number> = {
      QUEUED: 0,
      PROCESSING: 0,
      PAUSED: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    let retried = 0;
    let oldestQueuedAt: Date | null = null;

    for (const job of this.indexingJobs.values()) {
      if (job.workspaceId !== workspaceId) {
        continue;
      }
      if (job.jobType === 'DRIVE_SYNC') {
        continue;
      }
      counts[job.status] += 1;
      if (job.attempts > 1) {
        retried += 1;
      }
      if (job.status === 'QUEUED') {
        if (!oldestQueuedAt || job.queuedAt.getTime() < oldestQueuedAt.getTime()) {
          oldestQueuedAt = job.queuedAt;
        }
      }
    }

    return {
      workspaceId,
      queued: counts.QUEUED,
      processing: counts.PROCESSING,
      paused: counts.PAUSED,
      completed: counts.COMPLETED,
      failed: counts.FAILED,
      cancelled: counts.CANCELLED,
      retried,
      oldestQueuedJobAgeMs: oldestQueuedAt
        ? Math.max(0, Date.now() - oldestQueuedAt.getTime())
        : null,
      limits,
    };
  }

  async findDriveItemTargetContext(
    workspaceId: string,
    driveItemId: string,
  ): Promise<DriveItemTargetContext | null> {
    const item = this.driveItems.get(driveItemId);
    if (!item || item.workspaceId !== workspaceId) {
      return null;
    }
    return { ...item };
  }
}

class FakeGithubClientForJobs implements GithubClientPort {
  userByCode = new Map<string, { profile: GithubUserProfile; installationIds: string[] }>();
  installations = new Map<string, GithubUserInstallationInfo>();
  reposByInstallation = new Map<string, GithubRemoteRepository[]>();
  branchHeadCommits = new Map<string, string>();

  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    return `https://github.com/login/oauth/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`;
  }
  async exchangeOAuthCode(code: string): Promise<GithubOAuthTokenResponse> {
    return {
      accessToken: `gho_token_for_${code}`,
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
    const inst = this.installations.get(installationId);
    if (inst?.suspendedAt) {
      throw new GithubAuthError('GitHub App installation is suspended');
    }
    return {
      token: `${'ghs_'}install_token_${installationId}`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      permissions: { contents: 'read' },
    };
  }
  async listInstallationRepositories(
    installationToken: string,
  ): Promise<GithubInstallationRepositoriesPage> {
    const installationId = installationToken.replace('ghs_' + 'install_token_', '');
    const repos = this.reposByInstallation.get(installationId) ?? [];
    return { totalCount: repos.length, repositories: repos };
  }
  async getBranchHeadCommit(
    _installationToken: string,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string> {
    return (
      this.branchHeadCommits.get(`${owner}/${repo}:${branch}`) ??
      'aaaa1111bbbb2222cccc3333dddd4444eeee5555'
    );
  }
  async revokeOAuthToken(): Promise<void> {}
}

class FakeQueueDispatcher implements QueueDispatcherPort {
  readonly dispatchedRepoSyncs: Array<{
    jobId: string;
    bullmqJobId: string;
    attempts: number;
    payload: RepoSyncJobPayload;
  }> = [];
  readonly dispatchedCodeIndexes: Array<{
    jobId: string;
    bullmqJobId: string;
    attempts: number;
    payload: CodeIndexJobPayload;
  }> = [];
  readonly dispatchedAiAnalyses: Array<{
    jobId: string;
    bullmqJobId: string;
    attempts: number;
    payload: AiAnalysisJobPayload;
  }> = [];
  readonly dispatchedDriveSyncs: Array<{
    jobId: string;
    bullmqJobId: string;
    attempts: number;
    payload: DriveSyncJobPayload;
  }> = [];
  readonly retainedCodeIndexPayloads = new Map<string, CodeIndexJobPayload>();
  readonly retainedAiAnalysisPayloads = new Map<string, AiAnalysisJobPayload>();
  readonly retainedDriveSyncPayloads = new Map<string, DriveSyncJobPayload>();
  failNextDispatchWith: Error | null = null;
  onBeforeNextDispatchError: (() => void) | null = null;

  async dispatchRepoSync(
    job: IndexingJobSummary,
    payload: RepoSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.dispatchedRepoSyncs.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  async resumeCodeIndexJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume CODE_INDEX job because previous queue payload reference is missing',
      );
    }
    const payload = this.retainedCodeIndexPayloads.get(previousBullmqJobId);
    if (!payload) {
      throw new ConflictException(
        'Cannot resume CODE_INDEX job because its queued payload is no longer available in BullMQ',
      );
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.retainedCodeIndexPayloads.set(bullmqJobId, payload);
    this.dispatchedCodeIndexes.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  async dispatchAiAnalysis(
    job: IndexingJobSummary,
    payload: AiAnalysisJobPayload,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.retainedAiAnalysisPayloads.set(bullmqJobId, payload);
    this.dispatchedAiAnalyses.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  async resumeAiAnalysisJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume AI_ANALYSIS job because previous queue payload reference is missing',
      );
    }
    const payload = this.retainedAiAnalysisPayloads.get(previousBullmqJobId);
    if (!payload) {
      throw new ConflictException(
        'Cannot resume AI_ANALYSIS job because its queued payload is no longer available in BullMQ',
      );
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.retainedAiAnalysisPayloads.set(bullmqJobId, payload);
    this.dispatchedAiAnalyses.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  async dispatchDriveSync(
    job: IndexingJobSummary,
    payload: DriveSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.retainedDriveSyncPayloads.set(bullmqJobId, payload);
    this.dispatchedDriveSyncs.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  async resumeDriveSyncJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      const hook = this.onBeforeNextDispatchError;
      this.onBeforeNextDispatchError = null;
      hook?.();
      throw err;
    }
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume DRIVE_SYNC job because previous queue payload reference is missing',
      );
    }
    const payload = this.retainedDriveSyncPayloads.get(previousBullmqJobId);
    if (!payload) {
      throw new ConflictException(
        'Cannot resume DRIVE_SYNC job because its queued payload is no longer available in BullMQ',
      );
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.retainedDriveSyncPayloads.set(bullmqJobId, payload);
    this.dispatchedDriveSyncs.push({
      jobId: job.id,
      bullmqJobId,
      attempts: job.maxAttempts,
      payload,
    });
    return { bullmqJobId };
  }

  reset(): void {
    this.dispatchedRepoSyncs.length = 0;
    this.dispatchedCodeIndexes.length = 0;
    this.dispatchedAiAnalyses.length = 0;
    this.dispatchedDriveSyncs.length = 0;
    this.retainedCodeIndexPayloads.clear();
    this.retainedAiAnalysisPayloads.clear();
    this.retainedDriveSyncPayloads.clear();
    this.failNextDispatchWith = null;
    this.onBeforeNextDispatchError = null;
  }
}

const WEBHOOK_SECRET = 'whsec_jobs_test_secret_12345';
const ENCRYPTION_KEY = randomBytes(32).toString('base64');

const store = new InMemoryJobsAndGithubStore();
const fakeGithubClient = new FakeGithubClientForJobs();
const fakeDispatcher = new FakeQueueDispatcher();

@Module({
  controllers: [
    AuthController,
    WorkspacesController,
    GithubController,
    GithubWebhookController,
    JobsController,
  ],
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
          MAX_JOB_RETRIES: '3',
          MAX_QUEUE_DEPTH_PER_WORKSPACE: '2',
          MAX_QUEUE_DEPTH_GLOBAL: '3',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger => createLogger({ service: 'api-jobs-test', level: 'silent' }),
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
    { provide: JOBS_REPOSITORY_PORT, useValue: store },
    { provide: QUEUE_DISPATCHER_PORT, useValue: fakeDispatcher },
    JobsService,
    { provide: GITHUB_SYNC_LIFECYCLE_HOOK, useExisting: JobsService },
    GithubService,
  ],
})
class JobsTestModule implements OnModuleDestroy {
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

describe('Phase 4 Jobs API: Policy, Dedup, Backpressure, Lifecycle & Tenant Isolation', () => {
  let app: INestApplication;
  let baseUrl: string;
  let jobsService: JobsService;

  let cookieA: string;
  let cookieB: string;
  let cookieViewerA: string;
  let cookieDevA: string;

  let wsA: WorkspaceSummary;
  let wsB: WorkspaceSummary;

  beforeAll(async () => {
    app = await NestFactory.create(JobsTestModule, { logger: false, rawBody: true });
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    jobsService = app.get(JobsService);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    cookieA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'jobs-owner-a@example.com',
          password: 'PasswordA123!',
          displayName: 'Owner A',
        },
      })
    ).setCookie!;

    cookieB = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'jobs-owner-b@example.com',
          password: 'PasswordB123!',
          displayName: 'Owner B',
        },
      })
    ).setCookie!;

    cookieViewerA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'jobs-viewer-a@example.com',
          password: 'PasswordV123!',
          displayName: 'Viewer A',
        },
      })
    ).setCookie!;

    cookieDevA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: { email: 'jobs-dev-a@example.com', password: 'PasswordD123!', displayName: 'Dev A' },
      })
    ).setCookie!;

    wsA = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieA,
        body: { name: 'Jobs Alpha', slug: 'jobs-alpha' },
      })
    ).data;

    wsB = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieB,
        body: { name: 'Jobs Beta', slug: 'jobs-beta' },
      })
    ).data;

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'jobs-viewer-a@example.com', role: 'VIEWER' },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'jobs-dev-a@example.com', role: 'DEVELOPER' },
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
    store.syncRuns.clear();
    store.indexingJobs.clear();
    store.bugReports.clear();
    store.driveItems.clear();
    store.auditLogs.length = 0;
    fakeGithubClient.userByCode.clear();
    fakeGithubClient.installations.clear();
    fakeGithubClient.reposByInstallation.clear();
    fakeGithubClient.branchHeadCommits.clear();
    fakeDispatcher.reset();
  });

  async function setupWorkspaceRepo(
    workspaceId: string,
    cookie: string,
    oauthCode: string,
    installationId: string,
    repos: GithubRemoteRepository[],
    selectFirst = true,
  ): Promise<{ installation: GithubInstallationSummary; repositories: GithubRepositorySummary[] }> {
    fakeGithubClient.userByCode.set(oauthCode, {
      profile: { id: `u_${oauthCode}`, login: `user_${oauthCode}` },
      installationIds: [installationId],
    });
    fakeGithubClient.installations.set(installationId, {
      installationId,
      accountLogin: `org-${installationId}`,
      accountType: 'Organization',
      targetId: installationId,
      permissions: { contents: 'read' },
      suspendedAt: null,
    });
    fakeGithubClient.reposByInstallation.set(installationId, repos);

    const startRes = await apiRequest<GithubOAuthStartResponse>(
      baseUrl,
      `/workspaces/${workspaceId}/github/oauth/start`,
      { method: 'POST', cookie, body: {} },
    );
    await apiRequest<GithubIntegrationSummary>(
      baseUrl,
      `/workspaces/${workspaceId}/github/oauth/callback`,
      { method: 'POST', cookie, body: { code: oauthCode, state: startRes.data.state } },
    );
    const linkRes = await apiRequest<GithubInstallationSummary>(
      baseUrl,
      `/workspaces/${workspaceId}/github/installations`,
      { method: 'POST', cookie, body: { installationId } },
    );

    const listRes = await apiRequest<PaginatedResponse<GithubRepositorySummary>>(
      baseUrl,
      `/workspaces/${workspaceId}/github/repositories`,
      { cookie },
    );

    const outRepos: GithubRepositorySummary[] = [];
    for (const [idx, repo] of listRes.data.items.entries()) {
      if (selectFirst && idx === 0) {
        const selRes = await apiRequest<GithubRepositorySummary>(
          baseUrl,
          `/workspaces/${workspaceId}/github/repositories/${repo.id}/selection`,
          { method: 'PATCH', cookie, body: { selected: true } },
        );
        outRepos.push(selRes.data);
      } else {
        outRepos.push(repo);
      }
    }

    return { installation: linkRes.data, repositories: outRepos };
  }

  it('enforces source policy (403 unselected, 409 revoked/disconnected, 404 cross-workspace) before enqueueing', async () => {
    const { installation: instA, repositories: reposA } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_policy_a',
      '1001',
      [
        {
          id: '101',
          owner: 'acme',
          name: 'selected-repo',
          fullName: 'acme/selected-repo',
          defaultBranch: 'main',
          isPrivate: true,
        },
        {
          id: '102',
          owner: 'acme',
          name: 'unselected-repo',
          fullName: 'acme/unselected-repo',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const { repositories: reposB } = await setupWorkspaceRepo(
      wsB.id,
      cookieB,
      'code_policy_b',
      '2001',
      [
        {
          id: '201',
          owner: 'beta',
          name: 'beta-repo',
          fullName: 'beta/beta-repo',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    const selectedA = reposA.find((r) => r.name === 'selected-repo')!;
    const unselectedA = reposA.find((r) => r.name === 'unselected-repo')!;
    const repoB = reposB[0]!;

    const unselectedRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${unselectedA.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: {} },
    );
    expect(unselectedRes.status).toBe(403);

    const crossRepoRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repoB.id}/sync`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(crossRepoRes.status).toBe(404);

    store.installations.get(instA.id)!.status = 'REVOKED';
    const revokedRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${selectedA.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: {} },
    );
    expect(revokedRes.status).toBe(409);

    store.installations.get(instA.id)!.status = 'ACTIVE';
    store.integrations.get(instA.integrationId)!.status = 'DISCONNECTED';
    const discIntRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${selectedA.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: {} },
    );
    expect(discIntRes.status).toBe(409);
    expect(fakeDispatcher.dispatchedRepoSyncs).toHaveLength(0);
  });

  it('resolves branch head commit via GitHub client, deduplicates active jobs, and allows re-sync after completion', async () => {
    const { repositories } = await setupWorkspaceRepo(wsA.id, cookieA, 'code_dedup', '1002', [
      {
        id: '103',
        owner: 'acme',
        name: 'core',
        fullName: 'acme/core',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const repo = repositories[0]!;
    fakeGithubClient.branchHeadCommits.set(
      'acme/core:main',
      'deadbeef1234567890deadbeef1234567890abcd',
    );

    const first = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: {} },
    );
    expect(first.status).toBe(202);
    expect(first.data.deduplicated).toBe(false);
    expect(first.data.job.status).toBe('QUEUED');
    expect(first.data.job.commitSha).toBe('deadbeef1234567890deadbeef1234567890abcd');
    expect(first.data.job.dispatchGeneration).toBe(0);
    expect(first.data.job.bullmqJobId).toBe(`${first.data.job.id}__g0`);
    expect(first.data.job.bullmqJobId).not.toContain(':');
    expect(first.data.job.maxAttempts).toBe(4);
    expect(first.data.syncRun.targetCommitSha).toBe('deadbeef1234567890deadbeef1234567890abcd');
    expect(fakeDispatcher.dispatchedRepoSyncs).toHaveLength(1);

    const duplicate = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(duplicate.status).toBe(202);
    expect(duplicate.data.deduplicated).toBe(true);
    expect(duplicate.data.job.id).toBe(first.data.job.id);
    expect(duplicate.data.syncRun.id).toBe(first.data.syncRun.id);
    expect(fakeDispatcher.dispatchedRepoSyncs).toHaveLength(1);

    store.indexingJobs.get(first.data.job.id)!.status = 'COMPLETED';
    const afterComplete = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: {} },
    );
    expect(afterComplete.status).toBe(202);
    expect(afterComplete.data.deduplicated).toBe(false);
    expect(afterComplete.data.job.id).not.toBe(first.data.job.id);
    expect(fakeDispatcher.dispatchedRepoSyncs).toHaveLength(2);
  });

  it('enforces per-workspace and global backpressure (429) while preserving cross-workspace fairness and dedup', async () => {
    const { repositories: reposA } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_bp_a',
      '1003',
      [
        {
          id: '301',
          owner: 'acme',
          name: 'bp-a',
          fullName: 'acme/bp-a',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const { repositories: reposB } = await setupWorkspaceRepo(
      wsB.id,
      cookieB,
      'code_bp_b',
      '2003',
      [
        {
          id: '302',
          owner: 'beta',
          name: 'bp-b',
          fullName: 'beta/bp-b',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    const repoA = reposA[0]!;
    const repoB = reposB[0]!;

    const a1 = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`,
      { method: 'POST', cookie: cookieA, body: { commitSha: '1111111' } },
    );
    expect(a1.status).toBe(202);

    const a2 = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`,
      { method: 'POST', cookie: cookieA, body: { commitSha: '2222222' } },
    );
    expect(a2.status).toBe(202);

    const a3 = await apiRequest(baseUrl, `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`, {
      method: 'POST',
      cookie: cookieA,
      body: { commitSha: '3333333' },
    });
    expect(a3.status).toBe(429);

    const a1Dup = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`,
      { method: 'POST', cookie: cookieA, body: { commitSha: '1111111' } },
    );
    expect(a1Dup.status).toBe(202);
    expect(a1Dup.data.deduplicated).toBe(true);

    const b1 = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsB.id}/repositories/${repoB.id}/sync`,
      { method: 'POST', cookie: cookieB, body: { commitSha: '4444444' } },
    );
    expect(b1.status).toBe(202);

    const b2 = await apiRequest(baseUrl, `/workspaces/${wsB.id}/repositories/${repoB.id}/sync`, {
      method: 'POST',
      cookie: cookieB,
      body: { commitSha: '5555555' },
    });
    expect(b2.status).toBe(429);
  });

  it('fails closed in BullMqQueueDispatcher when REDIS_URL is unconfigured and cleans up undispatched records on dispatch error', async () => {
    const unconfiguredDispatcher = new BullMqQueueDispatcher(loadApiEnv({}));
    await expect(
      unconfiguredDispatcher.dispatchRepoSync(
        {
          id: 'job_unconf',
          workspaceId: wsA.id,
          repositoryId: 'repo_1',
          syncRunId: 'sync_1',
          jobType: 'REPO_SYNC',
          status: 'QUEUED',
          commitSha: 'abcdef1',
          branch: 'main',
          idempotencyKey: 'k',
          dispatchGeneration: 0,
          bullmqJobId: 'job_unconf__g0',
          attempts: 0,
          maxAttempts: 4,
          pauseRequested: false,
          cancelRequested: false,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          isPermanentFailure: false,
          logs: [],
          queuedAt: new Date().toISOString(),
          startedAt: null,
          completedAt: null,
          updatedAt: new Date().toISOString(),
        },
        {
          indexingJobId: 'job_unconf',
          syncRunId: 'sync_1',
          workspaceId: wsA.id,
          repositoryId: 'repo_1',
          installationId: 'inst_1',
          trigger: 'MANUAL',
          branch: 'main',
          baseCommitSha: null,
          targetCommitSha: 'abcdef1',
        },
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    const { repositories } = await setupWorkspaceRepo(wsA.id, cookieA, 'code_fail_disp', '1004', [
      {
        id: '401',
        owner: 'acme',
        name: 'rollback-repo',
        fullName: 'acme/rollback-repo',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const repo = repositories[0]!;
    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException(
      'REDIS_URL is not configured',
    );

    const failedSync = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieA, body: { commitSha: 'aaaaaaa' } },
    );
    expect(failedSync.status).toBe(503);
    expect(store.indexingJobs.size).toBe(0);
    expect(store.syncRuns.size).toBe(0);

    const retrySync = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieA, body: { commitSha: 'aaaaaaa' } },
    );
    expect(retrySync.status).toBe(202);
    expect(retrySync.data.deduplicated).toBe(false);
  });

  it('handles pause, resume (incrementing dispatchGeneration), cancel, terminal guards, and resume policy re-checks', async () => {
    const { repositories } = await setupWorkspaceRepo(wsA.id, cookieA, 'code_ctrl', '1005', [
      {
        id: '501',
        owner: 'acme',
        name: 'ctrl-repo',
        fullName: 'acme/ctrl-repo',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const repo = repositories[0]!;

    const enq1 = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: { commitSha: '1234567' } },
    );
    const job1Id = enq1.data.job.id;

    const paused1 = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job1Id}/pause`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(paused1.status).toBe(200);
    expect(paused1.data.status).toBe('PAUSED');
    expect(store.syncRuns.get(enq1.data.syncRun.id)!.status).toBe('PAUSED');

    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException('Redis transient error');
    const failedResume = await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${job1Id}/resume`, {
      method: 'POST',
      cookie: cookieDevA,
    });
    expect(failedResume.status).toBe(503);
    expect(store.indexingJobs.get(job1Id)!.status).toBe('PAUSED');
    expect(store.indexingJobs.get(job1Id)!.dispatchGeneration).toBe(0);
    expect(store.indexingJobs.get(job1Id)!.bullmqJobId).toBe(`${job1Id}__g0`);

    const resumed1 = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job1Id}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(resumed1.status).toBe(200);
    expect(resumed1.data.status).toBe('QUEUED');
    expect(resumed1.data.dispatchGeneration).toBe(1);
    expect(resumed1.data.bullmqJobId).toBe(`${job1Id}__g1`);
    expect(fakeDispatcher.dispatchedRepoSyncs.at(-1)?.bullmqJobId).toBe(`${job1Id}__g1`);

    const cancelled1 = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job1Id}/cancel`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(cancelled1.status).toBe(200);
    expect(cancelled1.data.status).toBe('CANCELLED');
    expect(cancelled1.data.completedAt).not.toBeNull();
    expect(store.syncRuns.get(enq1.data.syncRun.id)!.status).toBe('CANCELLED');

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${job1Id}/pause`, {
          method: 'POST',
          cookie: cookieDevA,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${job1Id}/resume`, {
          method: 'POST',
          cookie: cookieDevA,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${job1Id}/cancel`, {
          method: 'POST',
          cookie: cookieDevA,
        })
      ).status,
    ).toBe(409);

    const enq2 = await apiRequest<TriggerRepoSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/repositories/${repo.id}/sync`,
      { method: 'POST', cookie: cookieDevA, body: { commitSha: '7654321' } },
    );
    const job2Id = enq2.data.job.id;
    store.indexingJobs.get(job2Id)!.status = 'PROCESSING';

    const procPause = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job2Id}/pause`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(procPause.status).toBe(200);
    expect(procPause.data.status).toBe('PROCESSING');
    expect(procPause.data.pauseRequested).toBe(true);

    const procCancel = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job2Id}/cancel`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(procCancel.status).toBe(200);
    expect(procCancel.data.status).toBe('PROCESSING');
    expect(procCancel.data.cancelRequested).toBe(true);

    store.indexingJobs.get(job2Id)!.status = 'PAUSED';
    store.repositories.get(repo.id)!.selected = false;
    const resumeDeselected = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${job2Id}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(resumeDeselected.status).toBe(403);
  });

  it('computes workspace-scoped queue metrics and enforces tenant isolation & RBAC', async () => {
    const { repositories: reposA } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_metrics_a',
      '1006',
      [
        {
          id: '601',
          owner: 'acme',
          name: 'm-a',
          fullName: 'acme/m-a',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const { repositories: reposB } = await setupWorkspaceRepo(
      wsB.id,
      cookieB,
      'code_metrics_b',
      '2006',
      [
        {
          id: '602',
          owner: 'beta',
          name: 'm-b',
          fullName: 'beta/m-b',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );

    const repoA = reposA[0]!;
    const repoB = reposB[0]!;

    const jA1 = (
      await apiRequest<TriggerRepoSyncResponse>(
        baseUrl,
        `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`,
        { method: 'POST', cookie: cookieA, body: { commitSha: 'aaaa111' } },
      )
    ).data.job;
    const jA2 = (
      await apiRequest<TriggerRepoSyncResponse>(
        baseUrl,
        `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`,
        { method: 'POST', cookie: cookieA, body: { commitSha: 'bbbb222' } },
      )
    ).data.job;
    const jB1 = (
      await apiRequest<TriggerRepoSyncResponse>(
        baseUrl,
        `/workspaces/${wsB.id}/repositories/${repoB.id}/sync`,
        { method: 'POST', cookie: cookieB, body: { commitSha: 'cccc333' } },
      )
    ).data.job;

    store.indexingJobs.get(jA1.id)!.queuedAt = new Date(Date.now() - 5000);
    const storedA2 = store.indexingJobs.get(jA2.id)!;
    storedA2.status = 'COMPLETED';
    storedA2.attempts = 2;

    const metricsA = await apiRequest<QueueMetricsSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/metrics`,
      { cookie: cookieViewerA },
    );
    expect(metricsA.status).toBe(200);
    expect(metricsA.data.workspaceId).toBe(wsA.id);
    expect(metricsA.data.queued).toBe(1);
    expect(metricsA.data.completed).toBe(1);
    expect(metricsA.data.retried).toBe(1);
    expect(metricsA.data.oldestQueuedJobAgeMs).toBeGreaterThanOrEqual(4000);
    expect(metricsA.data.limits.maxQueueDepthPerWorkspace).toBe(2);

    const listA = await apiRequest<ListJobsResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs?status=COMPLETED`,
      { cookie: cookieViewerA },
    );
    expect(listA.status).toBe(200);
    expect(listA.data.total).toBe(1);
    expect(listA.data.items[0]?.id).toBe(jA2.id);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${jA1.id}`, { cookie: cookieViewerA }))
        .status,
    ).toBe(200);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/repositories/${repoA.id}/sync`, {
          method: 'POST',
          cookie: cookieViewerA,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${jA1.id}/pause`, {
          method: 'POST',
          cookie: cookieViewerA,
        })
      ).status,
    ).toBe(403);

    expect((await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs`)).status).toBe(401);
    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsB.id}/jobs`, { cookie: cookieA })).status,
    ).toBe(403);
    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${jB1.id}`, { cookie: cookieA }))
        .status,
    ).toBe(404);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${jB1.id}/cancel`, {
          method: 'POST',
          cookie: cookieA,
        })
      ).status,
    ).toBe(404);
  });

  it('executes GitHub lifecycle hooks for deselect, disconnect, and multi-workspace webhook push fanout', async () => {
    const sharedRepo: GithubRemoteRepository = {
      id: '99901',
      owner: 'shared',
      name: 'monorepo',
      fullName: 'shared/monorepo',
      defaultBranch: 'main',
      isPrivate: true,
    };
    const { installation: instA, repositories: reposA } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_hook_a',
      '9001',
      [
        sharedRepo,
        {
          id: '99902',
          owner: 'shared',
          name: 'other',
          fullName: 'shared/other',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const { repositories: reposB } = await setupWorkspaceRepo(
      wsB.id,
      cookieB,
      'code_hook_b',
      '9001',
      [sharedRepo],
    );

    const repoA1 = reposA.find((r) => r.githubRepoId === '99901')!;
    const repoA2 = reposA.find((r) => r.githubRepoId === '99902')!;
    const repoB1 = reposB[0]!;

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA2.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: true },
    });
    await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/github/repositories/${repoA1.id}/sync-policy`,
      { method: 'PATCH', cookie: cookieA, body: { mode: 'webhook' } },
    );
    await apiRequest(
      baseUrl,
      `/workspaces/${wsB.id}/github/repositories/${repoB1.id}/sync-policy`,
      { method: 'PATCH', cookie: cookieB, body: { mode: 'webhook' } },
    );

    const pushPayload = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'abcdef1234567890abcdef1234567890abcdef12',
      repository: { id: 99901, full_name: 'shared/monorepo' },
      installation: { id: 9001 },
    });
    const pushRes = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload,
      headers: {
        'x-github-delivery': 'deliv-jobs-push-1',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload),
      },
    });
    expect(pushRes.status).toBe(200);
    expect(pushRes.data.affectedWorkspaces).toBe(2);
    expect(fakeDispatcher.dispatchedRepoSyncs).toHaveLength(2);
    expect(fakeDispatcher.dispatchedRepoSyncs.every((d) => d.payload.trigger === 'WEBHOOK')).toBe(
      true,
    );

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/repositories/${repoA2.id}/sync`, {
      method: 'POST',
      cookie: cookieA,
      body: { commitSha: 'aaaaaaa' },
    });
    const jobB1 = Array.from(store.indexingJobs.values()).find((j) => j.workspaceId === wsB.id)!;
    jobB1.status = 'COMPLETED';

    const pushPayload2 = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'fedcba0987654321fedcba0987654321fedcba09',
      repository: { id: 99901, full_name: 'shared/monorepo' },
      installation: { id: 9001 },
    });
    const pushRes2 = await apiRequest<WebhookProcessResult>(baseUrl, '/webhooks/github', {
      method: 'POST',
      rawBody: pushPayload2,
      headers: {
        'x-github-delivery': 'deliv-jobs-push-2',
        'x-github-event': 'push',
        'x-hub-signature-256': signWebhookPayload(pushPayload2),
      },
    });
    expect(pushRes2.status).toBe(200);
    const jobsB = Array.from(store.indexingJobs.values()).filter((j) => j.workspaceId === wsB.id);
    expect(
      jobsB.some(
        (j) => j.commitSha === 'fedcba0987654321fedcba0987654321fedcba09' && j.status === 'QUEUED',
      ),
    ).toBe(true);

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repoA1.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: false },
    });
    const jobA1 = Array.from(store.indexingJobs.values()).find(
      (j) => j.workspaceId === wsA.id && j.repositoryId === repoA1.id,
    )!;
    const jobA2 = Array.from(store.indexingJobs.values()).find(
      (j) => j.workspaceId === wsA.id && j.repositoryId === repoA2.id,
    )!;
    expect(jobA1.status).toBe('CANCELLED');
    expect(jobA2.status).toBe('QUEUED');

    jobA2.status = 'PROCESSING';
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: instA.installationId },
    });
    expect(jobA2.cancelRequested).toBe(true);

    const directJob = await jobsService.onRepositoryDeselected(wsB.id, repoB1.id);
    expect(directJob).toBeUndefined();
    const activeJobsB = Array.from(store.indexingJobs.values()).filter(
      (j) => j.workspaceId === wsB.id && j.status === 'QUEUED',
    );
    expect(activeJobsB).toHaveLength(0);
  });

  it('generates BullMQ-valid jobIds without colons that pass BullMQ Job.validateOptions', () => {
    const bullmqJobId = buildBullmqJobId('cm4testjob01', 0);
    const nextBullmqJobId = buildBullmqJobId('cm4testjob01', 2);
    expect(bullmqJobId).toBe('cm4testjob01__g0');
    expect(nextBullmqJobId).toBe('cm4testjob01__g2');
    expect(bullmqJobId).not.toContain(':');
    expect(nextBullmqJobId).not.toContain(':');

    class TestableBullmqJob extends Job {
      checkOptions(jobData: JobJson): void {
        this.validateOptions(jobData);
      }
    }

    const fakeQueue = {
      toKey: (type: string) => `bull:atlas-repo-sync:${type}`,
      qualifiedName: 'bull:atlas-repo-sync',
      keys: {
        wait: 'bull:atlas-repo-sync:wait',
        active: 'bull:atlas-repo-sync:active',
        prioritized: 'bull:atlas-repo-sync:prioritized',
        events: 'bull:atlas-repo-sync:events',
        stalled: 'bull:atlas-repo-sync:stalled',
        limiter: 'bull:atlas-repo-sync:limiter',
        delayed: 'bull:atlas-repo-sync:delayed',
        paused: 'bull:atlas-repo-sync:paused',
        meta: 'bull:atlas-repo-sync:meta',
        pc: 'bull:atlas-repo-sync:pc',
      },
    } as unknown as Queue;

    const validJob = new TestableBullmqJob(
      fakeQueue,
      'REPO_SYNC',
      {},
      { jobId: bullmqJobId },
      bullmqJobId,
    );
    expect(() => validJob.checkOptions({ data: '{}' } as JobJson)).not.toThrow();

    const invalidColonJob = new TestableBullmqJob(
      fakeQueue,
      'REPO_SYNC',
      {},
      { jobId: 'cm4testjob01:g0' },
      'cm4testjob01:g0',
    );
    expect(() => invalidColonJob.checkOptions({ data: '{}' } as JobJson)).toThrow(
      'Custom Id cannot contain :',
    );
  });

  it('cancels QUEUED CODE_INDEX jobs and transitions linked PROCESSING SyncRun to CANCELLED across single and bulk cancellations', async () => {
    const { installation, repositories } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_ci_cancel',
      '1007',
      [
        {
          id: '701',
          owner: 'acme',
          name: 'ci-cancel-1',
          fullName: 'acme/ci-cancel-1',
          defaultBranch: 'main',
          isPrivate: true,
        },
        {
          id: '702',
          owner: 'acme',
          name: 'ci-cancel-2',
          fullName: 'acme/ci-cancel-2',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const repo1 = repositories[0]!;
    const repo2 = repositories[1]!;
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repo2.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: true },
    });

    const createCodeIndexWithProcessingSyncRun = (
      repoId: string,
      commitSha: string,
      status: JobStatus = 'QUEUED',
    ): { syncRunId: string; codeJobId: string } => {
      const now = new Date();
      const syncRunId = store.nextId('sync');
      store.syncRuns.set(syncRunId, {
        id: syncRunId,
        workspaceId: wsA.id,
        repositoryId: repoId,
        installationId: installation.id,
        trigger: 'MANUAL',
        targetBranch: 'main',
        baseCommitSha: null,
        targetCommitSha: commitSha,
        status: 'PROCESSING',
        isFullFallback: false,
        filesProcessed: 0,
        filesSkipped: 0,
        bytesProcessed: 0,
        errorCode: null,
        errorMessage: null,
        startedAt: now,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      const repoJobId = store.nextId('job');
      store.indexingJobs.set(repoJobId, {
        id: repoJobId,
        workspaceId: wsA.id,
        repositoryId: repoId,
        syncRunId,
        bugReportId: null,
        jobType: 'REPO_SYNC',
        status: 'COMPLETED',
        commitSha,
        branch: 'main',
        idempotencyKey: `${wsA.id}:${repoId}:${commitSha}:REPO_SYNC`,
        dispatchGeneration: 0,
        bullmqJobId: buildBullmqJobId(repoJobId, 0),
        attempts: 1,
        maxAttempts: 4,
        pauseRequested: false,
        cancelRequested: false,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastHeartbeatAt: null,
        nextRetryAt: null,
        errorCode: null,
        errorMessage: null,
        isPermanentFailure: false,
        logs: [],
        queuedAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });

      const codeJobId = store.nextId('job');
      store.indexingJobs.set(codeJobId, {
        id: codeJobId,
        workspaceId: wsA.id,
        repositoryId: repoId,
        syncRunId,
        bugReportId: null,
        jobType: 'CODE_INDEX',
        status,
        commitSha,
        branch: 'main',
        idempotencyKey: `${wsA.id}:${repoId}:${commitSha}:CODE_INDEX`,
        dispatchGeneration: 0,
        bullmqJobId: buildBullmqJobId(codeJobId, 0),
        attempts: 0,
        maxAttempts: 4,
        pauseRequested: false,
        cancelRequested: false,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastHeartbeatAt: null,
        nextRetryAt: null,
        errorCode: null,
        errorMessage: null,
        isPermanentFailure: false,
        logs: [],
        queuedAt: now,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      });

      return { syncRunId, codeJobId };
    };

    const direct = createCodeIndexWithProcessingSyncRun(repo1.id, '1111aaaa');
    const cancelRes = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${direct.codeJobId}/cancel`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.status).toBe('CANCELLED');
    expect(store.syncRuns.get(direct.syncRunId)!.status).toBe('CANCELLED');
    expect(store.syncRuns.get(direct.syncRunId)!.completedAt).not.toBeNull();

    const deselectCase = createCodeIndexWithProcessingSyncRun(repo1.id, '2222bbbb');
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repo1.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: false },
    });
    expect(store.indexingJobs.get(deselectCase.codeJobId)!.status).toBe('CANCELLED');
    expect(store.syncRuns.get(deselectCase.syncRunId)!.status).toBe('CANCELLED');

    const disconnectCase = createCodeIndexWithProcessingSyncRun(repo2.id, '3333cccc', 'PAUSED');
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: installation.installationId },
    });
    expect(store.indexingJobs.get(disconnectCase.codeJobId)!.status).toBe('CANCELLED');
    expect(store.syncRuns.get(disconnectCase.syncRunId)!.status).toBe('CANCELLED');
  });

  it('resumes PAUSED CODE_INDEX jobs via BullMQ payload lookup and reverts cleanly with 409 when missing', async () => {
    const { installation, repositories } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_ci_resume',
      '1008',
      [
        {
          id: '801',
          owner: 'acme',
          name: 'ci-resume',
          fullName: 'acme/ci-resume',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const repo = repositories[0]!;
    const now = new Date();
    const syncRunId = store.nextId('sync');
    store.syncRuns.set(syncRunId, {
      id: syncRunId,
      workspaceId: wsA.id,
      repositoryId: repo.id,
      installationId: installation.id,
      trigger: 'MANUAL',
      targetBranch: 'main',
      baseCommitSha: null,
      targetCommitSha: 'abcdef9999',
      status: 'PROCESSING',
      isFullFallback: true,
      filesProcessed: 0,
      filesSkipped: 0,
      bytesProcessed: 0,
      errorCode: null,
      errorMessage: null,
      startedAt: now,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const codeJobId = store.nextId('job');
    const initialBullmqId = buildBullmqJobId(codeJobId, 0);
    store.indexingJobs.set(codeJobId, {
      id: codeJobId,
      workspaceId: wsA.id,
      repositoryId: repo.id,
      syncRunId,
      bugReportId: null,
      jobType: 'CODE_INDEX',
      status: 'PAUSED',
      commitSha: 'abcdef9999',
      branch: 'main',
      idempotencyKey: `${wsA.id}:${repo.id}:abcdef9999:CODE_INDEX`,
      dispatchGeneration: 0,
      bullmqJobId: initialBullmqId,
      attempts: 1,
      maxAttempts: 4,
      pauseRequested: false,
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      isPermanentFailure: false,
      logs: [],
      queuedAt: now,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    });

    const codeIndexPayload: CodeIndexJobPayload = {
      indexingJobId: codeJobId,
      syncRunId,
      workspaceId: wsA.id,
      repositoryId: repo.id,
      installationId: installation.id,
      branch: 'main',
      baseCommitSha: null,
      targetCommitSha: 'abcdef9999',
      isFullFallback: true,
      changedFiles: [{ action: 'upsert', filePath: 'src/index.ts', blobSha: 'blob_1' }],
    };

    const missingResumeRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${codeJobId}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(missingResumeRes.status).toBe(409);
    expect(store.indexingJobs.get(codeJobId)!.status).toBe('PAUSED');
    expect(store.indexingJobs.get(codeJobId)!.dispatchGeneration).toBe(0);
    expect(store.indexingJobs.get(codeJobId)!.bullmqJobId).toBe(initialBullmqId);

    fakeDispatcher.retainedCodeIndexPayloads.set(initialBullmqId, codeIndexPayload);
    const resumeRes = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${codeJobId}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.data.status).toBe('QUEUED');
    expect(resumeRes.data.dispatchGeneration).toBe(1);
    expect(resumeRes.data.bullmqJobId).toBe(`${codeJobId}__g1`);
    expect(fakeDispatcher.dispatchedCodeIndexes).toHaveLength(1);
    expect(fakeDispatcher.dispatchedCodeIndexes[0]!.bullmqJobId).toBe(`${codeJobId}__g1`);
    expect(fakeDispatcher.dispatchedCodeIndexes[0]!.payload).toEqual(codeIndexPayload);

    const unconfigured = new BullMqQueueDispatcher(loadApiEnv({}));
    await expect(unconfigured.resumeCodeIndexJob(resumeRes.data, initialBullmqId)).rejects.toThrow(
      ServiceUnavailableException,
    );

    const configuredDispatcher = new BullMqQueueDispatcher(
      loadApiEnv({ REDIS_URL: 'redis://127.0.0.1:6379' }),
    );
    const addedCalls: Array<{ name: string; data: unknown; opts: Record<string, unknown> }> = [];
    const mockQueue = {
      getJob: async (id: string) => (id === initialBullmqId ? { data: codeIndexPayload } : null),
      add: async (name: string, data: unknown, opts: Record<string, unknown>) => {
        addedCalls.push({ name, data, opts });
      },
      close: async () => {},
    };
    (configuredDispatcher as unknown as { queues: Map<string, unknown> }).queues.set(
      ATLAS_QUEUE_NAMES.CODE_INDEX,
      mockQueue,
    );

    const reEnqueued = await configuredDispatcher.resumeCodeIndexJob(
      { ...resumeRes.data, dispatchGeneration: 2 },
      initialBullmqId,
    );
    expect(reEnqueued.bullmqJobId).toBe(`${codeJobId}__g2`);
    expect(addedCalls).toHaveLength(1);
    expect(addedCalls[0]!.opts.jobId).toBe(`${codeJobId}__g2`);
    expect(addedCalls[0]!.data).toEqual(codeIndexPayload);

    await expect(
      configuredDispatcher.resumeCodeIndexJob(resumeRes.data, `${codeJobId}__g99`),
    ).rejects.toThrow(ConflictException);
    await expect(configuredDispatcher.resumeCodeIndexJob(resumeRes.data, null)).rejects.toThrow(
      ConflictException,
    );
  });

  it('does not roll back an already-picked-up or retried job when triggerRepoSync dispatch throws', async () => {
    const { repositories } = await setupWorkspaceRepo(wsA.id, cookieA, 'code_rb_race', '1009', [
      {
        id: '901',
        owner: 'acme',
        name: 'rb-race',
        fullName: 'acme/rb-race',
        defaultBranch: 'main',
        isPrivate: true,
      },
    ]);
    const repo = repositories[0]!;

    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException('Redis response timeout');
    fakeDispatcher.onBeforeNextDispatchError = () => {
      const created = Array.from(store.indexingJobs.values()).find(
        (j) => j.repositoryId === repo.id && j.commitSha === 'dead1111',
      );
      if (created) {
        created.status = 'PROCESSING';
        created.attempts = 1;
      }
    };

    const res1 = await apiRequest(baseUrl, `/workspaces/${wsA.id}/repositories/${repo.id}/sync`, {
      method: 'POST',
      cookie: cookieA,
      body: { commitSha: 'dead1111' },
    });
    expect(res1.status).toBe(503);
    expect(store.indexingJobs.size).toBe(1);
    expect(store.syncRuns.size).toBe(1);

    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException('Redis response timeout');
    fakeDispatcher.onBeforeNextDispatchError = () => {
      const created = Array.from(store.indexingJobs.values()).find(
        (j) => j.repositoryId === repo.id && j.commitSha === 'dead2222',
      );
      if (created) {
        created.status = 'QUEUED';
        created.attempts = 1;
      }
    };

    const res2 = await apiRequest(baseUrl, `/workspaces/${wsA.id}/repositories/${repo.id}/sync`, {
      method: 'POST',
      cookie: cookieA,
      body: { commitSha: 'dead2222' },
    });
    expect(res2.status).toBe(503);
    expect(store.indexingJobs.size).toBe(2);
    expect(store.syncRuns.size).toBe(2);
  });

  it('verifies PrismaJobsRepository atomic rollback guards and CODE_INDEX SyncRun cancellation queries', async () => {
    const calls: Array<{ model: string; op: string; args: unknown }> = [];
    let deleteJobCount = 0;

    const fakeTx = {
      indexingJob: {
        deleteMany: async (args: unknown) => {
          calls.push({ model: 'indexingJob', op: 'deleteMany', args });
          return { count: deleteJobCount };
        },
        findFirst: async () => ({
          id: 'job_ci_1',
          workspaceId: 'ws_1',
          repositoryId: 'repo_1',
          syncRunId: 'sync_1',
          jobType: 'CODE_INDEX',
          status: 'QUEUED',
          commitSha: 'abc',
          branch: 'main',
          idempotencyKey: 'k',
          dispatchGeneration: 0,
          bullmqJobId: 'job_ci_1__g0',
          attempts: 0,
          maxAttempts: 4,
          pauseRequested: false,
          cancelRequested: false,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          isPermanentFailure: false,
          logs: [],
          queuedAt: new Date(),
          startedAt: null,
          completedAt: null,
          updatedAt: new Date(),
        }),
        findMany: async (args: unknown) => {
          calls.push({ model: 'indexingJob', op: 'findMany', args });
          return [{ syncRunId: 'sync_1' }];
        },
        updateMany: async (args: unknown) => {
          calls.push({ model: 'indexingJob', op: 'updateMany', args });
          return { count: 1 };
        },
      },
      syncRun: {
        deleteMany: async (args: unknown) => {
          calls.push({ model: 'syncRun', op: 'deleteMany', args });
          return { count: 1 };
        },
        updateMany: async (args: unknown) => {
          calls.push({ model: 'syncRun', op: 'updateMany', args });
          return { count: 1 };
        },
      },
    };

    const fakePrisma = {
      indexingJob: fakeTx.indexingJob,
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as PrismaClient;

    const repo = new PrismaJobsRepository(fakePrisma);

    deleteJobCount = 0;
    const skipped = await repo.rollbackUndispatchedSyncRun('ws_1', 'sync_1', 'job_1');
    expect(skipped).toBe(false);
    expect(calls[0]).toEqual({
      model: 'indexingJob',
      op: 'deleteMany',
      args: { where: { id: 'job_1', workspaceId: 'ws_1', status: 'QUEUED', attempts: 0 } },
    });
    expect(calls.some((c) => c.model === 'syncRun' && c.op === 'deleteMany')).toBe(false);

    calls.length = 0;
    deleteJobCount = 1;
    const rolledBack = await repo.rollbackUndispatchedSyncRun('ws_1', 'sync_1', 'job_1');
    expect(rolledBack).toBe(true);
    expect(calls.some((c) => c.model === 'syncRun' && c.op === 'deleteMany')).toBe(true);

    calls.length = 0;
    await repo.cancelJob('ws_1', 'job_ci_1', new Date(), {
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'job_cancel_requested',
      message: 'cancel',
    });
    const syncRunCancelCall = calls.find((c) => c.model === 'syncRun' && c.op === 'updateMany');
    expect(syncRunCancelCall).toBeDefined();
    expect(
      (syncRunCancelCall!.args as { where: { status: { in: JobStatus[] } } }).where.status.in,
    ).toEqual(['QUEUED', 'PROCESSING', 'PAUSED']);

    calls.length = 0;
    await repo.cancelJobsForRepository('ws_1', 'repo_1', new Date());
    const repoSyncUpdate = calls.find((c) => c.model === 'syncRun' && c.op === 'updateMany');
    expect(repoSyncUpdate).toBeDefined();
    expect(JSON.stringify((repoSyncUpdate!.args as { where: unknown }).where)).toContain(
      '"status":"PROCESSING"',
    );

    calls.length = 0;
    deleteJobCount = 1;
    const rolledBackAi = await repo.rollbackUndispatchedAiAnalysisJob('ws_1', 'job_ai_1');
    expect(rolledBackAi).toBe(true);
    expect(calls[0]).toEqual({
      model: 'indexingJob',
      op: 'deleteMany',
      args: {
        where: {
          id: 'job_ai_1',
          workspaceId: 'ws_1',
          jobType: 'AI_ANALYSIS',
          status: 'QUEUED',
          attempts: 0,
        },
      },
    });
  });

  it('enqueues AI_ANALYSIS jobs with atomic dedup, workspace/global backpressure, rollback, and resume', async () => {
    const first = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_1',
      mode: 'analyze',
      actorUserId: 'usr_a',
      repositoryId: null,
      commitSha: null,
      branch: null,
    });
    expect(first.deduplicated).toBe(false);
    expect(first.job.jobType).toBe('AI_ANALYSIS');
    expect(first.job.repositoryId).toBeNull();
    expect(first.job.commitSha).toBeNull();
    expect(first.job.branch).toBeNull();
    expect(first.job.maxAttempts).toBe(4);
    expect(first.job.idempotencyKey).toBe(`${wsA.id}:bug:bug_1:analyze:latest:AI_ANALYSIS`);
    expect(first.job.bullmqJobId).toBe(`${first.job.id}__g0`);
    expect(fakeDispatcher.dispatchedAiAnalyses).toHaveLength(1);
    expect(fakeDispatcher.dispatchedAiAnalyses[0]!.payload).toEqual({
      indexingJobId: first.job.id,
      workspaceId: wsA.id,
      bugReportId: 'bug_1',
      mode: 'analyze',
      actorUserId: 'usr_a',
    });

    const deduped = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_1',
      mode: 'analyze',
      actorUserId: 'usr_a',
    });
    expect(deduped.deduplicated).toBe(true);
    expect(deduped.job.id).toBe(first.job.id);
    expect(fakeDispatcher.dispatchedAiAnalyses).toHaveLength(1);

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/jobs/${first.job.id}/pause`, {
      method: 'POST',
      cookie: cookieDevA,
    });
    const resumed = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${first.job.id}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.data.status).toBe('QUEUED');
    expect(resumed.data.dispatchGeneration).toBe(1);
    expect(resumed.data.bullmqJobId).toBe(`${first.job.id}__g1`);
    expect(fakeDispatcher.dispatchedAiAnalyses).toHaveLength(2);

    const second = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_1',
      mode: 'regenerate',
      targetPatchId: 'patch_9',
      actorUserId: 'usr_a',
      repositoryId: 'repo_1',
      commitSha: 'abc1234',
      branch: 'main',
    });
    expect(second.deduplicated).toBe(false);
    expect(second.job.idempotencyKey).toBe(`${wsA.id}:bug:bug_1:regenerate:patch_9:AI_ANALYSIS`);

    await expect(
      jobsService.enqueueAiAnalysisJob({
        workspaceId: wsA.id,
        bugReportId: 'bug_2',
        mode: 'analyze',
        actorUserId: 'usr_a',
      }),
    ).rejects.toThrow(QueueBackpressureError);

    await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsB.id,
      bugReportId: 'bug_b1',
      mode: 'analyze',
      actorUserId: 'usr_b',
    });
    await expect(
      jobsService.enqueueAiAnalysisJob({
        workspaceId: wsB.id,
        bugReportId: 'bug_b2',
        mode: 'analyze',
        actorUserId: 'usr_b',
      }),
    ).rejects.toThrow(QueueBackpressureError);

    const jobToFree = store.indexingJobs.get(second.job.id)!;
    jobToFree.status = 'COMPLETED';
    const wsBJob = Array.from(store.indexingJobs.values()).find((j) => j.workspaceId === wsB.id)!;
    wsBJob.status = 'COMPLETED';

    const countBefore = store.indexingJobs.size;
    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException('Redis offline');
    await expect(
      jobsService.enqueueAiAnalysisJob({
        workspaceId: wsA.id,
        bugReportId: 'bug_rollback',
        mode: 'analyze',
        actorUserId: 'usr_a',
      }),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(store.indexingJobs.size).toBe(countBefore);
  });

  it('transitions BugReport from ANALYZING to FAILED when QUEUED or PAUSED AI_ANALYSIS jobs are cancelled via single cancel, repo deselection, or integration disconnect', async () => {
    const { installation, repositories } = await setupWorkspaceRepo(
      wsA.id,
      cookieA,
      'code_ai_cancel',
      '1010',
      [
        {
          id: '1001',
          owner: 'acme',
          name: 'ai-cancel-1',
          fullName: 'acme/ai-cancel-1',
          defaultBranch: 'main',
          isPrivate: true,
        },
        {
          id: '1002',
          owner: 'acme',
          name: 'ai-cancel-2',
          fullName: 'acme/ai-cancel-2',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    );
    const repo1 = repositories[0]!;
    const repo2 = repositories[1]!;
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repo2.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: true },
    });

    const createAnalyzingBug = (bugId: string) => {
      store.bugReports.set(bugId, {
        id: bugId,
        workspaceId: wsA.id,
        status: 'ANALYZING',
        updatedAt: new Date(),
      });
    };

    createAnalyzingBug('bug_cancel_single');
    const singleJob = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_cancel_single',
      mode: 'analyze',
      actorUserId: 'usr_a',
      repositoryId: repo1.id,
      commitSha: 'sha1',
      branch: 'main',
    });
    const cancelRes = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${singleJob.job.id}/cancel`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.status).toBe('CANCELLED');
    expect(store.bugReports.get('bug_cancel_single')!.status).toBe('FAILED');

    createAnalyzingBug('bug_still_active');
    const queuedSibling = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_still_active',
      mode: 'analyze',
      actorUserId: 'usr_a',
      repositoryId: repo1.id,
      commitSha: 'sha1',
      branch: 'main',
    });
    const processingSibling = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_still_active',
      mode: 'regenerate',
      targetPatchId: 'pat_sibling',
      actorUserId: 'usr_a',
      repositoryId: repo1.id,
      commitSha: 'sha1',
      branch: 'main',
    });
    store.indexingJobs.get(processingSibling.job.id)!.status = 'PROCESSING';

    const cancelQueuedSibling = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${queuedSibling.job.id}/cancel`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(cancelQueuedSibling.status).toBe(200);
    expect(store.bugReports.get('bug_still_active')!.status).toBe('ANALYZING');
    store.indexingJobs.get(processingSibling.job.id)!.status = 'COMPLETED';

    createAnalyzingBug('bug_cancel_deselect');
    const deselectJob = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_cancel_deselect',
      mode: 'analyze',
      actorUserId: 'usr_a',
      repositoryId: repo1.id,
      commitSha: 'sha1',
      branch: 'main',
    });
    store.indexingJobs.get(deselectJob.job.id)!.status = 'PAUSED';

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/repositories/${repo1.id}/selection`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { selected: false },
    });
    expect(store.indexingJobs.get(deselectJob.job.id)!.status).toBe('CANCELLED');
    expect(store.bugReports.get('bug_cancel_deselect')!.status).toBe('FAILED');

    createAnalyzingBug('bug_cancel_disconnect');
    const disconnectJob = await jobsService.enqueueAiAnalysisJob({
      workspaceId: wsA.id,
      bugReportId: 'bug_cancel_disconnect',
      mode: 'analyze',
      actorUserId: 'usr_a',
      repositoryId: repo2.id,
      commitSha: 'sha2',
      branch: 'main',
    });

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieA,
      body: { installationId: installation.installationId },
    });
    expect(store.indexingJobs.get(disconnectJob.job.id)!.status).toBe('CANCELLED');
    expect(store.bugReports.get('bug_cancel_disconnect')!.status).toBe('FAILED');

    const prismaCalls: Array<{ model: string; op: string; args: unknown }> = [];
    let activeAiRemainingRows: Array<{ bugReportId: string | null }> = [];
    const fakeAiTx = {
      indexingJob: {
        findFirst: async () => ({
          id: 'job_ai_prisma_1',
          workspaceId: 'ws_p1',
          repositoryId: 'repo_p1',
          syncRunId: null,
          bugReportId: 'bug_p1',
          jobType: 'AI_ANALYSIS',
          status: 'PAUSED',
          commitSha: 'sha_p1',
          branch: 'main',
          idempotencyKey: 'k_ai',
          dispatchGeneration: 0,
          bullmqJobId: 'job_ai_prisma_1__g0',
          attempts: 0,
          maxAttempts: 4,
          pauseRequested: false,
          cancelRequested: false,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          isPermanentFailure: false,
          logs: [],
          queuedAt: new Date(),
          startedAt: null,
          completedAt: null,
          updatedAt: new Date(),
        }),
        findMany: async (args: { where?: { jobType?: unknown; status?: unknown } }) => {
          prismaCalls.push({ model: 'indexingJob', op: 'findMany', args });
          if (args.where?.jobType === 'AI_ANALYSIS') {
            const statusFilter = args.where?.status as { in?: string[] } | undefined;
            if (statusFilter?.in?.includes('PROCESSING')) {
              return activeAiRemainingRows;
            }
            return [{ bugReportId: 'bug_p1' }];
          }
          return [];
        },
        updateMany: async (args: unknown) => {
          prismaCalls.push({ model: 'indexingJob', op: 'updateMany', args });
          return { count: 1 };
        },
      },
      syncRun: {
        updateMany: async () => ({ count: 0 }),
      },
      bugReport: {
        updateMany: async (args: unknown) => {
          prismaCalls.push({ model: 'bugReport', op: 'updateMany', args });
          return { count: 1 };
        },
      },
    };
    const fakeAiPrisma = {
      indexingJob: fakeAiTx.indexingJob,
      $transaction: async <T>(fn: (tx: typeof fakeAiTx) => Promise<T>): Promise<T> => fn(fakeAiTx),
    } as unknown as PrismaClient;

    const prismaJobsRepo = new PrismaJobsRepository(fakeAiPrisma);

    activeAiRemainingRows = [];
    await prismaJobsRepo.cancelJob('ws_p1', 'job_ai_prisma_1', new Date(), {
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'job_cancel_requested',
      message: 'cancel',
    });
    expect(prismaCalls.filter((c) => c.model === 'bugReport' && c.op === 'updateMany')).toEqual([
      {
        model: 'bugReport',
        op: 'updateMany',
        args: {
          where: { id: { in: ['bug_p1'] }, workspaceId: 'ws_p1', status: 'ANALYZING' },
          data: { status: 'FAILED' },
        },
      },
    ]);

    prismaCalls.length = 0;
    activeAiRemainingRows = [{ bugReportId: 'bug_p1' }];
    await prismaJobsRepo.cancelJobsForRepository('ws_p1', 'repo_p1', new Date());
    expect(prismaCalls.some((c) => c.model === 'bugReport')).toBe(false);

    prismaCalls.length = 0;
    activeAiRemainingRows = [];
    await prismaJobsRepo.cancelJobsForWorkspaceOrInstallation('ws_p1', 'inst_p1', new Date());
    expect(prismaCalls.filter((c) => c.model === 'bugReport' && c.op === 'updateMany')).toEqual([
      {
        model: 'bugReport',
        op: 'updateMany',
        args: {
          where: { id: { in: ['bug_p1'] }, workspaceId: 'ws_p1', status: 'ANALYZING' },
          data: { status: 'FAILED' },
        },
      },
    ]);
  });

  it('scopes GitHub disconnect job cancellation away from DRIVE_SYNC and supports DRIVE_SYNC dispatch/resume', async () => {
    const calls: Array<{ model: string; op: string; args: unknown }> = [];
    const fakeTx = {
      indexingJob: {
        findMany: async (args: unknown) => {
          calls.push({ model: 'indexingJob', op: 'findMany', args });
          return [];
        },
        updateMany: async (args: unknown) => {
          calls.push({ model: 'indexingJob', op: 'updateMany', args });
          return { count: 0 };
        },
      },
      syncRun: {
        updateMany: async (args: unknown) => {
          calls.push({ model: 'syncRun', op: 'updateMany', args });
          return { count: 0 };
        },
      },
      bugReport: {
        updateMany: async () => ({ count: 0 }),
      },
    };
    const fakePrisma = {
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaJobsRepository(fakePrisma);
    await prismaRepo.cancelJobsForWorkspaceOrInstallation('ws_p1', undefined, new Date());

    const updateCalls = calls.filter((c) => c.model === 'indexingJob' && c.op === 'updateMany');
    expect(updateCalls).toHaveLength(2);
    for (const call of updateCalls) {
      const where = (call.args as { where: { jobType?: { in?: JobType[] } } }).where;
      expect(where.jobType?.in).toEqual(['REPO_SYNC', 'CODE_INDEX', 'AI_ANALYSIS']);
      expect(where.jobType?.in).not.toContain('DRIVE_SYNC');
    }

    const unconfigured = new BullMqQueueDispatcher(loadApiEnv({}));
    const now = new Date();
    const driveJobId = store.nextId('job');
    const initialBullmqId = buildBullmqJobId(driveJobId, 0);
    const drivePayload: DriveSyncJobPayload = {
      indexingJobId: driveJobId,
      workspaceId: wsA.id,
      driveItemId: 'drv_item_1',
      actorUserId: 'usr_a',
    };
    const summaryForDispatch = toIndexingJobSummary({
      id: driveJobId,
      workspaceId: wsA.id,
      repositoryId: null,
      syncRunId: null,
      driveItemId: 'drv_item_1',
      jobType: 'DRIVE_SYNC',
      status: 'QUEUED',
      commitSha: null,
      branch: null,
      idempotencyKey: `${wsA.id}:drive:drv_item_1:DRIVE_SYNC`,
      dispatchGeneration: 0,
      bullmqJobId: initialBullmqId,
      attempts: 0,
      maxAttempts: 4,
      pauseRequested: false,
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      isPermanentFailure: false,
      logs: [],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    });
    expect(summaryForDispatch.driveItemId).toBe('drv_item_1');

    await expect(unconfigured.dispatchDriveSync(summaryForDispatch, drivePayload)).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      unconfigured.resumeDriveSyncJob(summaryForDispatch, initialBullmqId),
    ).rejects.toThrow(ServiceUnavailableException);

    const configuredDispatcher = new BullMqQueueDispatcher(
      loadApiEnv({ REDIS_URL: 'redis://127.0.0.1:6379' }),
    );
    const addedDriveCalls: Array<{ name: string; data: unknown; opts: Record<string, unknown> }> =
      [];
    const mockDriveQueue = {
      getJob: async (id: string) => (id === initialBullmqId ? { data: drivePayload } : null),
      add: async (name: string, data: unknown, opts: Record<string, unknown>) => {
        addedDriveCalls.push({ name, data, opts });
      },
      close: async () => {},
    };
    (configuredDispatcher as unknown as { queues: Map<string, unknown> }).queues.set(
      ATLAS_QUEUE_NAMES.DRIVE_SYNC,
      mockDriveQueue,
    );

    const dispatched = await configuredDispatcher.dispatchDriveSync(
      summaryForDispatch,
      drivePayload,
    );
    expect(dispatched.bullmqJobId).toBe(initialBullmqId);
    expect(addedDriveCalls).toHaveLength(1);
    expect(addedDriveCalls[0]!.name).toBe('DRIVE_SYNC');
    expect(addedDriveCalls[0]!.data).toEqual(drivePayload);

    const resumedDispatch = await configuredDispatcher.resumeDriveSyncJob(
      { ...summaryForDispatch, dispatchGeneration: 1 },
      initialBullmqId,
    );
    expect(resumedDispatch.bullmqJobId).toBe(`${driveJobId}__g1`);
    expect(addedDriveCalls).toHaveLength(2);
    expect(addedDriveCalls[1]!.opts.jobId).toBe(`${driveJobId}__g1`);

    await expect(configuredDispatcher.resumeDriveSyncJob(summaryForDispatch, null)).rejects.toThrow(
      ConflictException,
    );

    store.driveItems.set('drv_item_1', {
      id: 'drv_item_1',
      workspaceId: wsA.id,
      integrationId: 'int_drv_1',
      externalFileId: 'gdoc_1',
      name: 'architecture.md',
      mimeType: 'text/markdown',
      kind: 'FILE',
      selected: false,
      integrationStatus: 'DISCONNECTED',
    });
    store.indexingJobs.set(driveJobId, {
      id: driveJobId,
      workspaceId: wsA.id,
      repositoryId: null,
      syncRunId: null,
      bugReportId: null,
      driveItemId: 'drv_item_1',
      jobType: 'DRIVE_SYNC',
      status: 'PAUSED',
      commitSha: null,
      branch: null,
      idempotencyKey: `${wsA.id}:drive:drv_item_1:DRIVE_SYNC`,
      dispatchGeneration: 0,
      bullmqJobId: initialBullmqId,
      attempts: 1,
      maxAttempts: 4,
      pauseRequested: false,
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      isPermanentFailure: false,
      logs: [],
      queuedAt: now,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    });
    fakeDispatcher.retainedDriveSyncPayloads.set(initialBullmqId, drivePayload);

    const unselectedResume = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${driveJobId}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(unselectedResume.status).toBe(403);

    store.driveItems.get('drv_item_1')!.selected = true;
    const disconnectedResume = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${driveJobId}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(disconnectedResume.status).toBe(409);

    store.driveItems.get('drv_item_1')!.integrationStatus = 'ACTIVE';
    const okResume = await apiRequest<IndexingJobSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/jobs/${driveJobId}/resume`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(okResume.status).toBe(200);
    expect(okResume.data.jobType).toBe('DRIVE_SYNC');
    expect(okResume.data.driveItemId).toBe('drv_item_1');
    expect(okResume.data.dispatchGeneration).toBe(1);
    expect(okResume.data.bullmqJobId).toBe(`${driveJobId}__g1`);
    expect(fakeDispatcher.dispatchedDriveSyncs).toHaveLength(1);
    expect(fakeDispatcher.dispatchedDriveSyncs[0]!.bullmqJobId).toBe(`${driveJobId}__g1`);
  });
});
