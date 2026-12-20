import 'reflect-metadata';
import { createHmac, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Module,
  ServiceUnavailableException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  AiChatProvider,
  AiStructuredGenerationRequest,
  AiStructuredGenerationResult,
} from '@atlas/ai-sdk';
import {
  type AiAnalysisJobPayload,
  type ConversationDetailResponse,
  type DriveSyncJobPayload,
  type ListDriveItemsQuery,
  type ListGithubRepositoriesQuery,
  type ListJobsQuery,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import type {
  DriveItemKind,
  DriveSyncStatus,
  JobStatus,
  JobType,
  PrismaClient,
} from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  CodeAskResponse,
  CodeSearchResponse,
  ConversationSummary,
  DriveBrowseResponse,
  DriveDocumentChunkSummary,
  DriveIntegrationSummary,
  DriveItemSummary,
  DriveOAuthStartResponse,
  DriveStatusResponse,
  GithubRepositorySummary,
  IndexingJobLogEntry,
  IndexingJobSummary,
  ListDriveChunksResponse,
  ListDriveItemsResponse,
  MessageSummary,
  PaginatedResponse,
  QueueLimitsConfig,
  QueueMetricsSummary,
  SyncPolicyMode,
  SyncRunSummary,
  TriggerDriveSyncResponse,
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
import { CodeIntelligenceController } from '../code-intelligence/code-intelligence.controller';
import {
  CODE_INTELLIGENCE_REPOSITORY_PORT,
  type AppendMessagesInput,
  type AuthorizedCodeChunkRecord,
  type AuthorizedRepositoryInfo,
  type CodeIntelligenceRepositoryPort,
  type CreateConversationInput,
  type FindStructuralExpansionChunksInput,
  type RepositoryAuthorizationContext,
  type SearchSemanticChunksInput,
  type SemanticChunkMatch,
} from '../code-intelligence/code-intelligence.repository';
import { CodeIntelligenceService } from '../code-intelligence/code-intelligence.service';
import {
  AI_CHAT_PROVIDER_PORT,
  EMBEDDING_PROVIDER_PORT,
  RetrievalService,
} from '../code-intelligence/retrieval.service';
import { TokenEncryptionService } from '../common/crypto/token-encryption.service';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv, type ApiEnvConfig } from '../config/env.schema';
import {
  GITHUB_CLIENT_PORT,
  type GithubClientPort,
  type GithubInstallationRepositoriesPage,
  type GithubInstallationTokenResponse,
  type GithubOAuthTokenResponse,
  type GithubUserInstallationInfo,
  type GithubUserProfile,
} from '../github/github-client.service';
import { GithubController } from '../github/github.controller';
import {
  GITHUB_REPOSITORY_PORT,
  PrismaGithubRepository,
  toIntegrationSummary,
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
import {
  GITHUB_SYNC_LIFECYCLE_HOOK,
  GithubService,
  NoopGithubSyncLifecycleHook,
} from '../github/github.service';
import { JobsController } from '../jobs/jobs.controller';
import {
  DRIVE_JOBS_PORT,
  JOBS_REPOSITORY_PORT,
  toIndexingJobSummary,
  type BulkJobCancellationResult,
  type CreateAiAnalysisJobInput,
  type CreateDriveSyncJobInput,
  type CreateRepoSyncJobInput,
  type DriveItemTargetContext,
  type DriveJobsRepositoryPort,
  type EnqueueAiAnalysisRecordResult,
  type EnqueueDriveSyncRecordResult,
  type EnqueueRepoSyncRecordResult,
  type JobRepositoryTargetContext,
  type JobsRepositoryPort,
  type PreparedResumeJobResult,
} from '../jobs/jobs.repository';
import { JobsService } from '../jobs/jobs.service';
import {
  QUEUE_DISPATCHER_PORT,
  buildBullmqJobId,
  type QueueDispatchResult,
  type QueueDispatcherPort,
} from '../jobs/queue-dispatcher';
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
  DRIVE_CLIENT_PORT,
  DriveAuthError,
  DriveConfigurationError,
  DriveNotFoundError,
  DriveRateLimitError,
  DriveTransientError,
  HttpDriveClient,
  type DriveClientPort,
  type DriveOAuthTokenResponse,
  type DriveRemoteFile,
  type DriveRemoteFilesPage,
  type DriveUserProfile,
  type ListDriveRemoteFilesOptions,
} from './drive-client.service';
import { DriveController } from './drive.controller';
import {
  DRIVE_REPOSITORY_PORT,
  PrismaDriveRepository,
  toDriveDocumentChunkSummary,
  toDriveItemSummary,
  type DriveDisconnectRecordResult,
  type DriveIntegrationRecord,
  type DriveItemWithIntegrationContext,
  type DriveRepositoryPort,
  type UpdateDriveItemSelectionRecordInput,
  type UpsertDriveIntegrationInput,
  type UpsertDriveIntegrationResult,
  type UpsertSelectedDriveItemsInput,
} from './drive.repository';
import { DriveService } from './drive.service';


interface StoredDriveItemRecord {
  id: string;
  workspaceId: string;
  integrationId: string;
  externalFileId: string;
  parentExternalId: string | null;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  sourceTag: 'document';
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
}

interface StoredDriveChunkRecord {
  id: string;
  workspaceId: string;
  driveItemId: string;
  sourceTag: 'document';
  chunkIndex: number;
  content: string;
  contentHash: string;
  byteSize: number;
  createdAt: Date;
}

interface StoredCodeRepoRecord {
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

interface StoredCodeChunkRecord extends AuthorizedCodeChunkRecord {
  sourceType: 'GITHUB_CODE';
  isDeleted: boolean;
}

interface StoredIndexingJobRecord {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  bugReportId: string | null;
  driveItemId: string | null;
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

class InMemoryDriveTestStore
  implements
    AuthRepository,
    WorkspacesRepository,
    AuditLogRepository,
    GithubRepositoryPort,
    DriveRepositoryPort,
    JobsRepositoryPort,
    DriveJobsRepositoryPort,
    CodeIntelligenceRepositoryPort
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
  readonly repositories = new Map<string, StoredCodeRepoRecord>();
  readonly codeFiles = new Map<string, { id: string; workspaceId: string; repositoryId: string }>();
  readonly codeChunks = new Map<string, StoredCodeChunkRecord>();
  readonly conversations = new Map<string, ConversationSummary>();
  readonly messages = new Map<string, MessageSummary[]>();

  readonly driveItems = new Map<string, StoredDriveItemRecord>();
  readonly driveChunks = new Map<string, StoredDriveChunkRecord>();
  readonly indexingJobs = new Map<string, StoredIndexingJobRecord>();

  nextId(prefix: string): string {
    return `${prefix}_${++this.seq}`;
  }

  reset(): void {
    this.auditLogs.length = 0;
    this.integrations.clear();
    this.installations.clear();
    this.repositories.clear();
    this.codeFiles.clear();
    this.codeChunks.clear();
    this.conversations.clear();
    this.messages.clear();
    this.driveItems.clear();
    this.driveChunks.clear();
    this.indexingJobs.clear();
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
    const now = new Date();
    const user: AuthUserRecord = {
      id: this.nextId('usr'),
      email: input.email.toLowerCase(),
      displayName: input.displayName,
      passwordHash: input.passwordHash,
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
        if (ws) {
          out.push({
            ...ws,
            role: mem.role,
            createdAt: ws.createdAt.toISOString(),
            updatedAt: ws.updatedAt.toISOString(),
          });
        }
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

  async findActiveIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null>;
  async findActiveIntegration(workspaceId: string): Promise<IntegrationRecord | null>;
  async findActiveIntegration(
    _workspaceId: string,
  ): Promise<IntegrationRecord | DriveIntegrationRecord | null> {
    throw new Error('Use scoped repo wrapper');
  }
  async findActiveGithubIntegrations(workspaceId: string): Promise<IntegrationRecord[]> {
    return Array.from(this.integrations.values())
      .filter(
        (i) => i.workspaceId === workspaceId && i.provider === 'GITHUB' && i.status === 'ACTIVE',
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((i) => ({ ...i }));
  }
  async findActiveIntegrations(workspaceId: string): Promise<IntegrationRecord[]> {
    return this.findActiveGithubIntegrations(workspaceId);
  }
  async findLatestIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null>;
  async findLatestIntegration(workspaceId: string): Promise<IntegrationRecord | null>;
  async findLatestIntegration(
    _workspaceId: string,
  ): Promise<IntegrationRecord | DriveIntegrationRecord | null> {
    throw new Error('Use scoped repo wrapper');
  }
  async upsertGithubIntegration(
    input: UpsertGithubIntegrationInput,
  ): Promise<UpsertGithubIntegrationResult> {
    const now = new Date();
    const record: IntegrationRecord = {
      id: this.nextId('int_gh'),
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
    retentionDeleteAfter?: Date,
  ): Promise<void> {
    const rec = this.integrations.get(integrationId);
    if (rec && rec.workspaceId === workspaceId && rec.provider === 'GITHUB') {
      rec.status = 'DISCONNECTED';
      rec.disconnectedAt = disconnectedAt;
      rec.encryptedAccessToken = null;
      rec.encryptedRefreshToken = null;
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
    }
    for (const repo of this.repositories.values()) {
      if (repo.workspaceId === workspaceId && repo.installationId === installationRecordId) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = effectiveRetention;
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
        ids.push(inst.id);
      }
    }
    for (const repo of this.repositories.values()) {
      if (repo.workspaceId === workspaceId) {
        repo.selected = false;
        repo.deselectedAt = now;
        repo.retentionDeleteAfter = effectiveRetention;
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
      const id = this.nextId('repo');
      this.repositories.set(id, {
        id,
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
    }
    return input.repositories.length;
  }
  private toGithubRepoSummary(r: StoredCodeRepoRecord): GithubRepositorySummary {
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      installationId: r.installationId,
      githubRepoId: r.githubRepoId,
      owner: r.owner,
      name: r.name,
      fullName: r.fullName,
      defaultBranch: r.defaultBranch,
      isPrivate: r.isPrivate,
      selected: r.selected,
      syncPolicyMode: 'manual' as SyncPolicyMode,
      scheduleCron: null,
      autoSyncOnWebhook: false,
      selectedByUserId: r.selectedByUserId,
      selectedAt: r.selectedAt ? r.selectedAt.toISOString() : null,
      deselectedAt: r.deselectedAt ? r.deselectedAt.toISOString() : null,
      retentionDeleteAfter: r.retentionDeleteAfter ? r.retentionDeleteAfter.toISOString() : null,
      lastKnownCommitSha: r.lastKnownCommitSha,
      lastIndexedCommitSha: r.lastIndexedCommitSha,
      lastSyncedAt: r.lastSyncedAt ? r.lastSyncedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
  async listRepositories(
    workspaceId: string,
    query: ListGithubRepositoriesQuery,
  ): Promise<PaginatedResponse<GithubRepositorySummary>> {
    const items = Array.from(this.repositories.values())
      .filter((r) => r.workspaceId === workspaceId)
      .map((r) => this.toGithubRepoSummary(r));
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
      repository: this.toGithubRepoSummary(repo),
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
    repo.updatedAt = input.now;
    return this.toGithubRepoSummary(repo);
  }
  async updateRepositorySyncPolicy(_input: UpdateSyncPolicyRecordInput) {
    return null;
  }
  async createWebhookDelivery(_input: CreateWebhookDeliveryInput) {
    return { id: 'wh_1' };
  }
  async updateWebhookDeliveryStatus() {}
  async deleteWebhookDelivery() {}
  async findInstallationsByExternalId(): Promise<WebhookInstallationRecord[]> {
    return [];
  }
  async updateInstallationStatusFromWebhook() {
    return false;
  }
  async deselectRepositoriesRemovedFromInstallation() {
    return [];
  }
  async findEligibleRepositoriesForWebhookPush(): Promise<WebhookEligibleRepository[]> {
    return [];
  }
  async updateRepositoryLastKnownCommit() {}

  async findActiveDriveIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null> {
    const matches = Array.from(this.integrations.values())
      .filter(
        (i) =>
          i.workspaceId === workspaceId && i.provider === 'GOOGLE_DRIVE' && i.status === 'ACTIVE',
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const first = matches[0];
    return first ? ({ ...first, provider: 'GOOGLE_DRIVE' } as DriveIntegrationRecord) : null;
  }
  async findLatestDriveIntegration(workspaceId: string): Promise<DriveIntegrationRecord | null> {
    const active = await this.findActiveDriveIntegration(workspaceId);
    if (active) return active;
    const matches = Array.from(this.integrations.values())
      .filter((i) => i.workspaceId === workspaceId && i.provider === 'GOOGLE_DRIVE')
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const first = matches[0];
    return first ? ({ ...first, provider: 'GOOGLE_DRIVE' } as DriveIntegrationRecord) : null;
  }
  async upsertDriveIntegration(
    input: UpsertDriveIntegrationInput,
  ): Promise<UpsertDriveIntegrationResult> {
    const now = new Date();
    const supersededIntegrations: Array<{
      id: string;
      encryptedAccessToken: string | null;
      encryptedRefreshToken: string | null;
    }> = [];

    for (const existing of this.integrations.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.provider === 'GOOGLE_DRIVE' &&
        existing.status === 'ACTIVE' &&
        existing.providerAccountId !== input.providerAccountId
      ) {
        supersededIntegrations.push({
          id: existing.id,
          encryptedAccessToken: existing.encryptedAccessToken,
          encryptedRefreshToken: existing.encryptedRefreshToken,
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

    let target: IntegrationRecord | undefined;
    for (const existing of this.integrations.values()) {
      if (
        existing.workspaceId === input.workspaceId &&
        existing.provider === 'GOOGLE_DRIVE' &&
        existing.providerAccountId === input.providerAccountId
      ) {
        target = existing;
        break;
      }
    }

    if (target) {
      target.providerLogin = input.providerLogin;
      target.status = 'ACTIVE';
      target.scopes = input.scopes;
      target.encryptedAccessToken = input.encryptedAccessToken;
      target.encryptedRefreshToken =
        input.encryptedRefreshToken ?? target.encryptedRefreshToken ?? null;
      target.keyVersion = input.keyVersion;
      target.tokenExpiresAt = input.tokenExpiresAt;
      target.refreshTokenExpiresAt = input.refreshTokenExpiresAt;
      target.connectedByUserId = input.connectedByUserId;
      target.disconnectedAt = null;
      target.updatedAt = now;
    } else {
      target = {
        id: this.nextId('int_drv'),
        workspaceId: input.workspaceId,
        provider: 'GOOGLE_DRIVE',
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
      this.integrations.set(target.id, target);
    }

    return {
      integration: { ...target, provider: 'GOOGLE_DRIVE' },
      supersededIntegrations,
    };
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
    const rec = this.integrations.get(integrationId);
    if (
      rec &&
      rec.workspaceId === workspaceId &&
      rec.provider === 'GOOGLE_DRIVE' &&
      rec.status === 'ACTIVE'
    ) {
      rec.encryptedAccessToken = input.encryptedAccessToken;
      if (input.encryptedRefreshToken !== undefined) {
        rec.encryptedRefreshToken = input.encryptedRefreshToken;
      }
      rec.keyVersion = input.keyVersion;
      rec.tokenExpiresAt = input.tokenExpiresAt;
      rec.updatedAt = new Date();
    }
  }
  async countDriveItems(workspaceId: string): Promise<{ total: number; selected: number }> {
    let total = 0;
    let selected = 0;
    for (const item of this.driveItems.values()) {
      if (item.workspaceId === workspaceId) {
        total += 1;
        if (item.selected) selected += 1;
      }
    }
    return { total, selected };
  }
  async findItemsByExternalIds(
    workspaceId: string,
    externalFileIds: string[],
  ): Promise<DriveItemSummary[]> {
    const idSet = new Set(externalFileIds);
    return Array.from(this.driveItems.values())
      .filter((item) => item.workspaceId === workspaceId && idSet.has(item.externalFileId))
      .map(toDriveItemSummary);
  }
  async listDriveItems(
    workspaceId: string,
    query: ListDriveItemsQuery,
  ): Promise<PaginatedResponse<DriveItemSummary>> {
    const filtered = Array.from(this.driveItems.values())
      .filter((item) => {
        if (item.workspaceId !== workspaceId) return false;
        if (query.selectedOnly && !item.selected) return false;
        if (query.search && !item.name.toLowerCase().includes(query.search.toLowerCase())) {
          return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.selected) - Number(a.selected) || a.name.localeCompare(b.name));

    const total = filtered.length;
    const start = (query.page - 1) * query.perPage;
    const items = filtered.slice(start, start + query.perPage).map(toDriveItemSummary);

    return {
      items,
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
    const item = this.driveItems.get(itemId);
    if (!item || item.workspaceId !== workspaceId) {
      return null;
    }
    const integration = this.integrations.get(item.integrationId);
    if (!integration || integration.provider !== 'GOOGLE_DRIVE') {
      return null;
    }
    return {
      item: toDriveItemSummary(item),
      integrationStatus: integration.status,
    };
  }
  async upsertSelectedItems(input: UpsertSelectedDriveItemsInput): Promise<DriveItemSummary[]> {
    const saved: DriveItemSummary[] = [];
    for (const raw of input.items) {
      let existing: StoredDriveItemRecord | undefined;
      for (const candidate of this.driveItems.values()) {
        if (
          candidate.workspaceId === input.workspaceId &&
          candidate.externalFileId === raw.externalFileId
        ) {
          existing = candidate;
          break;
        }
      }
      const modifiedTime = raw.modifiedTime ? new Date(raw.modifiedTime) : null;
      if (existing) {
        existing.integrationId = input.integrationId;
        existing.parentExternalId = raw.parentExternalId ?? null;
        existing.name = raw.name;
        existing.mimeType = raw.mimeType;
        existing.kind = raw.kind ?? 'FILE';
        existing.webViewLink = raw.webViewLink ?? null;
        existing.modifiedTime = modifiedTime;
        existing.md5Checksum = raw.md5Checksum ?? null;
        existing.sizeBytes = raw.sizeBytes ?? null;
        existing.selected = true;
        existing.selectedByUserId = input.actorUserId;
        existing.selectedAt = input.now;
        existing.deselectedAt = null;
        if (existing.syncStatus === 'DISCONNECTED') {
          existing.syncStatus = 'PENDING';
          existing.errorMessage = null;
        }
        existing.updatedAt = input.now;
        saved.push(toDriveItemSummary(existing));
      } else {
        const record: StoredDriveItemRecord = {
          id: this.nextId('drv_item'),
          workspaceId: input.workspaceId,
          integrationId: input.integrationId,
          externalFileId: raw.externalFileId,
          parentExternalId: raw.parentExternalId ?? null,
          name: raw.name,
          mimeType: raw.mimeType,
          kind: raw.kind ?? 'FILE',
          sourceTag: 'document',
          webViewLink: raw.webViewLink ?? null,
          modifiedTime,
          md5Checksum: raw.md5Checksum ?? null,
          sizeBytes: raw.sizeBytes ?? null,
          selected: true,
          selectedByUserId: input.actorUserId,
          selectedAt: input.now,
          deselectedAt: null,
          syncStatus: 'PENDING',
          contentHash: null,
          extractedTextPreview: null,
          errorMessage: null,
          lastSyncedAt: null,
          createdAt: input.now,
          updatedAt: input.now,
        };
        this.driveItems.set(record.id, record);
        saved.push(toDriveItemSummary(record));
      }
    }
    return saved;
  }
  async updateDriveItemSelection(
    input: UpdateDriveItemSelectionRecordInput,
  ): Promise<DriveItemSummary | null> {
    const existing = this.driveItems.get(input.itemId);
    if (!existing || existing.workspaceId !== input.workspaceId) {
      return null;
    }
    existing.selected = input.selected;
    if (input.selected) {
      existing.selectedByUserId = input.actorUserId;
      existing.selectedAt = input.now;
      existing.deselectedAt = null;
      if (existing.syncStatus === 'DISCONNECTED') {
        existing.syncStatus = 'PENDING';
        existing.errorMessage = null;
      }
    } else {
      existing.deselectedAt = input.now;
      for (const [chunkId, chunk] of this.driveChunks.entries()) {
        if (chunk.workspaceId === input.workspaceId && chunk.driveItemId === existing.id) {
          this.driveChunks.delete(chunkId);
        }
      }
    }
    existing.updatedAt = input.now;
    return toDriveItemSummary(existing);
  }
  async listDriveItemChunks(
    workspaceId: string,
    itemId: string,
    limit: number,
  ): Promise<{ chunks: DriveDocumentChunkSummary[]; total: number }> {
    const item = this.driveItems.get(itemId);
    if (!item || item.workspaceId !== workspaceId || !item.selected) {
      return { chunks: [], total: 0 };
    }
    const integration = this.integrations.get(item.integrationId);
    if (
      !integration ||
      integration.provider !== 'GOOGLE_DRIVE' ||
      integration.status !== 'ACTIVE'
    ) {
      return { chunks: [], total: 0 };
    }
    const matched = Array.from(this.driveChunks.values())
      .filter((c) => c.workspaceId === workspaceId && c.driveItemId === itemId)
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    return {
      chunks: matched.slice(0, limit).map(toDriveDocumentChunkSummary),
      total: matched.length,
    };
  }
  async disconnectDriveIntegration(
    workspaceId: string,
    now: Date,
  ): Promise<DriveDisconnectRecordResult> {
    let disconnectedCount = 0;
    const tokensToRevoke: Array<{
      encryptedAccessToken: string | null;
      encryptedRefreshToken: string | null;
    }> = [];

    for (const integration of this.integrations.values()) {
      if (integration.workspaceId === workspaceId && integration.provider === 'GOOGLE_DRIVE') {
        if (integration.status !== 'DISCONNECTED') {
          disconnectedCount += 1;
          tokensToRevoke.push({
            encryptedAccessToken: integration.encryptedAccessToken,
            encryptedRefreshToken: integration.encryptedRefreshToken,
          });
        }
        integration.status = 'DISCONNECTED';
        integration.encryptedAccessToken = null;
        integration.encryptedRefreshToken = null;
        integration.tokenExpiresAt = null;
        integration.refreshTokenExpiresAt = null;
        integration.disconnectedAt = now;
        integration.updatedAt = now;
      }
    }

    for (const item of this.driveItems.values()) {
      if (item.workspaceId === workspaceId) {
        item.selected = false;
        item.deselectedAt = now;
        item.syncStatus = 'DISCONNECTED';
        item.updatedAt = now;
      }
    }

    for (const [chunkId, chunk] of this.driveChunks.entries()) {
      if (chunk.workspaceId === workspaceId) {
        this.driveChunks.delete(chunkId);
      }
    }

    return { disconnectedCount, tokensToRevoke };
  }

  private isActiveJobStatus(status: JobStatus): boolean {
    return status === 'QUEUED' || status === 'PROCESSING' || status === 'PAUSED';
  }
  async findRepositoryTargetContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<JobRepositoryTargetContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    const inst = this.installations.get(repo.installationId);
    const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
    if (!inst || !integration) return null;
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
  async findActiveJobByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null> {
    for (const job of this.indexingJobs.values()) {
      if (
        job.workspaceId === workspaceId &&
        job.idempotencyKey === idempotencyKey &&
        this.isActiveJobStatus(job.status)
      ) {
        return { job: toIndexingJobSummary(job), syncRun: null };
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
      if (this.isActiveJobStatus(job.status)) {
        globalActive += 1;
        if (job.workspaceId === workspaceId) workspaceActive += 1;
      }
    }
    return { globalActive, workspaceActive };
  }
  async createOrReuseRepoSyncJob(
    _input: CreateRepoSyncJobInput,
  ): Promise<EnqueueRepoSyncRecordResult> {
    throw new Error('Not needed in Drive spec');
  }
  async createOrReuseAiAnalysisJob(
    _input: CreateAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisRecordResult> {
    throw new Error('Not needed in Drive spec');
  }
  async rollbackUndispatchedSyncRun(): Promise<boolean> {
    return false;
  }
  async rollbackUndispatchedAiAnalysisJob(): Promise<boolean> {
    return false;
  }
  async listJobs(
    workspaceId: string,
    query: ListJobsQuery,
  ): Promise<{ items: IndexingJobSummary[]; total: number }> {
    const items = Array.from(this.indexingJobs.values())
      .filter((j) => j.workspaceId === workspaceId && (!query.status || j.status === query.status))
      .slice(0, query.limit)
      .map(toIndexingJobSummary);
    return { items, total: items.length };
  }
  async getJobById(workspaceId: string, jobId: string): Promise<IndexingJobSummary | null> {
    const job = this.indexingJobs.get(jobId);
    return job && job.workspaceId === workspaceId ? toIndexingJobSummary(job) : null;
  }
  async getJobWithSyncRun(workspaceId: string, jobId: string) {
    const job = this.indexingJobs.get(jobId);
    return job && job.workspaceId === workspaceId
      ? { job: toIndexingJobSummary(job), syncRun: null }
      : null;
  }
  async pauseJob(workspaceId: string, jobId: string, logEntry: IndexingJobLogEntry) {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) return null;
    if (job.status === 'QUEUED') {
      job.status = 'PAUSED';
      job.logs.push(logEntry);
    }
    return toIndexingJobSummary(job);
  }
  async prepareResumeJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<PreparedResumeJobResult | null> {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) return null;
    if (job.status !== 'PAUSED') throw new ConflictException('Job is not PAUSED');
    const previousGeneration = job.dispatchGeneration;
    const previousBullmqJobId = job.bullmqJobId;
    job.dispatchGeneration += 1;
    job.bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    job.status = 'QUEUED';
    job.logs.push(logEntry);
    return {
      job: toIndexingJobSummary(job),
      syncRun: null,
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
    if (job && job.workspaceId === workspaceId) {
      job.status = 'PAUSED';
      job.dispatchGeneration = previousGeneration;
      job.bullmqJobId = previousBullmqJobId;
    }
  }
  async cancelJob(workspaceId: string, jobId: string, now: Date, logEntry: IndexingJobLogEntry) {
    const job = this.indexingJobs.get(jobId);
    if (!job || job.workspaceId !== workspaceId) return null;
    if (job.status === 'QUEUED' || job.status === 'PAUSED') {
      job.status = 'CANCELLED';
      job.completedAt = now;
      job.logs.push(logEntry);
    }
    return toIndexingJobSummary(job);
  }
  async cancelJobsForRepository(): Promise<BulkJobCancellationResult> {
    return { cancelledCount: 0, cancelRequestedCount: 0 };
  }
  async cancelJobsForWorkspaceOrInstallation(
    workspaceId: string,
    _installationRecordId: string | undefined,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    let cancelledCount = 0;
    let cancelRequestedCount = 0;
    for (const job of this.indexingJobs.values()) {
      if (job.workspaceId !== workspaceId || job.jobType === 'DRIVE_SYNC') {
        continue;
      }
      if (job.status === 'QUEUED' || job.status === 'PAUSED') {
        job.status = 'CANCELLED';
        job.completedAt = now;
        cancelledCount += 1;
      } else if (job.status === 'PROCESSING') {
        job.cancelRequested = true;
        cancelRequestedCount += 1;
      }
    }
    return { cancelledCount, cancelRequestedCount };
  }
  async getQueueMetrics(
    workspaceId: string,
    limits: QueueLimitsConfig,
  ): Promise<QueueMetricsSummary> {
    return {
      workspaceId,
      queued: 0,
      processing: 0,
      paused: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      retried: 0,
      oldestQueuedJobAgeMs: null,
      limits,
    };
  }
  async findDriveItemTargetContext(
    workspaceId: string,
    driveItemId: string,
  ): Promise<DriveItemTargetContext | null> {
    const item = this.driveItems.get(driveItemId);
    if (!item || item.workspaceId !== workspaceId) return null;
    const integration = this.integrations.get(item.integrationId);
    if (!integration || integration.provider !== 'GOOGLE_DRIVE') return null;
    return {
      id: item.id,
      workspaceId: item.workspaceId,
      integrationId: item.integrationId,
      externalFileId: item.externalFileId,
      name: item.name,
      mimeType: item.mimeType,
      kind: item.kind,
      selected: item.selected,
      integrationStatus: integration.status,
    };
  }
  async createOrReuseDriveSyncJob(
    input: CreateDriveSyncJobInput,
  ): Promise<EnqueueDriveSyncRecordResult> {
    const existing = await this.findActiveJobByIdempotencyKey(
      input.workspaceId,
      input.idempotencyKey,
    );
    if (existing) {
      return { job: existing.job, deduplicated: true };
    }
    const now = new Date();
    const jobId = this.nextId('job_drv');
    const job: StoredIndexingJobRecord = {
      id: jobId,
      workspaceId: input.workspaceId,
      repositoryId: null,
      syncRunId: null,
      bugReportId: null,
      driveItemId: input.driveItemId,
      jobType: 'DRIVE_SYNC',
      status: 'QUEUED',
      commitSha: null,
      branch: null,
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
    return { job: toIndexingJobSummary(job), deduplicated: false };
  }
  async rollbackUndispatchedDriveSyncJob(workspaceId: string, jobId: string): Promise<boolean> {
    const job = this.indexingJobs.get(jobId);
    if (
      !job ||
      job.workspaceId !== workspaceId ||
      job.jobType !== 'DRIVE_SYNC' ||
      job.status !== 'QUEUED' ||
      job.attempts !== 0
    ) {
      return false;
    }
    this.indexingJobs.delete(jobId);
    return true;
  }
  async cancelJobsForDriveItem(
    workspaceId: string,
    driveItemId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    let cancelledCount = 0;
    let cancelRequestedCount = 0;
    for (const job of this.indexingJobs.values()) {
      if (
        job.workspaceId === workspaceId &&
        job.jobType === 'DRIVE_SYNC' &&
        job.driveItemId === driveItemId
      ) {
        if (job.status === 'QUEUED' || job.status === 'PAUSED') {
          job.status = 'CANCELLED';
          job.completedAt = now;
          cancelledCount += 1;
        } else if (job.status === 'PROCESSING') {
          job.cancelRequested = true;
          cancelRequestedCount += 1;
        }
      }
    }
    return { cancelledCount, cancelRequestedCount };
  }
  async cancelDriveJobsForWorkspace(
    workspaceId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    let cancelledCount = 0;
    let cancelRequestedCount = 0;
    for (const job of this.indexingJobs.values()) {
      if (job.workspaceId === workspaceId && job.jobType === 'DRIVE_SYNC') {
        if (job.status === 'QUEUED' || job.status === 'PAUSED') {
          job.status = 'CANCELLED';
          job.completedAt = now;
          cancelledCount += 1;
        } else if (job.status === 'PROCESSING') {
          job.cancelRequested = true;
          cancelRequestedCount += 1;
        }
      }
    }
    return { cancelledCount, cancelRequestedCount };
  }

  async findRepositoryAuthorizationContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<RepositoryAuthorizationContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    const inst = this.installations.get(repo.installationId);
    const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
    if (!inst || !integration) return null;
    return {
      id: repo.id,
      workspaceId: repo.workspaceId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      selected: repo.selected,
      lastKnownCommitSha: repo.lastKnownCommitSha,
      lastIndexedCommitSha: repo.lastIndexedCommitSha,
      installationStatus: inst.status,
      integrationStatus: integration.status,
    };
  }
  async listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<AuthorizedRepositoryInfo[]> {
    const out: AuthorizedRepositoryInfo[] = [];
    for (const repo of this.repositories.values()) {
      if (repo.workspaceId !== workspaceId || !repo.selected) continue;
      if (repositoryId && repo.id !== repositoryId) continue;
      const inst = this.installations.get(repo.installationId);
      const integration = inst ? this.integrations.get(inst.integrationId) : undefined;
      if (inst?.status === 'ACTIVE' && integration?.status === 'ACTIVE') {
        out.push({
          id: repo.id,
          workspaceId: repo.workspaceId,
          fullName: repo.fullName,
          defaultBranch: repo.defaultBranch,
          lastKnownCommitSha: repo.lastKnownCommitSha,
          lastIndexedCommitSha: repo.lastIndexedCommitSha,
        });
      }
    }
    return out;
  }
  async listAuthorizedCodeChunks(
    workspaceId: string,
    options?: { repositoryId?: string; limit?: number },
  ): Promise<AuthorizedCodeChunkRecord[]> {
    const repos = await this.listAuthorizedRepositories(workspaceId, options?.repositoryId);
    const repoIds = new Set(repos.map((r) => r.id));
    const chunks: AuthorizedCodeChunkRecord[] = [];
    for (const chunk of this.codeChunks.values()) {
      if (
        chunk.workspaceId === workspaceId &&
        chunk.sourceType === 'GITHUB_CODE' &&
        !chunk.isDeleted &&
        repoIds.has(chunk.repositoryId)
      ) {
        chunks.push({ ...chunk });
      }
    }
    return options?.limit ? chunks.slice(0, options.limit) : chunks;
  }
  async searchSemanticChunks(
    _workspaceId: string,
    _input: SearchSemanticChunksInput,
  ): Promise<SemanticChunkMatch[]> {
    return [];
  }
  async findStructuralExpansionChunks(
    _workspaceId: string,
    _input: FindStructuralExpansionChunksInput,
  ): Promise<AuthorizedCodeChunkRecord[]> {
    return [];
  }
  async createConversation(input: CreateConversationInput): Promise<ConversationSummary> {
    const now = new Date().toISOString();
    const conv: ConversationSummary = {
      id: this.nextId('conv'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      repositoryId: input.repositoryId,
      title: input.title,
      createdAt: now,
      updatedAt: now,
    };
    this.conversations.set(conv.id, conv);
    this.messages.set(conv.id, []);
    return conv;
  }
  async getConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<ConversationDetailResponse | null> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.workspaceId !== workspaceId) return null;
    return {
      conversation: conv,
      messages: this.messages.get(conversationId) ?? [],
    };
  }
  async listConversations(workspaceId: string) {
    const items = Array.from(this.conversations.values()).filter(
      (c) => c.workspaceId === workspaceId,
    );
    return { items, total: items.length };
  }
  async appendMessages(input: AppendMessagesInput): Promise<MessageSummary[]> {
    const list = this.messages.get(input.conversationId) ?? [];
    const created: MessageSummary[] = [];
    for (const item of input.messages) {
      const msg: MessageSummary = {
        id: this.nextId('msg'),
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        role: item.role,
        content: item.content,
        citations: item.citations,
        insufficientContext: item.insufficientContext,
        staleContextWarning: item.staleContextWarning,
        model: item.model,
        indexVersion: item.indexVersion,
        createdAt: new Date().toISOString(),
      };
      list.push(msg);
      created.push(msg);
    }
    this.messages.set(input.conversationId, list);
    return created;
  }
}

class FakeDriveClient implements DriveClientPort {
  tokensByCode = new Map<string, DriveOAuthTokenResponse>();
  usersByToken = new Map<string, DriveUserProfile>();
  refreshTokens = new Map<string, DriveOAuthTokenResponse>();
  filesByFolder = new Map<string, DriveRemoteFile[]>();
  revokedTokens: string[] = [];
  unconfigured = false;

  reset(): void {
    this.tokensByCode.clear();
    this.usersByToken.clear();
    this.refreshTokens.clear();
    this.filesByFolder.clear();
    this.revokedTokens.length = 0;
    this.unconfigured = false;
  }

  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    if (this.unconfigured) {
      throw new DriveConfigurationError('GOOGLE_DRIVE_CLIENT_ID is not configured');
    }
    const params = new URLSearchParams({
      client_id: 'fake-drive-client-id',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeOAuthCode(code: string): Promise<DriveOAuthTokenResponse> {
    if (this.unconfigured) {
      throw new DriveConfigurationError('GOOGLE_DRIVE_CLIENT_ID is not configured');
    }
    const res = this.tokensByCode.get(code);
    if (!res) {
      throw new DriveAuthError('Invalid OAuth authorization code');
    }
    return res;
  }

  async getAuthenticatedUser(accessToken: string): Promise<DriveUserProfile> {
    const profile = this.usersByToken.get(accessToken);
    if (!profile) {
      throw new DriveAuthError('Invalid Google Drive access token');
    }
    return profile;
  }

  async refreshAccessToken(refreshToken: string): Promise<DriveOAuthTokenResponse> {
    const res = this.refreshTokens.get(refreshToken);
    if (!res) {
      throw new DriveAuthError('Invalid refresh token');
    }
    return res;
  }

  async listFiles(
    _accessToken: string,
    options: ListDriveRemoteFilesOptions,
  ): Promise<DriveRemoteFilesPage> {
    const key = options.folderId ?? 'root';
    let files = [...(this.filesByFolder.get(key) ?? [])];
    if (options.search) {
      const needle = options.search.toLowerCase();
      files = files.filter((f) => f.name.toLowerCase().includes(needle));
    }
    const offset = options.pageToken ? Number(options.pageToken) : 0;
    const slice = files.slice(offset, offset + options.pageSize);
    const nextOffset = offset + options.pageSize;
    return {
      files: slice,
      nextPageToken: nextOffset < files.length ? String(nextOffset) : null,
    };
  }

  async revokeToken(token: string): Promise<void> {
    this.revokedTokens.push(token);
  }
}

class FakeGithubClient implements GithubClientPort {
  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    return `https://github.com/login/oauth/authorize?state=${state}&redirect_uri=${redirectUri}`;
  }
  async exchangeOAuthCode(): Promise<GithubOAuthTokenResponse> {
    return { accessToken: 'gho_fake', scopes: ['read:user'] };
  }
  async getAuthenticatedUser(): Promise<GithubUserProfile> {
    return { id: '1', login: 'octocat' };
  }
  async listUserInstallations(): Promise<GithubUserInstallationInfo[]> {
    return [];
  }
  createAppJwt(): string {
    return 'fake.jwt';
  }
  async getInstallation(): Promise<GithubUserInstallationInfo> {
    throw new Error('not used');
  }
  async createInstallationAccessToken(): Promise<GithubInstallationTokenResponse> {
    return {
      token: 'ghs_fake',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      permissions: {},
    };
  }
  async listInstallationRepositories(): Promise<GithubInstallationRepositoriesPage> {
    return { totalCount: 0, repositories: [] };
  }
  async getBranchHeadCommit(): Promise<string> {
    return 'a'.repeat(40);
  }
  async revokeOAuthToken(): Promise<void> {}
}

class FakeQueueDispatcherForDrive implements QueueDispatcherPort {
  readonly dispatchedDriveSyncs: Array<{
    jobId: string;
    bullmqJobId: string;
    payload: DriveSyncJobPayload;
  }> = [];
  failNextDispatchWith: Error | null = null;

  reset(): void {
    this.dispatchedDriveSyncs.length = 0;
    this.failNextDispatchWith = null;
  }

  async dispatchRepoSync(
    _job: IndexingJobSummary,
    _payload: RepoSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    return { bullmqJobId: 'unused' };
  }
  async resumeCodeIndexJob(): Promise<QueueDispatchResult> {
    return { bullmqJobId: 'unused' };
  }
  async dispatchAiAnalysis(
    _job: IndexingJobSummary,
    _payload: AiAnalysisJobPayload,
  ): Promise<QueueDispatchResult> {
    return { bullmqJobId: 'unused' };
  }
  async resumeAiAnalysisJob(): Promise<QueueDispatchResult> {
    return { bullmqJobId: 'unused' };
  }
  async dispatchDriveSync(
    job: IndexingJobSummary,
    payload: DriveSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      throw err;
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.dispatchedDriveSyncs.push({ jobId: job.id, bullmqJobId, payload });
    return { bullmqJobId };
  }
  async resumeDriveSyncJob(job: IndexingJobSummary): Promise<QueueDispatchResult> {
    return { bullmqJobId: buildBullmqJobId(job.id, job.dispatchGeneration) };
  }
}

class FakeAiChatProviderForIsolation implements AiChatProvider {
  readonly providerName = 'fake-test';
  readonly model = 'fake-model';
  callCount = 0;

  async generateStructured<T>(
    _request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    this.callCount += 1;
    return {
      data: {
        answer: 'Grounded answer citing only GitHub code.',
        citations: [
          {
            repository: 'acme/api',
            branch: 'main',
            commitSha: '1111222233334444555566667777888899990000',
            filePath: 'src/auth/verify.ts',
            startLine: 1,
            endLine: 5,
          },
          {
            repository: 'google-drive',
            branch: 'document',
            commitSha: 'doc',
            filePath: 'runbook.md',
            startLine: 1,
            endLine: 3,
          },
        ],
        insufficientContext: false,
        missingContextReason: null,
      } as unknown as T,
      model: this.model,
      rawText: '{}',
    };
  }
}

const ENCRYPTION_KEY = randomBytes(32).toString('base64');
const store = new InMemoryDriveTestStore();
const fakeDriveClient = new FakeDriveClient();
const fakeGithubClient = new FakeGithubClient();
const fakeDispatcher = new FakeQueueDispatcherForDrive();
const fakeAiChatProvider = new FakeAiChatProviderForIsolation();

@Module({
  controllers: [
    AuthController,
    WorkspacesController,
    GithubController,
    DriveController,
    JobsController,
    CodeIntelligenceController,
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
          GOOGLE_DRIVE_CLIENT_ID: 'drive-client-id',
          GOOGLE_DRIVE_CLIENT_SECRET: 'drive-client-secret',
          GOOGLE_DRIVE_STATE_SECRET: 'drive-state-secret-32-bytes-minimum!',
          GITHUB_STATE_SECRET: 'github-state-secret-32-bytes-minimum',
          MAX_JOB_RETRIES: '3',
          MAX_QUEUE_DEPTH_PER_WORKSPACE: '2',
          MAX_QUEUE_DEPTH_GLOBAL: '4',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger => createLogger({ service: 'api-drive-test', level: 'silent' }),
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
    {
      provide: GITHUB_REPOSITORY_PORT,
      useValue: {
        findActiveIntegration: (workspaceId: string) =>
          Promise.resolve(
            Array.from(store.integrations.values()).find(
              (i) =>
                i.workspaceId === workspaceId && i.provider === 'GITHUB' && i.status === 'ACTIVE',
            ) ?? null,
          ),
        findActiveIntegrations: (workspaceId: string) =>
          store.findActiveGithubIntegrations(workspaceId),
        findLatestIntegration: (workspaceId: string) =>
          Promise.resolve(
            Array.from(store.integrations.values()).find(
              (i) => i.workspaceId === workspaceId && i.provider === 'GITHUB',
            ) ?? null,
          ),
        upsertGithubIntegration: (input: UpsertGithubIntegrationInput) =>
          store.upsertGithubIntegration(input),
        disconnectIntegration: (workspaceId: string, integrationId: string, disconnectedAt: Date) =>
          store.disconnectIntegration(workspaceId, integrationId, disconnectedAt),
        listInstallations: (workspaceId: string) => store.listInstallations(workspaceId),
        findInstallationByExternalId: (workspaceId: string, installationId: string) =>
          store.findInstallationByExternalId(workspaceId, installationId),
        upsertInstallation: (input: UpsertGithubInstallationInput) =>
          store.upsertInstallation(input),
        disconnectInstallation: (workspaceId: string, installationRecordId: string) =>
          store.disconnectInstallation(workspaceId, installationRecordId),
        disconnectAllInstallationsForIntegration: (workspaceId: string, integrationId: string) =>
          store.disconnectAllInstallationsForIntegration(workspaceId, integrationId),
        disconnectAllInstallationsForWorkspace: (workspaceId: string) =>
          store.disconnectAllInstallationsForWorkspace(workspaceId),
        countRemainingActiveOrSuspendedInstallations: (
          workspaceId: string,
          integrationId: string,
        ) => store.countRemainingActiveOrSuspendedInstallations(workspaceId, integrationId),
        upsertCatalogRepositories: (input: UpsertCatalogRepositoriesInput) =>
          store.upsertCatalogRepositories(input),
        listRepositories: (workspaceId: string, query: ListGithubRepositoriesQuery) =>
          store.listRepositories(workspaceId, query),
        countRepositories: (workspaceId: string) => store.countRepositories(workspaceId),
        findRepositoryWithContext: (workspaceId: string, repositoryId: string) =>
          store.findRepositoryWithContext(workspaceId, repositoryId),
        updateRepositorySelection: (input: UpdateRepositorySelectionRecordInput) =>
          store.updateRepositorySelection(input),
        updateRepositorySyncPolicy: (input: UpdateSyncPolicyRecordInput) =>
          store.updateRepositorySyncPolicy(input),
        createWebhookDelivery: (input: CreateWebhookDeliveryInput) =>
          store.createWebhookDelivery(input),
        updateWebhookDeliveryStatus: () => store.updateWebhookDeliveryStatus(),
        deleteWebhookDelivery: () => store.deleteWebhookDelivery(),
        findInstallationsByExternalId: () => store.findInstallationsByExternalId(),
        updateInstallationStatusFromWebhook: () => store.updateInstallationStatusFromWebhook(),
        deselectRepositoriesRemovedFromInstallation: () =>
          store.deselectRepositoriesRemovedFromInstallation(),
        findEligibleRepositoriesForWebhookPush: () =>
          store.findEligibleRepositoriesForWebhookPush(),
        updateRepositoryLastKnownCommit: () => store.updateRepositoryLastKnownCommit(),
      } satisfies GithubRepositoryPort,
    },
    { provide: GITHUB_CLIENT_PORT, useValue: fakeGithubClient },
    { provide: JOBS_REPOSITORY_PORT, useValue: store },
    { provide: DRIVE_JOBS_PORT, useValue: store },
    { provide: QUEUE_DISPATCHER_PORT, useValue: fakeDispatcher },
    JobsService,
    { provide: GITHUB_SYNC_LIFECYCLE_HOOK, useExisting: JobsService },
    GithubService,
    {
      provide: DRIVE_REPOSITORY_PORT,
      useValue: {
        findActiveIntegration: (workspaceId: string) =>
          store.findActiveDriveIntegration(workspaceId),
        findLatestIntegration: (workspaceId: string) =>
          store.findLatestDriveIntegration(workspaceId),
        upsertDriveIntegration: (input: UpsertDriveIntegrationInput) =>
          store.upsertDriveIntegration(input),
        updateAccessToken: (workspaceId, integrationId, input) =>
          store.updateAccessToken(workspaceId, integrationId, input),
        countDriveItems: (workspaceId: string) => store.countDriveItems(workspaceId),
        findItemsByExternalIds: (workspaceId: string, externalFileIds: string[]) =>
          store.findItemsByExternalIds(workspaceId, externalFileIds),
        listDriveItems: (workspaceId: string, query: ListDriveItemsQuery) =>
          store.listDriveItems(workspaceId, query),
        findDriveItemWithContext: (workspaceId: string, itemId: string) =>
          store.findDriveItemWithContext(workspaceId, itemId),
        upsertSelectedItems: (input: UpsertSelectedDriveItemsInput) =>
          store.upsertSelectedItems(input),
        updateDriveItemSelection: (input: UpdateDriveItemSelectionRecordInput) =>
          store.updateDriveItemSelection(input),
        listDriveItemChunks: (workspaceId: string, itemId: string, limit: number) =>
          store.listDriveItemChunks(workspaceId, itemId, limit),
        disconnectDriveIntegration: (workspaceId: string, now: Date) =>
          store.disconnectDriveIntegration(workspaceId, now),
      } satisfies DriveRepositoryPort,
    },
    { provide: DRIVE_CLIENT_PORT, useValue: fakeDriveClient },
    DriveService,
    { provide: CODE_INTELLIGENCE_REPOSITORY_PORT, useValue: store },
    { provide: AI_CHAT_PROVIDER_PORT, useValue: fakeAiChatProvider },
    { provide: EMBEDDING_PROVIDER_PORT, useValue: undefined },
    RetrievalService,
    CodeIntelligenceService,
  ],
})
class DriveTestModule implements OnModuleDestroy {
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
  } = {},
): Promise<{ status: number; data: T; setCookie: string | null }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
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

describe('Phase 7 Google Drive Client & Repository Unit Checks', () => {
  it('HttpDriveClient fails closed (503) when unconfigured and calls real Drive REST/OAuth endpoints via fetch', async () => {
    const unconfiguredClient = new HttpDriveClient(loadApiEnv({}));
    expect(() =>
      unconfiguredClient.buildOAuthAuthorizeUrl('state_1', 'http://localhost:3000/cb'),
    ).toThrow(DriveConfigurationError);
    await expect(
      unconfiguredClient.exchangeOAuthCode('code_1', 'http://localhost:3000/cb'),
    ).rejects.toThrow(DriveConfigurationError);
    await expect(unconfiguredClient.refreshAccessToken('rt_1')).rejects.toThrow(
      DriveConfigurationError,
    );
    await expect(unconfiguredClient.revokeToken('tok_1')).rejects.toThrow(DriveConfigurationError);

    const configuredClient = new HttpDriveClient(
      loadApiEnv({
        GOOGLE_DRIVE_CLIENT_ID: 'client-123',
        GOOGLE_DRIVE_CLIENT_SECRET: 'secret-456',
      }),
    );

    const authUrl = new URL(
      configuredClient.buildOAuthAuthorizeUrl('st_abc', 'http://localhost:3000/ws/1/drive'),
    );
    expect(authUrl.origin).toBe('https://accounts.google.com');
    expect(authUrl.pathname).toBe('/o/oauth2/v2/auth');
    expect(authUrl.searchParams.get('scope')).toBe(
      'https://www.googleapis.com/auth/drive.readonly',
    );
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('state')).toBe('st_abc');

    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(
          JSON.stringify({
            access_token: 'ya29.access',
            refresh_token: '1//refresh',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/drive.readonly',
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/about')) {
        return new Response(
          JSON.stringify({
            user: {
              permissionId: 'perm_1',
              emailAddress: 'docs@example.com',
              displayName: 'Docs User',
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        return new Response(
          JSON.stringify({
            nextPageToken: 'next_2',
            files: [
              {
                id: 'fld_1',
                name: 'Runbooks',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['root'],
              },
              {
                id: 'doc_1',
                name: 'incident.md',
                mimeType: 'text/markdown',
                parents: ['fld_1'],
                size: '1024',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://oauth2.googleapis.com/revoke') {
        return new Response('', { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    try {
      const exchanged = await configuredClient.exchangeOAuthCode(
        'auth_code',
        'http://localhost:3000/ws/1/drive',
      );
      expect(exchanged.accessToken).toBe('ya29.access');
      expect(exchanged.refreshToken).toBe('1//refresh');
      expect(exchanged.scopes).toEqual(['https://www.googleapis.com/auth/drive.readonly']);

      const user = await configuredClient.getAuthenticatedUser('ya29.access');
      expect(user).toEqual({
        accountId: 'perm_1',
        email: 'docs@example.com',
        displayName: 'Docs User',
      });

      const page = await configuredClient.listFiles('ya29.access', {
        folderId: "fld'1",
        search: "inc\\ident's",
        pageSize: 25,
      });
      expect(page.nextPageToken).toBe('next_2');
      expect(page.files).toHaveLength(2);
      expect(page.files[0]!.kind).toBe('FOLDER');
      expect(page.files[1]!.kind).toBe('FILE');
      expect(page.files[1]!.sizeBytes).toBe(1024);

      const filesCallUrl = new URL(calls.find((c) => c.url.includes('/drive/v3/files'))!.url);
      expect(filesCallUrl.searchParams.get('q')).toBe(
        `trashed = false and 'fld\\'1' in parents and name contains 'inc\\\\ident\\'s'`,
      );

      await configuredClient.revokeToken('1//refresh');
      expect(calls.some((c) => c.url === 'https://oauth2.googleapis.com/revoke')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () =>
      new Response('', { status: 429, headers: { 'retry-after': '12' } })) as typeof fetch;
    try {
      await expect(configuredClient.refreshAccessToken('rt')).rejects.toThrow(DriveRateLimitError);
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
    try {
      await expect(configuredClient.getAuthenticatedUser('bad')).rejects.toThrow(DriveAuthError);
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
    try {
      await expect(configuredClient.listFiles('tok', { pageSize: 10 })).rejects.toThrow(
        DriveNotFoundError,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
    try {
      await expect(configuredClient.listFiles('tok', { pageSize: 10 })).rejects.toThrow(
        DriveTransientError,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('scopes PrismaGithubRepository and PrismaDriveRepository queries strictly by provider and deletes chunks on deselect/disconnect', async () => {
    const calls: Array<{ model: string; op: string; args: unknown }> = [];
    const fakeTx = {
      integration: {
        findMany: async (args: unknown) => {
          calls.push({ model: 'integration', op: 'findMany', args });
          return [];
        },
        updateMany: async (args: unknown) => {
          calls.push({ model: 'integration', op: 'updateMany', args });
          return { count: 1 };
        },
      },
      driveItem: {
        findFirst: async () => ({
          id: 'drv_1',
          workspaceId: 'ws_1',
          integrationId: 'int_1',
          externalFileId: 'ext_1',
          parentExternalId: null,
          name: 'doc.md',
          mimeType: 'text/markdown',
          kind: 'FILE',
          sourceTag: 'document',
          webViewLink: null,
          modifiedTime: null,
          md5Checksum: null,
          sizeBytes: 10,
          selected: true,
          selectedByUserId: 'usr_1',
          selectedAt: new Date(),
          deselectedAt: null,
          syncStatus: 'INDEXED',
          contentHash: null,
          extractedTextPreview: null,
          errorMessage: null,
          lastSyncedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        update: async (args: unknown) => {
          calls.push({ model: 'driveItem', op: 'update', args });
          return {
            ...(await fakeTx.driveItem.findFirst()),
            selected: false,
            deselectedAt: new Date(),
          };
        },
        updateMany: async (args: unknown) => {
          calls.push({ model: 'driveItem', op: 'updateMany', args });
          return { count: 1 };
        },
      },
      driveDocumentChunk: {
        deleteMany: async (args: unknown) => {
          calls.push({ model: 'driveDocumentChunk', op: 'deleteMany', args });
          return { count: 2 };
        },
      },
      githubRepository: {
        updateMany: async (args: unknown) => {
          calls.push({ model: 'githubRepository', op: 'updateMany', args });
          return { count: 0 };
        },
      },
    };
    const fakePrisma = {
      integration: fakeTx.integration,
      driveDocumentChunk: {
        count: async (args: unknown) => {
          calls.push({ model: 'driveDocumentChunk', op: 'count', args });
          return 0;
        },
        findMany: async (args: unknown) => {
          calls.push({ model: 'driveDocumentChunk', op: 'findMany', args });
          return [];
        },
      },
      $transaction: async <T>(arg: unknown): Promise<T> => {
        if (typeof arg === 'function') {
          return (arg as (tx: typeof fakeTx) => Promise<T>)(fakeTx);
        }
        return Promise.all(arg as Promise<unknown>[]) as unknown as T;
      },
    } as unknown as PrismaClient;

    const githubRepo = new PrismaGithubRepository(fakePrisma);
    await githubRepo.disconnectIntegration('ws_1', 'int_gh_1', new Date());
    expect(calls[0]).toEqual({
      model: 'integration',
      op: 'updateMany',
      args: {
        where: { id: 'int_gh_1', workspaceId: 'ws_1', provider: 'GITHUB' },
        data: expect.objectContaining({ status: 'DISCONNECTED', encryptedAccessToken: null }),
      },
    });
    expect(() =>
      toIntegrationSummary({
        id: 'int_drv',
        workspaceId: 'ws_1',
        provider: 'GOOGLE_DRIVE',
        providerAccountId: 'acc',
        providerLogin: 'doc@example.com',
        status: 'ACTIVE',
        scopes: [],
        encryptedAccessToken: null,
        encryptedRefreshToken: null,
        keyVersion: 'v1',
        tokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        connectedByUserId: null,
        disconnectedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ).toThrow(/Expected GITHUB integration provider/);

    calls.length = 0;
    const driveRepo = new PrismaDriveRepository(fakePrisma);
    await driveRepo.updateDriveItemSelection({
      workspaceId: 'ws_1',
      itemId: 'drv_1',
      selected: false,
      actorUserId: 'usr_1',
      now: new Date(),
    });
    expect(calls.some((c) => c.model === 'driveDocumentChunk' && c.op === 'deleteMany')).toBe(true);

    calls.length = 0;
    await driveRepo.disconnectDriveIntegration('ws_1', new Date());
    const integrationUpdate = calls.find(
      (c) => c.model === 'integration' && c.op === 'updateMany',
    )!;
    expect((integrationUpdate.args as { where: { provider: string } }).where.provider).toBe(
      'GOOGLE_DRIVE',
    );
    expect(
      calls.some(
        (c) =>
          c.model === 'driveDocumentChunk' &&
          c.op === 'deleteMany' &&
          (c.args as { where: { workspaceId: string } }).where.workspaceId === 'ws_1',
      ),
    ).toBe(true);

    calls.length = 0;
    await driveRepo.listDriveItemChunks('ws_1', 'drv_1', 20);
    const chunkFindMany = calls.find(
      (c) => c.model === 'driveDocumentChunk' && c.op === 'findMany',
    )!;
    expect(chunkFindMany.args).toEqual({
      where: {
        workspaceId: 'ws_1',
        driveItemId: 'drv_1',
        driveItem: {
          workspaceId: 'ws_1',
          selected: true,
          integration: {
            workspaceId: 'ws_1',
            provider: 'GOOGLE_DRIVE',
            status: 'ACTIVE',
          },
        },
      },
      orderBy: { chunkIndex: 'asc' },
      take: 20,
    });
  });
});

describe('Phase 7 Google Drive API: OAuth, Explicit Selection, Disconnect, Tenant & Source Isolation', () => {
  let app: INestApplication;
  let baseUrl: string;
  let tokenEncryption: TokenEncryptionService;
  let retrievalService: RetrievalService;

  let cookieOwnerA: string;
  let cookieDevA: string;
  let cookieViewerA: string;
  let cookieOwnerB: string;

  let wsA: WorkspaceSummary;
  let wsB: WorkspaceSummary;

  beforeAll(async () => {
    app = await NestFactory.create(DriveTestModule, { logger: false });
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    tokenEncryption = app.get(TokenEncryptionService);
    retrievalService = app.get(RetrievalService);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    cookieOwnerA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'drive-owner-a@example.com',
          password: 'PasswordA123!',
          displayName: 'Drive Owner A',
        },
      })
    ).setCookie!;

    cookieDevA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'drive-dev-a@example.com',
          password: 'PasswordD123!',
          displayName: 'Drive Dev A',
        },
      })
    ).setCookie!;

    cookieViewerA = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'drive-viewer-a@example.com',
          password: 'PasswordV123!',
          displayName: 'Drive Viewer A',
        },
      })
    ).setCookie!;

    cookieOwnerB = (
      await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
        method: 'POST',
        body: {
          email: 'drive-owner-b@example.com',
          password: 'PasswordB123!',
          displayName: 'Drive Owner B',
        },
      })
    ).setCookie!;

    wsA = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieOwnerA,
        body: { name: 'Drive Alpha', slug: 'drive-alpha' },
      })
    ).data;

    wsB = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieOwnerB,
        body: { name: 'Drive Beta', slug: 'drive-beta' },
      })
    ).data;

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: { email: 'drive-dev-a@example.com', role: 'DEVELOPER' },
    });
    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: { email: 'drive-viewer-a@example.com', role: 'VIEWER' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.reset();
    fakeDriveClient.reset();
    fakeDispatcher.reset();
    fakeAiChatProvider.callCount = 0;
  });

  async function connectWorkspaceDrive(
    workspaceId: string,
    cookie: string,
    email = 'docs@acme.dev',
  ) {
    const startRes = await apiRequest<DriveOAuthStartResponse>(
      baseUrl,
      `/workspaces/${workspaceId}/drive/oauth/start`,
      { method: 'POST', cookie, body: {} },
    );
    expect(startRes.status).toBe(200);

    const code = `code_${workspaceId}_${Math.random().toString(36).slice(2)}`;
    const accessToken = `ya29.access_${workspaceId}`;
    const refreshToken = `1//refresh_${workspaceId}`;
    fakeDriveClient.tokensByCode.set(code, {
      accessToken,
      refreshToken,
      expiresIn: 3600,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
    fakeDriveClient.usersByToken.set(accessToken, {
      accountId: `perm_${workspaceId}`,
      email,
      displayName: 'Workspace Docs',
    });

    const cbRes = await apiRequest<DriveIntegrationSummary>(
      baseUrl,
      `/workspaces/${workspaceId}/drive/oauth/callback`,
      {
        method: 'POST',
        cookie,
        body: { code, state: startRes.data.state },
      },
    );
    expect(cbRes.status).toBe(200);
    return { integration: cbRes.data, accessToken, refreshToken, state: startRes.data.state };
  }

  it('validates OAuth state tampering/cross-workspace/cross-user, encrypts tokens with workspaceId AAD, and fails closed 503 when unconfigured', async () => {
    fakeDriveClient.unconfigured = true;
    const unconfiguredStart = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/oauth/start`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: {},
    });
    expect(unconfiguredStart.status).toBe(503);
    fakeDriveClient.unconfigured = false;

    const devStart = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/oauth/start`, {
      method: 'POST',
      cookie: cookieDevA,
      body: {},
    });
    expect(devStart.status).toBe(403);

    const badRedirect = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/oauth/start`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: { redirectUri: 'https://evil.example.com/steal' },
    });
    expect(badRedirect.status).toBe(400);

    const startRes = await apiRequest<DriveOAuthStartResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/oauth/start`,
      { method: 'POST', cookie: cookieOwnerA, body: {} },
    );
    expect(startRes.status).toBe(200);
    expect(startRes.data.authorizeUrl).toContain('accounts.google.com/o/oauth2/v2/auth');

    const tampered = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/oauth/callback`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: { code: 'abc', state: `${startRes.data.state}tamper` },
    });
    expect(tampered.status).toBe(400);

    const crossWs = await apiRequest(baseUrl, `/workspaces/${wsB.id}/drive/oauth/callback`, {
      method: 'POST',
      cookie: cookieOwnerB,
      body: { code: 'abc', state: startRes.data.state },
    });
    expect(crossWs.status).toBe(400);

    const crossUser = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/oauth/callback`, {
      method: 'POST',
      cookie: cookieOwnerB,
      body: { code: 'abc', state: startRes.data.state },
    });
    expect(crossUser.status).toBe(403);

    fakeDriveClient.tokensByCode.set('valid_code_1', {
      accessToken: 'ya29.secret_access_1',
      refreshToken: '1//secret_refresh_1',
      expiresIn: 3600,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
    fakeDriveClient.usersByToken.set('ya29.secret_access_1', {
      accountId: 'perm_wsA',
      email: 'drive-user@acme.dev',
      displayName: 'Drive User',
    });

    const callbackRes = await apiRequest<DriveIntegrationSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/oauth/callback`,
      {
        method: 'POST',
        cookie: cookieOwnerA,
        body: { code: 'valid_code_1', state: startRes.data.state },
      },
    );
    expect(callbackRes.status).toBe(200);
    expect(callbackRes.data.provider).toBe('GOOGLE_DRIVE');
    expect(callbackRes.data.status).toBe('ACTIVE');
    expect(JSON.stringify(callbackRes.data)).not.toContain('ya29.secret_access_1');
    expect(JSON.stringify(callbackRes.data)).not.toContain('1//secret_refresh_1');

    const storedIntegration = store.integrations.get(callbackRes.data.id)!;
    expect(storedIntegration.encryptedAccessToken).toBeTruthy();
    expect(storedIntegration.encryptedRefreshToken).toBeTruthy();
    expect(storedIntegration.encryptedAccessToken).not.toContain('ya29.secret_access_1');
    expect(tokenEncryption.decrypt(storedIntegration.encryptedAccessToken!, wsA.id)).toBe(
      'ya29.secret_access_1',
    );
    expect(() =>
      tokenEncryption.decrypt(storedIntegration.encryptedAccessToken!, wsB.id),
    ).toThrow();
  });

  it('enforces explicit selection, bounded folder child selection, sync gating, secret redaction, disconnect wiping, and GitHub-disconnect isolation', async () => {
    await connectWorkspaceDrive(wsA.id, cookieOwnerA);

    fakeDriveClient.filesByFolder.set('root', [
      {
        externalFileId: 'fld_runbooks',
        parentExternalId: null,
        name: 'Runbooks',
        mimeType: 'application/vnd.google-apps.folder',
        kind: 'FOLDER',
        webViewLink: 'https://drive.google.com/drive/folders/fld_runbooks',
        modifiedTime: '2026-12-18T10:00:00.000Z',
        md5Checksum: null,
        sizeBytes: null,
      },
      {
        externalFileId: 'doc_unselected',
        parentExternalId: null,
        name: 'unselected-notes.md',
        mimeType: 'text/markdown',
        kind: 'FILE',
        webViewLink: null,
        modifiedTime: null,
        md5Checksum: 'abc',
        sizeBytes: 256,
      },
    ]);
    fakeDriveClient.filesByFolder.set('fld_runbooks', [
      {
        externalFileId: 'doc_child_1',
        parentExternalId: 'fld_runbooks',
        name: 'auth-runbook.md',
        mimeType: 'text/markdown',
        kind: 'FILE',
        webViewLink: null,
        modifiedTime: null,
        md5Checksum: 'def',
        sizeBytes: 512,
      },
      {
        externalFileId: 'fld_nested_sub',
        parentExternalId: 'fld_runbooks',
        name: 'NestedSubfolder',
        mimeType: 'application/vnd.google-apps.folder',
        kind: 'FOLDER',
        webViewLink: null,
        modifiedTime: null,
        md5Checksum: null,
        sizeBytes: null,
      },
    ]);
    fakeDriveClient.filesByFolder.set('fld_nested_sub', [
      {
        externalFileId: 'doc_grandchild_should_not_auto_select',
        parentExternalId: 'fld_nested_sub',
        name: 'deep-secret.txt',
        mimeType: 'text/plain',
        kind: 'FILE',
        webViewLink: null,
        modifiedTime: null,
        md5Checksum: null,
        sizeBytes: 128,
      },
    ]);

    const browseRes = await apiRequest<DriveBrowseResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/browse?pageSize=10`,
      { cookie: cookieDevA },
    );
    expect(browseRes.status).toBe(200);
    expect(browseRes.data.items).toHaveLength(2);
    expect(browseRes.data.items.every((item) => item.selected === false)).toBe(true);
    expect(store.driveItems.size).toBe(0);

    const selectRes = await apiRequest<DriveItemSummary[]>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/select`,
      {
        method: 'POST',
        cookie: cookieDevA,
        body: {
          includeDirectChildren: true,
          items: [
            {
              externalFileId: 'fld_runbooks',
              name: 'Runbooks',
              mimeType: 'application/vnd.google-apps.folder',
              kind: 'FOLDER',
            },
          ],
        },
      },
    );
    expect(selectRes.status).toBe(200);
    const selectedExtIds = selectRes.data.map((i) => i.externalFileId);
    expect(selectedExtIds).toContain('fld_runbooks');
    expect(selectedExtIds).toContain('doc_child_1');
    expect(selectedExtIds).not.toContain('doc_grandchild_should_not_auto_select');
    expect(selectRes.data.every((i) => i.sourceTag === 'document')).toBe(true);
    expect(selectRes.data.every((i) => i.sourceType === 'GOOGLE_DRIVE_DOCUMENT')).toBe(true);

    const childItem = selectRes.data.find((i) => i.externalFileId === 'doc_child_1')!;

    const syncRes1 = await apiRequest<TriggerDriveSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/sync`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(syncRes1.status).toBe(202);
    expect(syncRes1.data.deduplicated).toBe(false);
    expect(syncRes1.data.job.jobType).toBe('DRIVE_SYNC');
    expect(syncRes1.data.job.driveItemId).toBe(childItem.id);
    expect(fakeDispatcher.dispatchedDriveSyncs).toHaveLength(1);

    const syncRes2 = await apiRequest<TriggerDriveSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/sync`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(syncRes2.status).toBe(202);
    expect(syncRes2.data.deduplicated).toBe(true);
    expect(syncRes2.data.job.id).toBe(syncRes1.data.job.id);
    expect(fakeDispatcher.dispatchedDriveSyncs).toHaveLength(1);

    const ghInt = await store.upsertGithubIntegration({
      workspaceId: wsA.id,
      providerAccountId: 'gh_1',
      providerLogin: 'octocat',
      scopes: ['read:user'],
      encryptedAccessToken: tokenEncryption.encrypt('gho_tok', wsA.id).ciphertext,
      encryptedRefreshToken: null,
      keyVersion: 'v1',
      tokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      connectedByUserId: 'usr_1',
    });
    const ghInst = await store.upsertInstallation({
      workspaceId: wsA.id,
      integrationId: ghInt.integration.id,
      installationId: '555',
      accountLogin: 'acme',
      accountType: 'Organization',
      targetId: '555',
      permissions: { contents: 'read' },
      status: 'ACTIVE',
      suspendedAt: null,
    });
    await store.upsertCatalogRepositories({
      workspaceId: wsA.id,
      installationRecordId: ghInst.id,
      repositories: [
        {
          id: '999',
          owner: 'acme',
          name: 'api',
          fullName: 'acme/api',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    });

    const ghDisconnectRes = await apiRequest(baseUrl, `/workspaces/${wsA.id}/github/disconnect`, {
      method: 'POST',
      cookie: cookieOwnerA,
      body: {},
    });
    expect(ghDisconnectRes.status).toBe(200);

    const driveStatusAfterGhDisconnect = await apiRequest<DriveStatusResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/status`,
      { cookie: cookieViewerA },
    );
    expect(driveStatusAfterGhDisconnect.data.connected).toBe(true);
    expect(store.indexingJobs.get(syncRes1.data.job.id)!.status).toBe('QUEUED');

    const chunkId = store.nextId('drv_chk');
    store.driveChunks.set(chunkId, {
      id: chunkId,
      workspaceId: wsA.id,
      driveItemId: childItem.id,
      sourceTag: 'document',
      chunkIndex: 0,
      content:
        'Runbook note: never hardcode sk-' + 'proj-1234567890abcdefghij or Bearer my_secret_token_999',
      contentHash: 'hash_1',
      byteSize: 80,
      createdAt: new Date(),
    });

    const chunksRes = await apiRequest<ListDriveChunksResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/chunks`,
      { cookie: cookieViewerA },
    );
    expect(chunksRes.status).toBe(200);
    expect(chunksRes.data.items).toHaveLength(1);
    expect(chunksRes.data.items[0]!.sourceTag).toBe('document');
    expect(chunksRes.data.items[0]!.sourceType).toBe('GOOGLE_DRIVE_DOCUMENT');
    expect(chunksRes.data.items[0]!.content).not.toContain('sk-' + 'proj-1234567890abcdefghij');
    expect(chunksRes.data.items[0]!.content).not.toContain('my_secret_token_999');

    const deselectRes = await apiRequest<DriveItemSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/selection`,
      {
        method: 'PATCH',
        cookie: cookieDevA,
        body: { selected: false },
      },
    );
    expect(deselectRes.status).toBe(200);
    expect(deselectRes.data.selected).toBe(false);
    expect(store.driveChunks.size).toBe(0);
    expect(store.indexingJobs.get(syncRes1.data.job.id)!.status).toBe('CANCELLED');

    const syncAfterDeselect = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/sync`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(syncAfterDeselect.status).toBe(403);

    const chunksAfterDeselect = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/chunks`,
      { cookie: cookieViewerA },
    );
    expect(chunksAfterDeselect.status).toBe(403);

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/items/${childItem.id}/selection`, {
      method: 'PATCH',
      cookie: cookieDevA,
      body: { selected: true },
    });
    const activeDriveInt = (await store.findActiveDriveIntegration(wsA.id))!;
    const rawInt = store.integrations.get(activeDriveInt.id)!;
    rawInt.tokenExpiresAt = new Date(Date.now() - 5_000);
    fakeDriveClient.refreshTokens.set(`1//refresh_${wsA.id}`, {
      accessToken: 'ya29.refreshed_access',
      expiresIn: 3600,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
    const refreshedBrowse = await apiRequest<DriveBrowseResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/browse`,
      { cookie: cookieDevA },
    );
    expect(refreshedBrowse.status).toBe(200);
    expect(tokenEncryption.decrypt(rawInt.encryptedAccessToken!, wsA.id)).toBe(
      'ya29.refreshed_access',
    );

    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/status`, { cookie: cookieOwnerB }))
        .status,
    ).toBe(403);
    expect(
      (await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/browse`, { cookie: cookieOwnerB }))
        .status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsB.id}/drive/items/${childItem.id}/sync`, {
          method: 'POST',
          cookie: cookieOwnerB,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${wsB.id}/drive/items/${childItem.id}/chunks`, {
          cookie: cookieOwnerB,
        })
      ).status,
    ).toBe(404);

    const activeSync = await apiRequest<TriggerDriveSyncResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/${childItem.id}/sync`,
      { method: 'POST', cookie: cookieDevA },
    );
    expect(activeSync.status).toBe(202);

    const disconnectRes = await apiRequest<DriveStatusResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/disconnect`,
      { method: 'POST', cookie: cookieOwnerA },
    );
    expect(disconnectRes.status).toBe(200);
    expect(disconnectRes.data.connected).toBe(false);
    expect(disconnectRes.data.selectedItemCount).toBe(0);
    expect(rawInt.status).toBe('DISCONNECTED');
    expect(rawInt.encryptedAccessToken).toBeNull();
    expect(rawInt.encryptedRefreshToken).toBeNull();
    expect(store.indexingJobs.get(activeSync.data.job.id)!.status).toBe('CANCELLED');
    expect(fakeDriveClient.revokedTokens).toContain(`1//refresh_${wsA.id}`);

    const browseAfterDisconnect = await apiRequest(baseUrl, `/workspaces/${wsA.id}/drive/browse`, {
      cookie: cookieDevA,
    });
    expect(browseAfterDisconnect.status).toBe(409);

    const itemsList = await apiRequest<ListDriveItemsResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items`,
      { cookie: cookieViewerA },
    );
    expect(itemsList.status).toBe(200);
    expect(itemsList.data.items.every((i) => i.syncStatus === 'DISCONNECTED' && !i.selected)).toBe(
      true,
    );
  });

  it('Source-Isolation Proof: RetrievalService and Code Intelligence (search & ask) NEVER return or cite Drive document chunks', async () => {
    await connectWorkspaceDrive(wsA.id, cookieOwnerA);

    const selectedDocs = await apiRequest<DriveItemSummary[]>(
      baseUrl,
      `/workspaces/${wsA.id}/drive/items/select`,
      {
        method: 'POST',
        cookie: cookieDevA,
        body: {
          items: [
            {
              externalFileId: 'doc_iso_1',
              name: 'runbook.md',
              mimeType: 'text/markdown',
              kind: 'FILE',
            },
          ],
        },
      },
    );
    expect(selectedDocs.status).toBe(200);
    const driveItem = selectedDocs.data[0]!;
    expect(driveItem.sourceTag).toBe('document');

    store.driveChunks.set('drv_chunk_iso_1', {
      id: 'drv_chunk_iso_1',
      workspaceId: wsA.id,
      driveItemId: driveItem.id,
      sourceTag: 'document',
      chunkIndex: 0,
      content: 'verifyOAuthToken handles session verification in runbook.md lines 1-5.',
      contentHash: 'hash_doc_iso',
      byteSize: 70,
      createdAt: new Date(),
    });

    const retrievalWithoutCode = await retrievalService.retrieve(wsA.id, {
      query: 'verifyOAuthToken',
      limit: 10,
    });
    expect(retrievalWithoutCode.chunks).toEqual([]);
    expect(retrievalWithoutCode.hits).toEqual([]);

    const searchEmpty = await apiRequest<CodeSearchResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/code-intelligence/search?q=verifyOAuthToken`,
      { cookie: cookieViewerA },
    );
    expect(searchEmpty.status).toBe(200);
    expect(searchEmpty.data.hits).toEqual([]);

    const askEmpty = await apiRequest<CodeAskResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/code-intelligence/ask`,
      {
        method: 'POST',
        cookie: cookieDevA,
        body: { question: 'How does verifyOAuthToken work?' },
      },
    );
    expect(askEmpty.status).toBe(200);
    expect(askEmpty.data.insufficientContext).toBe(true);
    expect(askEmpty.data.citations).toEqual([]);
    expect(fakeAiChatProvider.callCount).toBe(0);

    const ghInt = await store.upsertGithubIntegration({
      workspaceId: wsA.id,
      providerAccountId: 'gh_iso',
      providerLogin: 'octocat',
      scopes: ['read:user'],
      encryptedAccessToken: tokenEncryption.encrypt('gho_iso', wsA.id).ciphertext,
      encryptedRefreshToken: null,
      keyVersion: 'v1',
      tokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      connectedByUserId: 'usr_1',
    });
    const ghInst = await store.upsertInstallation({
      workspaceId: wsA.id,
      integrationId: ghInt.integration.id,
      installationId: '777',
      accountLogin: 'acme',
      accountType: 'Organization',
      targetId: '777',
      permissions: { contents: 'read' },
      status: 'ACTIVE',
      suspendedAt: null,
    });
    await store.upsertCatalogRepositories({
      workspaceId: wsA.id,
      installationRecordId: ghInst.id,
      repositories: [
        {
          id: '7771',
          owner: 'acme',
          name: 'api',
          fullName: 'acme/api',
          defaultBranch: 'main',
          isPrivate: true,
        },
      ],
    });
    const ghRepo = Array.from(store.repositories.values())[0]!;
    ghRepo.selected = true;
    ghRepo.lastKnownCommitSha = '1111222233334444555566667777888899990000';
    ghRepo.lastIndexedCommitSha = '1111222233334444555566667777888899990000';

    store.codeChunks.set('gh_chunk_1', {
      id: 'gh_chunk_1',
      workspaceId: wsA.id,
      repositoryId: ghRepo.id,
      codeFileId: 'cf_1',
      repositoryFullName: 'acme/api',
      branch: 'main',
      commitSha: '1111222233334444555566667777888899990000',
      filePath: 'src/auth/verify.ts',
      chunkIndex: 0,
      startLine: 1,
      endLine: 5,
      content: 'export function verifyOAuthToken(token: string) { return token.length > 0; }',
      symbols: ['verifyOAuthToken'],
      imports: [],
      references: [],
      indexVersion: 'v1',
      embeddingModel: null,
      embeddingDimension: null,
      sourceType: 'GITHUB_CODE',
      isDeleted: false,
    });

    const searchWithCode = await apiRequest<CodeSearchResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/code-intelligence/search?q=verifyOAuthToken`,
      { cookie: cookieViewerA },
    );
    expect(searchWithCode.status).toBe(200);
    expect(searchWithCode.data.hits).toHaveLength(1);
    expect(searchWithCode.data.hits[0]!.filePath).toBe('src/auth/verify.ts');
    expect(searchWithCode.data.hits[0]!.repository).toBe('acme/api');

    const askWithCode = await apiRequest<CodeAskResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/code-intelligence/ask`,
      {
        method: 'POST',
        cookie: cookieDevA,
        body: { question: 'How does verifyOAuthToken work?' },
      },
    );
    expect(askWithCode.status).toBe(200);
    expect(askWithCode.data.insufficientContext).toBe(false);
    expect(askWithCode.data.citations).toHaveLength(1);
    expect(askWithCode.data.citations[0]!.filePath).toBe('src/auth/verify.ts');
    expect(askWithCode.data.citations.some((c) => c.filePath === 'runbook.md')).toBe(false);
    expect(store.codeFiles.size).toBe(0);
  });

  it('regression: loadApiEnv accepts empty GOOGLE_DRIVE_OAUTH_CALLBACK_URL= from .env.example', () => {
    const cfg = loadApiEnv({
      GOOGLE_DRIVE_OAUTH_CALLBACK_URL: '',
    });
    expect(cfg.googleDriveOauthCallbackUrl).toBeUndefined();
  });

  it('L10: enforces Google Drive OAuth state domain separation and requires GOOGLE_DRIVE_STATE_SECRET exclusively in production', async () => {
    const sharedRawSecret = 'shared-raw-state-secret-used-by-both-providers-32bytes';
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
      store,
      createLogger({ service: 'drive-l10-test', level: 'silent' }),
    );
    const enc = new TokenEncryptionService(sharedEnv);

    const driveService = new DriveService(
      store,
      fakeDriveClient,
      store,
      fakeDispatcher,
      enc,
      audit,
      sharedEnv,
    );
    const githubService = new GithubService(
      store,
      {
        buildOAuthAuthorizeUrl: (state: string, redirectUri: string) =>
          `https://github.com/login/oauth/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      } as GithubClientPort,
      enc,
      audit,
      sharedEnv,
      new NoopGithubSyncLifecycleHook(),
    );

    const githubStart = await githubService.startOAuth('ws_drv_l10', 'usr_drv_l10', {});
    await expect(
      driveService.completeOAuthCallback('ws_drv_l10', 'usr_drv_l10', {
        code: 'valid_code_l10',
        state: githubStart.state,
      }),
    ).rejects.toThrow(BadRequestException);

    const legacyPayload = Buffer.from(
      JSON.stringify({
        workspaceId: 'ws_drv_l10',
        userId: 'usr_drv_l10',
        nonce: 'n1',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const legacySig = createHmac('sha256', sharedRawSecret)
      .update(legacyPayload)
      .digest('base64url');
    await expect(
      driveService.completeOAuthCallback('ws_drv_l10', 'usr_drv_l10', {
        code: 'valid_code_l10',
        state: `${legacyPayload}.${legacySig}`,
      }),
    ).rejects.toThrow(BadRequestException);

    const wrongPurposePayload = Buffer.from(
      JSON.stringify({
        purpose: 'github_oauth_state',
        workspaceId: 'ws_drv_l10',
        userId: 'usr_drv_l10',
        nonce: 'n2',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const driveDomainKey = createHmac('sha256', sharedRawSecret)
      .update('atlas:oauth-state:v1:google_drive_oauth_state')
      .digest();
    const wrongPurposeSig = createHmac('sha256', driveDomainKey)
      .update(wrongPurposePayload)
      .digest('base64url');
    await expect(
      driveService.completeOAuthCallback('ws_drv_l10', 'usr_drv_l10', {
        code: 'valid_code_l10',
        state: `${wrongPurposePayload}.${wrongPurposeSig}`,
      }),
    ).rejects.toThrow(BadRequestException);

    fakeDriveClient.tokensByCode.set('valid_code_l10', {
      accessToken: 'ya29.l10_access',
      refreshToken: '1//l10_refresh',
      expiresIn: 3600,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
    fakeDriveClient.usersByToken.set('ya29.l10_access', {
      accountId: 'perm_l10',
      email: 'l10-drive@acme.dev',
      displayName: 'Drive L10',
    });
    const validDriveStart = await driveService.startOAuth('ws_drv_l10', 'usr_drv_l10', {});
    const completed = await driveService.completeOAuthCallback('ws_drv_l10', 'usr_drv_l10', {
      code: 'valid_code_l10',
      state: validDriveStart.state,
    });
    expect(completed.status).toBe('ACTIVE');

    const prodMissingSecretEnv = loadApiEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'https://atlas.example.com',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: 'prod-session-secret-not-for-oauth-state',
    });
    const prodMissingService = new DriveService(
      store,
      fakeDriveClient,
      store,
      fakeDispatcher,
      new TokenEncryptionService(prodMissingSecretEnv),
      audit,
      prodMissingSecretEnv,
    );
    await expect(prodMissingService.startOAuth('ws_drv_l10', 'usr_drv_l10', {})).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      prodMissingService.completeOAuthCallback('ws_drv_l10', 'usr_drv_l10', {
        code: 'valid_code_l10',
        state: validDriveStart.state,
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    const prodValidEnv = loadApiEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      CORS_ORIGIN: 'https://atlas.example.com',
      TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      GOOGLE_DRIVE_CLIENT_ID: 'gd-prod-id',
      GOOGLE_DRIVE_CLIENT_SECRET: 'gd-prod-secret',
      GOOGLE_DRIVE_STATE_SECRET: 'prod-dedicated-drive-state-secret',
    });
    const prodValidService = new DriveService(
      store,
      fakeDriveClient,
      store,
      fakeDispatcher,
      new TokenEncryptionService(prodValidEnv),
      audit,
      prodValidEnv,
    );
    const prodStart = await prodValidService.startOAuth('ws_drv_l10', 'usr_drv_l10', {});
    const prodCompleted = await prodValidService.completeOAuthCallback(
      'ws_drv_l10',
      'usr_drv_l10',
      {
        code: 'valid_code_l10',
        state: prodStart.state,
      },
    );
    expect(prodCompleted.status).toBe('ACTIVE');
  });
});
