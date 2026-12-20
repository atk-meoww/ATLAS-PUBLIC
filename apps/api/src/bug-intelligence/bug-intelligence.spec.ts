import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import {
  ConflictException,
  Inject,
  Module,
  NotFoundException,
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
  type ListBugReportsQuery,
  type ListJobsQuery,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import type {
  GithubInstallationStatus,
  IntegrationStatus,
  JobStatus,
  JobType,
  PrismaClient,
} from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AnalyzeBugReportResponse,
  AuditLogEntry,
  AuthSessionInfo,
  BugAnalysisStageTraceSummary,
  BugFindingSummary,
  BugObservedEvidence,
  BugReportDetail,
  BugReportStatus,
  BugReportSummary,
  BugSeverity,
  CodeCitation,
  IndexingJobLogEntry,
  IndexingJobSummary,
  ListBugReportTracesResponse,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PatchProposalStatus,
  PatchProposalSummary,
  PatchVerificationStatus,
  QueueLimitsConfig,
  QueueMetricsSummary,
  RegeneratePatchResponse,
  SyncRunSummary,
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
import {
  CODE_INTELLIGENCE_REPOSITORY_PORT,
  type AuthorizedCodeChunkRecord,
  type AuthorizedRepositoryInfo,
  type CodeIntelligenceRepositoryPort,
  type RepositoryAuthorizationContext,
} from '../code-intelligence/code-intelligence.repository';
import {
  AI_CHAT_PROVIDER_PORT,
  EMBEDDING_PROVIDER_PORT,
  RetrievalService,
} from '../code-intelligence/retrieval.service';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv, type ApiEnvConfig } from '../config/env.schema';
import { GITHUB_CLIENT_PORT, type GithubClientPort } from '../github/github-client.service';
import {
  JOBS_REPOSITORY_PORT,
  toIndexingJobSummary,
  type BulkJobCancellationResult,
  type CreateAiAnalysisJobInput,
  type CreateRepoSyncJobInput,
  type EnqueueAiAnalysisRecordResult,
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
import { BugIntelligenceController } from './bug-intelligence.controller';
import {
  BUG_INTELLIGENCE_REPOSITORY_PORT,
  PrismaBugIntelligenceRepository,
  orderLatestRunStageTraces,
  orderStageTracesGroupedByRun,
  type BugIntelligenceRepositoryPort,
  type BugRepositoryPolicyContext,
  type CreateBugReportRecordInput,
  type PatchDecisionRecordInput,
  type PatchProposalWithRepoContext,
  type SaveBugAnalysisResultInput,
} from './bug-intelligence.repository';
import { BugIntelligenceService } from './bug-intelligence.service';
import { validateUnifiedDiff } from './diff-validator';
import { parseDiagnosticContext } from './stack-trace-parser';


interface StoredTestRepo {
  id: string;
  workspaceId: string;
  installationId: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
}

interface StoredTestChunk extends AuthorizedCodeChunkRecord {
  sourceType: 'GITHUB_CODE' | 'GOOGLE_DRIVE_DOC';
  isDeleted: boolean;
}

interface StoredBugReport {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  createdByUserId: string;
  title: string;
  description: string | null;
  stackTrace: string | null;
  logs: string | null;
  testFailureOutput: string | null;
  metadata: Record<string, unknown> | null;
  severity: BugSeverity;
  status: BugReportStatus;
  baseCommitSha: string | null;
  observedEvidence: BugObservedEvidence[];
  suggestedNextStep: string | null;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredBugFinding {
  id: string;
  bugReportId: string;
  workspaceId: string;
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  verificationStep: string;
  citations: CodeCitation[];
  createdAt: Date;
}

interface StoredPatchProposal {
  id: string;
  bugReportId: string;
  workspaceId: string;
  repositoryId: string;
  baseCommitSha: string;
  targetBranch: string;
  title: string;
  summary: string;
  unifiedDiff: string;
  affectedFiles: string[];
  status: PatchProposalStatus;
  verificationStatus: PatchVerificationStatus;
  verificationNotes: string | null;
  reviewedByUserId: string | null;
  reviewedAt: Date | null;
  reviewComment: string | null;
  supersededById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredIndexingJobRecord {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  bugReportId: string | null;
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

class InMemoryBugIntelligenceStore
  implements
    AuthRepository,
    WorkspacesRepository,
    AuditLogRepository,
    CodeIntelligenceRepositoryPort,
    JobsRepositoryPort,
    BugIntelligenceRepositoryPort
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
    WorkspaceMembershipRecord & { email: string; displayName: string }
  >();
  readonly auditLogs: AuditLogEntry[] = [];
  readonly repositories = new Map<string, StoredTestRepo>();
  readonly chunks = new Map<string, StoredTestChunk>();
  readonly indexingJobs = new Map<string, StoredIndexingJobRecord>();
  readonly bugReports = new Map<string, StoredBugReport>();
  readonly bugFindings = new Map<string, StoredBugFinding>();
  readonly patchProposals = new Map<string, StoredPatchProposal>();
  readonly stageTraces = new Map<string, BugAnalysisStageTraceSummary>();

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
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
      email: this.users.get(input.ownerUserId)?.email ?? '',
      displayName: this.users.get(input.ownerUserId)?.displayName ?? '',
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
      if (mem.workspaceId === workspaceId && mem.userId === userId) {
        return {
          id: mem.id,
          workspaceId: mem.workspaceId,
          userId: mem.userId,
          role: mem.role,
          createdAt: mem.createdAt,
        };
      }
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
    const user = this.users.get(input.userId)!;
    const mem = {
      id: this.nextId('mem'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      createdAt: new Date(),
      email: user.email,
      displayName: user.displayName,
    };
    this.members.set(mem.id, mem);
    return {
      id: mem.id,
      workspaceId: mem.workspaceId,
      userId: mem.userId,
      email: mem.email,
      displayName: mem.displayName,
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

  async findRepositoryAuthorizationContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<RepositoryAuthorizationContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    return {
      id: repo.id,
      workspaceId: repo.workspaceId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      selected: repo.selected,
      lastKnownCommitSha: repo.lastKnownCommitSha,
      lastIndexedCommitSha: repo.lastIndexedCommitSha,
      installationStatus: repo.installationStatus,
      integrationStatus: repo.integrationStatus,
    };
  }
  async listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<AuthorizedRepositoryInfo[]> {
    return Array.from(this.repositories.values())
      .filter(
        (repo) =>
          repo.workspaceId === workspaceId &&
          (!repositoryId || repo.id === repositoryId) &&
          repo.selected &&
          repo.installationStatus === 'ACTIVE' &&
          repo.integrationStatus === 'ACTIVE',
      )
      .map((repo) => ({
        id: repo.id,
        workspaceId: repo.workspaceId,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        lastKnownCommitSha: repo.lastKnownCommitSha,
        lastIndexedCommitSha: repo.lastIndexedCommitSha,
      }));
  }
  async listAuthorizedCodeChunks(
    workspaceId: string,
    options?: { repositoryId?: string; limit?: number; queryTokens?: readonly string[] },
  ): Promise<AuthorizedCodeChunkRecord[]> {
    const out: AuthorizedCodeChunkRecord[] = [];
    for (const chunk of this.chunks.values()) {
      if (chunk.workspaceId !== workspaceId) continue;
      if (chunk.sourceType !== 'GITHUB_CODE' || chunk.isDeleted) continue;
      if (options?.repositoryId && chunk.repositoryId !== options.repositoryId) continue;
      const repo = this.repositories.get(chunk.repositoryId);
      if (
        !repo ||
        repo.workspaceId !== workspaceId ||
        !repo.selected ||
        repo.installationStatus !== 'ACTIVE' ||
        repo.integrationStatus !== 'ACTIVE'
      ) {
        continue;
      }
      out.push(chunk);
    }
    return options?.limit !== undefined ? out.slice(0, options.limit) : out;
  }
  async searchSemanticChunks() {
    return [];
  }
  async findStructuralExpansionChunks(): Promise<AuthorizedCodeChunkRecord[]> {
    return [];
  }
  async createConversation(): Promise<never> {
    throw new Error('Not used in Bug Intelligence tests');
  }
  async getConversation() {
    return null;
  }
  async listConversations() {
    return { items: [], total: 0 };
  }
  async appendMessages() {
    return [];
  }

  private isActiveJobStatus(status: JobStatus): boolean {
    return status === 'QUEUED' || status === 'PROCESSING' || status === 'PAUSED';
  }
  async findRepositoryTargetContext(): Promise<JobRepositoryTargetContext | null> {
    return null;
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
        if (job.workspaceId === workspaceId) {
          workspaceActive += 1;
        }
      }
    }
    return { globalActive, workspaceActive };
  }
  async createOrReuseRepoSyncJob(
    _input: CreateRepoSyncJobInput,
  ): Promise<EnqueueRepoSyncRecordResult> {
    throw new Error('Not used in Bug Intelligence tests');
  }
  async createOrReuseAiAnalysisJob(
    input: CreateAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisRecordResult> {
    const existing = await this.findActiveJobByIdempotencyKey(
      input.workspaceId,
      input.idempotencyKey,
    );
    if (existing) {
      return { job: existing.job, deduplicated: true };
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
    return { job: toIndexingJobSummary(job), deduplicated: false };
  }
  async rollbackUndispatchedSyncRun(): Promise<boolean> {
    return false;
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
  async listJobs(workspaceId: string, query: ListJobsQuery) {
    const items = Array.from(this.indexingJobs.values())
      .filter((j) => j.workspaceId === workspaceId)
      .slice(0, query.limit)
      .map(toIndexingJobSummary);
    return { items, total: items.length };
  }
  async getJobById(workspaceId: string, jobId: string) {
    const job = this.indexingJobs.get(jobId);
    return job && job.workspaceId === workspaceId ? toIndexingJobSummary(job) : null;
  }
  async getJobWithSyncRun() {
    return null;
  }
  async pauseJob() {
    return null;
  }
  async prepareResumeJob(): Promise<PreparedResumeJobResult | null> {
    return null;
  }
  async revertFailedResume() {}
  async cancelJob() {
    return null;
  }
  async cancelJobsForRepository(): Promise<BulkJobCancellationResult> {
    return { cancelledCount: 0, cancelRequestedCount: 0 };
  }
  async cancelJobsForWorkspaceOrInstallation(): Promise<BulkJobCancellationResult> {
    return { cancelledCount: 0, cancelRequestedCount: 0 };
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

  private toReportSummary(row: StoredBugReport): BugReportSummary {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      repositoryId: row.repositoryId,
      createdByUserId: row.createdByUserId,
      title: row.title,
      description: row.description,
      stackTrace: row.stackTrace,
      logs: row.logs,
      testFailureOutput: row.testFailureOutput,
      metadata: row.metadata,
      severity: row.severity,
      status: row.status,
      baseCommitSha: row.baseCommitSha,
      observedEvidence: row.observedEvidence,
      suggestedNextStep: row.suggestedNextStep,
      insufficientContext: row.insufficientContext,
      staleContextWarning: row.staleContextWarning,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
  private toFindingSummary(row: StoredBugFinding): BugFindingSummary {
    return {
      id: row.id,
      bugReportId: row.bugReportId,
      workspaceId: row.workspaceId,
      rank: row.rank,
      title: row.title,
      hypothesis: row.hypothesis,
      confidence: row.confidence,
      supportingEvidence: row.supportingEvidence,
      contradictingEvidence: row.contradictingEvidence,
      verificationStep: row.verificationStep,
      citations: row.citations,
      createdAt: row.createdAt.toISOString(),
    };
  }
  private toPatchSummary(row: StoredPatchProposal): PatchProposalSummary {
    return {
      id: row.id,
      bugReportId: row.bugReportId,
      workspaceId: row.workspaceId,
      repositoryId: row.repositoryId,
      baseCommitSha: row.baseCommitSha,
      targetBranch: row.targetBranch,
      title: row.title,
      summary: row.summary,
      unifiedDiff: row.unifiedDiff,
      affectedFiles: row.affectedFiles,
      status: row.status,
      verificationStatus: row.verificationStatus,
      verificationNotes: row.verificationNotes,
      reviewedByUserId: row.reviewedByUserId,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      reviewComment: row.reviewComment,
      supersededById: row.supersededById,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async findRepositoryPolicyForWorkspace(
    workspaceId: string,
    repositoryId: string,
  ): Promise<BugRepositoryPolicyContext | null> {
    const repo = this.repositories.get(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) return null;
    return {
      id: repo.id,
      workspaceId: repo.workspaceId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      selected: repo.selected,
      lastKnownCommitSha: repo.lastKnownCommitSha,
      lastIndexedCommitSha: repo.lastIndexedCommitSha,
      installationStatus: repo.installationStatus,
      integrationStatus: repo.integrationStatus,
    };
  }

  async createBugReport(input: CreateBugReportRecordInput): Promise<BugReportSummary> {
    const now = new Date();
    const row: StoredBugReport = {
      id: this.nextId('bug'),
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      createdByUserId: input.createdByUserId,
      title: input.title,
      description: input.description,
      stackTrace: input.stackTrace,
      logs: input.logs,
      testFailureOutput: input.testFailureOutput,
      metadata: input.metadata,
      severity: input.severity,
      status: 'open',
      baseCommitSha: input.baseCommitSha,
      observedEvidence: [],
      suggestedNextStep: null,
      insufficientContext: false,
      staleContextWarning: null,
      createdAt: now,
      updatedAt: now,
    };
    this.bugReports.set(row.id, row);
    return this.toReportSummary(row);
  }

  async listBugReports(
    workspaceId: string,
    query: ListBugReportsQuery,
  ): Promise<{ items: BugReportSummary[]; total: number }> {
    const filtered = Array.from(this.bugReports.values())
      .filter((r) => {
        if (r.workspaceId !== workspaceId) return false;
        if (query.status && r.status !== query.status) return false;
        if (query.severity && r.severity !== query.severity) return false;
        if (query.repositoryId && r.repositoryId !== query.repositoryId) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: filtered.slice(0, query.limit).map((r) => this.toReportSummary(r)),
      total: filtered.length,
    };
  }

  async getBugReportById(workspaceId: string, reportId: string): Promise<BugReportSummary | null> {
    const row = this.bugReports.get(reportId);
    if (!row || row.workspaceId !== workspaceId) return null;
    return this.toReportSummary(row);
  }

  async getBugReportDetail(workspaceId: string, reportId: string): Promise<BugReportDetail | null> {
    const row = this.bugReports.get(reportId);
    if (!row || row.workspaceId !== workspaceId) return null;

    const findings = Array.from(this.bugFindings.values())
      .filter((f) => f.workspaceId === workspaceId && f.bugReportId === reportId)
      .sort((a, b) => a.rank - b.rank)
      .map((f) => this.toFindingSummary(f));

    const patchProposals = Array.from(this.patchProposals.values())
      .filter((p) => p.workspaceId === workspaceId && p.bugReportId === reportId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((p) => this.toPatchSummary(p));

    const latestJobRow =
      Array.from(this.indexingJobs.values())
        .filter((j) => j.workspaceId === workspaceId && j.bugReportId === reportId)
        .sort((a, b) => b.queuedAt.getTime() - a.queuedAt.getTime())[0] ?? null;

    const traceRows = Array.from(this.stageTraces.values())
      .filter((t) => t.workspaceId === workspaceId && t.bugReportId === reportId)
      .sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.stageOrder - b.stageOrder,
      );

    return {
      report: this.toReportSummary(row),
      findings,
      patchProposals,
      latestJob: latestJobRow ? toIndexingJobSummary(latestJobRow) : null,
      stageTraces: orderLatestRunStageTraces(traceRows),
    };
  }

  async listBugReportTraces(
    workspaceId: string,
    reportId: string,
  ): Promise<BugAnalysisStageTraceSummary[] | null> {
    const row = this.bugReports.get(reportId);
    if (!row || row.workspaceId !== workspaceId) {
      return null;
    }

    const traceRows = Array.from(this.stageTraces.values())
      .filter((t) => t.workspaceId === workspaceId && t.bugReportId === reportId)
      .sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.stageOrder - b.stageOrder,
      );

    return orderStageTracesGroupedByRun(traceRows);
  }

  async findActiveAiAnalysisJob(
    workspaceId: string,
    bugReportId: string,
  ): Promise<IndexingJobSummary | null> {
    const matches = Array.from(this.indexingJobs.values())
      .filter(
        (j) =>
          j.workspaceId === workspaceId &&
          j.bugReportId === bugReportId &&
          j.jobType === 'AI_ANALYSIS' &&
          this.isActiveJobStatus(j.status),
      )
      .sort((a, b) => b.queuedAt.getTime() - a.queuedAt.getTime());
    return matches[0] ? toIndexingJobSummary(matches[0]) : null;
  }

  async markBugReportAnalyzing(
    workspaceId: string,
    reportId: string,
  ): Promise<{ report: BugReportSummary; previousStatus: BugReportStatus } | null> {
    const row = this.bugReports.get(reportId);
    if (!row || row.workspaceId !== workspaceId) return null;
    if (row.status === 'analyzing') {
      throw new ConflictException('Bug report analysis is already in progress');
    }
    const previousStatus = row.status;
    row.status = 'analyzing';
    row.updatedAt = new Date();
    return { report: this.toReportSummary(row), previousStatus };
  }

  async restoreBugReportStatus(
    workspaceId: string,
    reportId: string,
    status: BugReportStatus,
  ): Promise<void> {
    const row = this.bugReports.get(reportId);
    if (row && row.workspaceId === workspaceId && row.status === 'analyzing') {
      row.status = status;
      row.updatedAt = new Date();
    }
  }

  async saveAnalysisResult(input: SaveBugAnalysisResultInput): Promise<BugReportDetail> {
    const row = this.bugReports.get(input.bugReportId);
    if (!row || row.workspaceId !== input.workspaceId) {
      throw new NotFoundException('Bug report not found');
    }
    const now = new Date();
    row.severity = input.severity;
    row.status = input.status;
    row.baseCommitSha = input.baseCommitSha;
    row.observedEvidence = input.observedEvidence;
    row.suggestedNextStep = input.suggestedNextStep;
    row.insufficientContext = input.insufficientContext;
    row.staleContextWarning = input.staleContextWarning;
    row.updatedAt = now;

    for (const [fid, finding] of this.bugFindings.entries()) {
      if (finding.bugReportId === input.bugReportId && finding.workspaceId === input.workspaceId) {
        this.bugFindings.delete(fid);
      }
    }

    for (const f of input.findings) {
      const id = this.nextId('bf');
      this.bugFindings.set(id, {
        id,
        bugReportId: input.bugReportId,
        workspaceId: input.workspaceId,
        rank: f.rank,
        title: f.title,
        hypothesis: f.hypothesis,
        confidence: f.confidence,
        supportingEvidence: f.supportingEvidence,
        contradictingEvidence: f.contradictingEvidence,
        verificationStep: f.verificationStep,
        citations: f.citations,
        createdAt: now,
      });
    }

    if (input.patchProposal) {
      const patchId = this.nextId('pat');
      this.patchProposals.set(patchId, {
        id: patchId,
        bugReportId: input.bugReportId,
        workspaceId: input.workspaceId,
        repositoryId: input.patchProposal.repositoryId,
        baseCommitSha: input.patchProposal.baseCommitSha,
        targetBranch: input.patchProposal.targetBranch,
        title: input.patchProposal.title,
        summary: input.patchProposal.summary,
        unifiedDiff: input.patchProposal.unifiedDiff,
        affectedFiles: input.patchProposal.affectedFiles,
        status: 'preview',
        verificationStatus: 'not_run',
        verificationNotes: input.patchProposal.verificationNotes,
        reviewedByUserId: null,
        reviewedAt: null,
        reviewComment: null,
        supersededById: null,
        createdAt: now,
        updatedAt: now,
      });

      if (input.supersedePatchId) {
        const oldPatch = this.patchProposals.get(input.supersedePatchId);
        if (
          oldPatch &&
          oldPatch.workspaceId === input.workspaceId &&
          oldPatch.bugReportId === input.bugReportId
        ) {
          oldPatch.status = 'stale';
          oldPatch.supersededById = patchId;
          oldPatch.updatedAt = now;
        }
      }
    }

    const detail = await this.getBugReportDetail(input.workspaceId, input.bugReportId);
    if (!detail) {
      throw new NotFoundException('Bug report not found');
    }
    return detail;
  }

  async findPatchForWorkspace(
    workspaceId: string,
    patchId: string,
  ): Promise<PatchProposalWithRepoContext | null> {
    const patch = this.patchProposals.get(patchId);
    if (!patch || patch.workspaceId !== workspaceId) return null;
    const repo = await this.findRepositoryPolicyForWorkspace(workspaceId, patch.repositoryId);
    if (!repo) return null;
    return {
      patch: this.toPatchSummary(patch),
      repository: repo,
    };
  }

  async approvePatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null> {
    const patch = this.patchProposals.get(input.patchId);
    if (!patch || patch.workspaceId !== input.workspaceId || patch.status !== 'preview') {
      return null;
    }
    patch.status = 'approved';
    patch.reviewedByUserId = input.actorUserId;
    patch.reviewedAt = input.now;
    patch.reviewComment = input.comment;
    patch.updatedAt = input.now;
    return this.toPatchSummary(patch);
  }

  async rejectPatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null> {
    const patch = this.patchProposals.get(input.patchId);
    if (!patch || patch.workspaceId !== input.workspaceId || patch.status !== 'preview') {
      return null;
    }
    patch.status = 'rejected';
    patch.reviewedByUserId = input.actorUserId;
    patch.reviewedAt = input.now;
    patch.reviewComment = input.comment;
    patch.updatedAt = input.now;
    return this.toPatchSummary(patch);
  }

  async markPatchStale(workspaceId: string, patchId: string): Promise<PatchProposalSummary | null> {
    const patch = this.patchProposals.get(patchId);
    if (!patch || patch.workspaceId !== workspaceId || patch.status !== 'preview') {
      return null;
    }
    patch.status = 'stale';
    patch.updatedAt = new Date();
    return this.toPatchSummary(patch);
  }

  async markPatchStaleAndStartRegeneration(
    workspaceId: string,
    patchId: string,
  ): Promise<{
    patch: PatchProposalSummary;
    previousPatchStatus: PatchProposalStatus;
    previousReportStatus: BugReportStatus;
  } | null> {
    const patch = this.patchProposals.get(patchId);
    if (!patch || patch.workspaceId !== workspaceId) return null;
    const report = this.bugReports.get(patch.bugReportId);
    if (!report || report.workspaceId !== workspaceId) return null;

    if (report.status === 'analyzing') {
      throw new ConflictException('Bug report analysis is already in progress');
    }

    const previousPatchStatus = patch.status;
    const previousReportStatus = report.status;
    patch.status = 'stale';
    patch.updatedAt = new Date();
    report.status = 'analyzing';
    report.updatedAt = new Date();

    return {
      patch: this.toPatchSummary(patch),
      previousPatchStatus,
      previousReportStatus,
    };
  }

  async revertPatchRegenerationStart(
    workspaceId: string,
    patchId: string,
    previousPatchStatus: PatchProposalStatus,
    bugReportId: string,
    previousReportStatus: BugReportStatus,
  ): Promise<void> {
    const patch = this.patchProposals.get(patchId);
    if (patch && patch.workspaceId === workspaceId && patch.status === 'stale') {
      patch.status = previousPatchStatus;
    }
    const report = this.bugReports.get(bugReportId);
    if (report && report.workspaceId === workspaceId && report.status === 'analyzing') {
      report.status = previousReportStatus;
    }
  }
}

class FakeBugQueueDispatcher implements QueueDispatcherPort {
  readonly dispatchedAiAnalyses: Array<{
    jobId: string;
    bullmqJobId: string;
    payload: AiAnalysisJobPayload;
  }> = [];
  failNextDispatchWith: Error | null = null;

  async dispatchRepoSync(
    job: IndexingJobSummary,
    _payload: RepoSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    return { bullmqJobId: buildBullmqJobId(job.id, job.dispatchGeneration) };
  }
  async resumeCodeIndexJob(job: IndexingJobSummary): Promise<QueueDispatchResult> {
    return { bullmqJobId: buildBullmqJobId(job.id, job.dispatchGeneration) };
  }
  async dispatchAiAnalysis(
    job: IndexingJobSummary,
    payload: AiAnalysisJobPayload,
  ): Promise<QueueDispatchResult> {
    if (this.failNextDispatchWith) {
      const err = this.failNextDispatchWith;
      this.failNextDispatchWith = null;
      throw err;
    }
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    this.dispatchedAiAnalyses.push({ jobId: job.id, bullmqJobId, payload });
    return { bullmqJobId };
  }
  async resumeAiAnalysisJob(job: IndexingJobSummary): Promise<QueueDispatchResult> {
    return { bullmqJobId: buildBullmqJobId(job.id, job.dispatchGeneration) };
  }
  reset(): void {
    this.dispatchedAiAnalyses.length = 0;
    this.failNextDispatchWith = null;
  }
}

class FakeBugAiChatProvider implements AiChatProvider {
  readonly providerName = 'fake-test';
  readonly model = 'fake-bug-model';
  readonly capturedPrompts: Array<{ systemPrompt: string; userPrompt: string }> = [];
  nextResponse: unknown = null;

  async generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    this.capturedPrompts.push({
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
    });
    const parsed = request.schema.parse(this.nextResponse);
    return { data: parsed, model: this.model };
  }
  reset(): void {
    this.capturedPrompts.length = 0;
    this.nextResponse = null;
  }
}

const fakeGithubClientStub: GithubClientPort = {
  buildOAuthAuthorizeUrl: () => 'https://github.com/login/oauth/authorize',
  exchangeOAuthCode: async () => ({ accessToken: 'unused', scopes: [] }),
  getAuthenticatedUser: async () => ({ id: '1', login: 'unused' }),
  listUserInstallations: async () => [],
  createAppJwt: () => 'unused',
  getInstallation: async () => {
    throw new Error('unused');
  },
  createInstallationAccessToken: async () => ({
    token: 'unused',
    expiresAt: new Date().toISOString(),
    permissions: {},
  }),
  listInstallationRepositories: async () => ({ totalCount: 0, repositories: [] }),
  getBranchHeadCommit: async () => '0000000',
  revokeOAuthToken: async () => {},
};

const store = new InMemoryBugIntelligenceStore();
const fakeDispatcher = new FakeBugQueueDispatcher();
const fakeChatProvider = new FakeBugAiChatProvider();

@Module({
  controllers: [AuthController, WorkspacesController, BugIntelligenceController],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig =>
        loadApiEnv({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          MAX_JOB_RETRIES: '3',
          MAX_QUEUE_DEPTH_PER_WORKSPACE: '2',
          MAX_QUEUE_DEPTH_GLOBAL: '4',
        }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger =>
        createLogger({ service: 'api-bug-intelligence-test', level: 'silent' }),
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
    { provide: CODE_INTELLIGENCE_REPOSITORY_PORT, useValue: store },
    { provide: EMBEDDING_PROVIDER_PORT, useValue: undefined },
    { provide: AI_CHAT_PROVIDER_PORT, useValue: fakeChatProvider },
    RetrievalService,
    { provide: GITHUB_CLIENT_PORT, useValue: fakeGithubClientStub },
    { provide: JOBS_REPOSITORY_PORT, useValue: store },
    { provide: QUEUE_DISPATCHER_PORT, useValue: fakeDispatcher },
    JobsService,
    { provide: BUG_INTELLIGENCE_REPOSITORY_PORT, useValue: store },
    BugIntelligenceService,
  ],
})
class BugIntelligenceTestModule implements OnModuleDestroy {
  constructor(@Inject(API_LOGGER_TOKEN) private readonly _logger: AtlasLogger) {}
  onModuleDestroy(): void {}
}

async function apiRequest<T = unknown>(
  baseUrl: string,
  path: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; data: T; setCookie: string | null }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.cookie) headers.Cookie = options.cookie;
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

describe('Phase 6 Bug Intelligence & Patch Preview API', () => {
  let app: INestApplication;
  let baseUrl: string;
  let bugService: BugIntelligenceService;

  let ownerA: AuthSessionInfo;
  let cookieA: string;
  let cookieB: string;
  let cookieViewerA: string;

  let wsA: WorkspaceSummary;
  let wsB: WorkspaceSummary;

  let repoA1: StoredTestRepo;
  let repoAUnselected: StoredTestRepo;
  let repoAInactive: StoredTestRepo;
  let repoB1: StoredTestRepo;

  beforeAll(async () => {
    app = await NestFactory.create(BugIntelligenceTestModule, { logger: false });
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    bugService = app.get(BugIntelligenceService);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const regA = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: {
        email: 'bug-owner-a@example.com',
        password: 'PasswordA123!',
        displayName: 'Owner A',
      },
    });
    ownerA = regA.data;
    cookieA = regA.setCookie!;

    const regB = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: {
        email: 'bug-owner-b@example.com',
        password: 'PasswordB123!',
        displayName: 'Owner B',
      },
    });
    cookieB = regB.setCookie!;

    const regViewerA = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: {
        email: 'bug-viewer-a@example.com',
        password: 'PasswordV123!',
        displayName: 'Viewer A',
      },
    });
    cookieViewerA = regViewerA.setCookie!;

    wsA = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieA,
        body: { name: 'Bug Workspace A', slug: 'bug-ws-a' },
      })
    ).data;

    wsB = (
      await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
        method: 'POST',
        cookie: cookieB,
        body: { name: 'Bug Workspace B', slug: 'bug-ws-b' },
      })
    ).data;

    await apiRequest(baseUrl, `/workspaces/${wsA.id}/members`, {
      method: 'POST',
      cookie: cookieA,
      body: { email: 'bug-viewer-a@example.com', role: 'VIEWER' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.repositories.clear();
    store.chunks.clear();
    store.indexingJobs.clear();
    store.bugReports.clear();
    store.bugFindings.clear();
    store.patchProposals.clear();
    store.stageTraces.clear();
    store.auditLogs.length = 0;
    fakeDispatcher.reset();
    fakeChatProvider.reset();

    repoA1 = {
      id: 'repo_a1',
      workspaceId: wsA.id,
      installationId: 'inst_a',
      fullName: 'acme/service-a',
      defaultBranch: 'main',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
      lastKnownCommitSha: 'sha_a1_v1',
      lastIndexedCommitSha: 'sha_a1_v1',
    };
    repoAUnselected = {
      id: 'repo_a_unsel',
      workspaceId: wsA.id,
      installationId: 'inst_a',
      fullName: 'acme/unselected-a',
      defaultBranch: 'main',
      selected: false,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
      lastKnownCommitSha: 'sha_unsel',
      lastIndexedCommitSha: 'sha_unsel',
    };
    repoAInactive = {
      id: 'repo_a_inact',
      workspaceId: wsA.id,
      installationId: 'inst_a_rev',
      fullName: 'acme/revoked-a',
      defaultBranch: 'main',
      selected: true,
      installationStatus: 'REVOKED',
      integrationStatus: 'ACTIVE',
      lastKnownCommitSha: 'sha_rev',
      lastIndexedCommitSha: 'sha_rev',
    };
    repoB1 = {
      id: 'repo_b1',
      workspaceId: wsB.id,
      installationId: 'inst_b',
      fullName: 'beta/service-b',
      defaultBranch: 'main',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
      lastKnownCommitSha: 'sha_b1_v1',
      lastIndexedCommitSha: 'sha_b1_v1',
    };

    store.repositories.set(repoA1.id, repoA1);
    store.repositories.set(repoAUnselected.id, repoAUnselected);
    store.repositories.set(repoAInactive.id, repoAInactive);
    store.repositories.set(repoB1.id, repoB1);

    store.chunks.set('chunk_a1_auth', {
      id: 'chunk_a1_auth',
      workspaceId: wsA.id,
      repositoryId: repoA1.id,
      codeFileId: 'file_a1_auth',
      repositoryFullName: repoA1.fullName,
      branch: 'main',
      commitSha: 'sha_a1_v1',
      filePath: 'src/auth/tokenValidator.ts',
      chunkIndex: 0,
      startLine: 10,
      endLine: 30,
      content:
        'export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      symbols: ['validateSessionToken'],
      imports: [],
      references: [],
      indexVersion: 'v1',
      embeddingModel: null,
      embeddingDimension: null,
      sourceType: 'GITHUB_CODE',
      isDeleted: false,
    });
  });

  it('redacts secrets on createBugReport across all diagnostic fields & metadata and validates repositoryId policy', async () => {
    const crossRepo = await apiRequest(baseUrl, `/workspaces/${wsA.id}/bug-intelligence/reports`, {
      method: 'POST',
      cookie: cookieA,
      body: {
        title: 'Cross-workspace repo attempt',
        repositoryId: repoB1.id,
        description: 'Should fail with 404',
      },
    });
    expect(crossRepo.status).toBe(404);

    const unselectedRepo = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: {
          title: 'Unselected repo attempt',
          repositoryId: repoAUnselected.id,
          description: 'Should fail with 403',
        },
      },
    );
    expect(unselectedRepo.status).toBe(403);

    const inactiveRepo = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: {
          title: 'Revoked repo attempt',
          repositoryId: repoAInactive.id,
          description: 'Should fail with 409',
        },
      },
    );
    expect(inactiveRepo.status).toBe(409);

    const secretJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const secretGoogleKey = 'AIza' + 'SyD1234567890123456789012345678901';
    const secretGhToken = 'ghp_' + '1234567890abcdef1234567890abcdef1234';

    const createRes = await apiRequest<BugReportSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: {
          title: `Token failure API_KEY=supersecretvalue123`,
          repositoryId: repoA1.id,
          severity: 'high',
          description: `Header Authorization: Bearer ${secretJwt}`,
          stackTrace: `TypeError: bad token=${secretGhToken}\n    at validateSessionToken (src/auth/tokenValidator.ts:15:5)`,
          logs: `ERROR: failed with key=${secretGoogleKey} and https://admin:dbpass999@db.internal:8443/atlas`,
          testFailureOutput: `FAIL src/auth/tokenValidator.spec.ts\nAPI_SECRET="very_secret_test_value"`,
          metadata: {
            token: 'should-be-stripped',
            nested: {
              apiKey: secretGoogleKey,
              requestUrl: 'https://example.com/cb?access_token=my_query_secret',
            },
          },
        },
      },
    );

    expect(createRes.status).toBe(201);
    expect(createRes.data.status).toBe('open');
    expect(createRes.data.baseCommitSha).toBe('sha_a1_v1');

    const stored = store.bugReports.get(createRes.data.id)!;
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain('supersecretvalue123');
    expect(serialized).not.toContain(secretJwt);
    expect(serialized).not.toContain(secretGoogleKey);
    expect(serialized).not.toContain(secretGhToken);
    expect(serialized).not.toContain('dbpass999');
    expect(serialized).not.toContain('very_secret_test_value');
    expect(serialized).not.toContain('should-be-stripped');
    expect(serialized).not.toContain('my_query_secret');

    const auditEntry = store.auditLogs.find((a) => a.action === 'bug.report.created');
    expect(auditEntry).toBeDefined();
    expect(JSON.stringify(auditEntry)).not.toContain('TypeError');
    expect(JSON.stringify(auditEntry)).not.toContain('supersecretvalue123');
  });

  it('dispatches AI_ANALYSIS with 202 Accepted, deduplicates, enforces 429 backpressure, and reverts ANALYZING on error', async () => {
    const reportRes = await apiRequest<BugReportSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: {
          title: 'Session token crash',
          repositoryId: repoA1.id,
          stackTrace: 'at validateSessionToken (src/auth/tokenValidator.ts:15:5)',
        },
      },
    );
    const reportId = reportRes.data.id;

    const analyzeRes = await apiRequest<AnalyzeBugReportResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${reportId}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(analyzeRes.status).toBe(202);
    expect(analyzeRes.data.deduplicated).toBe(false);
    expect(analyzeRes.data.report.status).toBe('analyzing');
    expect(analyzeRes.data.job.jobType).toBe('AI_ANALYSIS');
    expect(analyzeRes.data.job.idempotencyKey).toBe(
      `${wsA.id}:bug:${reportId}:analyze:latest:AI_ANALYSIS`,
    );
    expect(analyzeRes.data.job.bullmqJobId).toBe(`${analyzeRes.data.job.id}__g0`);
    expect(fakeDispatcher.dispatchedAiAnalyses).toHaveLength(1);

    const dedupRes = await apiRequest<AnalyzeBugReportResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${reportId}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(dedupRes.status).toBe(202);
    expect(dedupRes.data.deduplicated).toBe(true);
    expect(dedupRes.data.job.id).toBe(analyzeRes.data.job.id);
    expect(fakeDispatcher.dispatchedAiAnalyses).toHaveLength(1);

    const r2 = await apiRequest<BugReportSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { title: 'Second bug', description: 'Needs dispatch' },
      },
    );
    fakeDispatcher.failNextDispatchWith = new ServiceUnavailableException('Redis unavailable');
    const failedAnalyze = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${r2.data.id}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(failedAnalyze.status).toBe(503);
    expect(store.bugReports.get(r2.data.id)!.status).toBe('open');

    const okSecondAnalyze = await apiRequest<AnalyzeBugReportResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${r2.data.id}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(okSecondAnalyze.status).toBe(202);

    const r3 = await apiRequest<BugReportSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { title: 'Third bug hits queue limit', description: 'Backpressure check' },
      },
    );
    const backpressureRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${r3.data.id}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(backpressureRes.status).toBe(429);
    expect(store.bugReports.get(r3.data.id)!.status).toBe('open');
  });

  it('validates both observedEvidence and BugFinding citations and rejects unsafe unified diffs', async () => {
    const created = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'validateSessionToken empty check failure',
      repositoryId: repoA1.id,
      severity: 'high',
      stackTrace: 'TypeError: fail\n    at validateSessionToken (src/auth/tokenValidator.ts:15:5)',
    });

    fakeChatProvider.nextResponse = {
      severity: 'high',
      observedEvidence: [
        {
          kind: 'code_excerpt',
          summary: 'Valid retrieved code excerpt',
          excerpt: 'return token.trim().length > 0;',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/auth/tokenValidator.ts',
            startLine: 10,
            endLine: 30,
          },
        },
        {
          kind: 'code_excerpt',
          summary: 'Hallucinated code excerpt should be dropped',
          excerpt: 'fakeCode()',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/nonexistent.ts',
            startLine: 1,
            endLine: 5,
          },
        },
        {
          kind: 'log',
          summary: 'Observed log with invalid citation',
          excerpt: 'TypeError: fail',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'wrong_sha',
            filePath: 'src/auth/tokenValidator.ts',
            startLine: 10,
            endLine: 20,
          },
        },
      ],
      hypotheses: [
        {
          rank: 1,
          title: 'Missing null guard before trim',
          hypothesis: 'token may be undefined at runtime before calling trim()',
          confidence: 0.72,
          supportingEvidence: ['Stack frame points to validateSessionToken'],
          contradictingEvidence: ['TypeScript signature says string'],
          verificationStep: 'Add unit test passing undefined as unknown as string',
          citations: [
            {
              repository: repoA1.fullName,
              branch: 'main',
              commitSha: 'sha_a1_v1',
              filePath: 'src/auth/tokenValidator.ts',
              startLine: 10,
              endLine: 20,
            },
            {
              repository: repoA1.fullName,
              branch: 'main',
              commitSha: 'sha_a1_v1',
              filePath: 'src/hallucinated.ts',
              startLine: 1,
              endLine: 5,
            },
          ],
        },
      ],
      suggestedNextStep: 'Check caller of validateSessionToken for nullable token input.',
      insufficientContext: false,
      patchPreview: {
        title: 'Unsafe traversal diff',
        summary: 'Should be rejected by diff validator',
        unifiedDiff: '--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1,1 +1,1 @@\n-a\n+b',
        affectedFiles: ['../../etc/passwd'],
      },
    };

    const result = await bugService.executeBugAnalysis(wsA.id, created.id, ownerA.user.id);
    expect(result.report.status).toBe('analyzed');
    expect(result.report.observedEvidence).toHaveLength(2);
    expect(result.report.observedEvidence[0]!.citation?.filePath).toBe(
      'src/auth/tokenValidator.ts',
    );
    expect(result.report.observedEvidence[1]!.kind).toBe('log');
    expect(result.report.observedEvidence[1]!.citation).toBeUndefined();
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.citations).toHaveLength(1);
    expect(result.findings[0]!.citations[0]!.filePath).toBe('src/auth/tokenValidator.ts');
    expect(result.patchProposals).toHaveLength(0);
  });

  it('replaces fabricated code_excerpt observedEvidence excerpts with redacted chunk slices (L8) and redacts multi-line diff secrets safely (L5)', async () => {
    store.chunks.set('chunk_a1_secret', {
      id: 'chunk_a1_secret',
      workspaceId: wsA.id,
      repositoryId: repoA1.id,
      codeFileId: 'file_a1_secret',
      repositoryFullName: repoA1.fullName,
      branch: 'main',
      commitSha: 'sha_a1_v1',
      filePath: 'src/auth/tokenValidator.ts',
      chunkIndex: 1,
      startLine: 31,
      endLine: 45,
      content: [
        'export function signToken(secret: string) {',
        '  const fallback = "sk_live_' + '51SecretChunkValue1234567890";',
        '  return secret || fallback;',
        '}',
      ].join('\n'),
      symbols: ['signToken'],
      imports: [],
      references: [],
      indexVersion: 'v1',
      embeddingModel: null,
      embeddingDimension: null,
      sourceType: 'GITHUB_CODE',
      isDeleted: false,
    });

    const created = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'signToken and validateSessionToken issue',
      repositoryId: repoA1.id,
      severity: 'high',
      stackTrace: 'at validateSessionToken (src/auth/tokenValidator.ts:15:5)',
    });

    const multiLineSecretDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,4 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+const key = `-----BEGIN PRIVATE KEY-----',
      '+MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQSecretBodyLine',
      '+-----END PRIVATE KEY-----`;',
      '+export function validateSessionToken(token: string) { return Boolean(token && token.trim().length > 0); }',
    ].join('\n');

    fakeChatProvider.nextResponse = {
      severity: 'high',
      observedEvidence: [
        {
          kind: 'code_excerpt',
          summary: 'Fabricated excerpt with omitted citation.excerpt',
          excerpt: 'totallyFabricatedFunctionCall("never existed in repo");',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/auth/tokenValidator.ts',
            startLine: 10,
            endLine: 30,
          },
        },
        {
          kind: 'code_excerpt',
          summary: 'Matching excerpt containing secret must be preserved and secret-redacted',
          excerpt: 'const fallback = "sk_live_' + '51SecretChunkValue1234567890";',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/auth/tokenValidator.ts',
            startLine: 31,
            endLine: 45,
          },
        },
      ],
      hypotheses: [
        {
          rank: 1,
          title: 'Token check and key handling',
          hypothesis: 'validateSessionToken lacks null guard',
          confidence: 0.85,
          supportingEvidence: ['src/auth/tokenValidator.ts:10-30'],
          contradictingEvidence: [],
          verificationStep: 'Run auth tests',
          citations: [
            {
              repository: repoA1.fullName,
              branch: 'main',
              commitSha: 'sha_a1_v1',
              filePath: 'src/auth/tokenValidator.ts',
              startLine: 10,
              endLine: 30,
              excerpt: 'completelyFabricatedHypothesisExcerpt();',
            },
          ],
        },
      ],
      suggestedNextStep: 'Verify locally.',
      insufficientContext: false,
      patchPreview: {
        title: 'Fix validator',
        summary: 'Add null guard',
        unifiedDiff: multiLineSecretDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
      },
    };

    const result = await bugService.executeBugAnalysis(wsA.id, created.id, ownerA.user.id);
    expect(result.report.status).toBe('analyzed');
    expect(result.report.observedEvidence).toHaveLength(2);

    const firstEv = result.report.observedEvidence[0]!;
    expect(firstEv.excerpt).not.toContain('totallyFabricatedFunctionCall');
    expect(firstEv.excerpt).toContain('validateSessionToken');
    expect(firstEv.citation?.excerpt).toBe(firstEv.excerpt);

    const secondEv = result.report.observedEvidence[1]!;
    expect(secondEv.excerpt).not.toContain('sk_live_' + '51SecretChunkValue1234567890');
    expect(secondEv.excerpt).toContain('[REDACTED]');

    const hypCitation = result.findings[0]!.citations[0]!;
    expect(hypCitation.excerpt).not.toContain('completelyFabricatedHypothesisExcerpt');
    expect(hypCitation.excerpt).toContain('validateSessionToken');

    expect(result.patchProposals).toHaveLength(1);
    const diff = result.patchProposals[0]!.unifiedDiff;
    expect(diff).not.toContain('BEGIN PRIVATE KEY');
    expect(diff).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQSecretBodyLine');
    expect(diff).toContain('[REDACTED]');
    expect(validateUnifiedDiff(diff).valid).toBe(true);
  });

  it('guards null-repositoryId patch creation: creates PREVIEW/NOT_RUN only for unambiguous single repo and declines when ambiguous', async () => {
    const validDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,1 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+export function validateSessionToken(token: string) { return Boolean(token && token.trim().length > 0); }',
    ].join('\n');

    const aiPayload = {
      severity: 'medium',
      observedEvidence: [
        {
          kind: 'code_excerpt',
          summary: 'Validator function',
          excerpt: 'token.trim().length > 0',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/auth/tokenValidator.ts',
            startLine: 10,
            endLine: 30,
          },
        },
      ],
      hypotheses: [
        {
          rank: 1,
          title: 'Empty/null token check',
          hypothesis: 'Nullable input is not guarded',
          confidence: 0.8,
          supportingEvidence: ['Line 10'],
          contradictingEvidence: [],
          verificationStep: 'Run auth tests',
          citations: [
            {
              repository: repoA1.fullName,
              branch: 'main',
              commitSha: 'sha_a1_v1',
              filePath: 'src/auth/tokenValidator.ts',
              startLine: 10,
              endLine: 30,
            },
          ],
        },
      ],
      suggestedNextStep: 'Verify caller input.',
      insufficientContext: false,
      patchPreview: {
        title: 'Guard null token',
        summary: 'Add truthiness check before trim()',
        unifiedDiff: validDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
      },
    };

    const singleRepoReport = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'validateSessionToken null input',
      description: 'Crash in validateSessionToken',
    });
    fakeChatProvider.nextResponse = aiPayload;
    const singleResult = await bugService.executeBugAnalysis(
      wsA.id,
      singleRepoReport.id,
      ownerA.user.id,
    );
    expect(singleResult.patchProposals).toHaveLength(1);
    expect(singleResult.patchProposals[0]!.repositoryId).toBe(repoA1.id);
    expect(singleResult.patchProposals[0]!.baseCommitSha).toBe('sha_a1_v1');
    expect(singleResult.patchProposals[0]!.status).toBe('preview');
    expect(singleResult.patchProposals[0]!.verificationStatus).toBe('not_run');

    const repoA2: StoredTestRepo = {
      id: 'repo_a2',
      workspaceId: wsA.id,
      installationId: 'inst_a',
      fullName: 'acme/service-a2',
      defaultBranch: 'main',
      selected: true,
      installationStatus: 'ACTIVE',
      integrationStatus: 'ACTIVE',
      lastKnownCommitSha: 'sha_a2_v1',
      lastIndexedCommitSha: 'sha_a2_v1',
    };
    store.repositories.set(repoA2.id, repoA2);
    store.chunks.set('chunk_a2_auth', {
      id: 'chunk_a2_auth',
      workspaceId: wsA.id,
      repositoryId: repoA2.id,
      codeFileId: 'file_a2_auth',
      repositoryFullName: repoA2.fullName,
      branch: 'main',
      commitSha: 'sha_a2_v1',
      filePath: 'src/auth/tokenValidator.ts',
      chunkIndex: 0,
      startLine: 1,
      endLine: 20,
      content: 'export function validateSessionToken() { return false; }',
      symbols: ['validateSessionToken'],
      imports: [],
      references: [],
      indexVersion: 'v1',
      embeddingModel: null,
      embeddingDimension: null,
      sourceType: 'GITHUB_CODE',
      isDeleted: false,
    });

    const ambiguousReport = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'validateSessionToken ambiguous report',
      description: 'Crash in validateSessionToken across repos',
    });
    fakeChatProvider.nextResponse = aiPayload;
    const ambiguousResult = await bugService.executeBugAnalysis(
      wsA.id,
      ambiguousReport.id,
      ownerA.user.id,
    );
    expect(ambiguousResult.report.status).toBe('analyzed');
    expect(ambiguousResult.findings).toHaveLength(1);
    expect(ambiguousResult.patchProposals).toHaveLength(0);
  });

  it('enforces stale commit blocking for BOTH lastKnownCommitSha and lastIndexedCommitSha, approve/reject/regenerate lifecycle, and tenant isolation/RBAC', async () => {
    const validDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,1 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+export function validateSessionToken(token: string) { return Boolean(token) && token.trim().length > 0; }',
    ].join('\n');

    const report = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'Validator NPE',
      repositoryId: repoA1.id,
      description: 'validateSessionToken crash',
    });

    const makePatch = (baseCommitSha: string): StoredPatchProposal => {
      const now = new Date();
      const id = store.nextId('pat');
      const p: StoredPatchProposal = {
        id,
        bugReportId: report.id,
        workspaceId: wsA.id,
        repositoryId: repoA1.id,
        baseCommitSha,
        targetBranch: 'main',
        title: 'Guard null token',
        summary: 'Add guard',
        unifiedDiff: validDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
        status: 'preview',
        verificationStatus: 'not_run',
        verificationNotes: 'Not run',
        reviewedByUserId: null,
        reviewedAt: null,
        reviewComment: null,
        supersededById: null,
        createdAt: now,
        updatedAt: now,
      };
      store.patchProposals.set(id, p);
      return p;
    };

    const otherWsGet = await apiRequest(
      baseUrl,
      `/workspaces/${wsB.id}/bug-intelligence/reports/${report.id}`,
      { cookie: cookieB },
    );
    expect(otherWsGet.status).toBe(404);

    const viewerList = await apiRequest(baseUrl, `/workspaces/${wsA.id}/bug-intelligence/reports`, {
      cookie: cookieViewerA,
    });
    expect(viewerList.status).toBe(200);

    const viewerCreate = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieViewerA,
        body: { title: 'Viewer cannot create', description: 'Blocked' },
      },
    );
    expect(viewerCreate.status).toBe(403);

    const patchKnownMismatch = makePatch('sha_a1_v1');
    repoA1.lastKnownCommitSha = 'sha_a1_v2_head';
    repoA1.lastIndexedCommitSha = 'sha_a1_v1';
    const staleKnownRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchKnownMismatch.id}/approve`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Try approve' } },
    );
    expect(staleKnownRes.status).toBe(409);
    expect(store.patchProposals.get(patchKnownMismatch.id)!.status).toBe('stale');

    const patchIndexedMismatch = makePatch('sha_a1_v2_head');
    repoA1.lastKnownCommitSha = 'sha_a1_v2_head';
    repoA1.lastIndexedCommitSha = 'sha_a1_v1';
    const staleIndexedRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchIndexedMismatch.id}/approve`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(staleIndexedRes.status).toBe(409);
    expect(store.patchProposals.get(patchIndexedMismatch.id)!.status).toBe('stale');

    const patchBothNull = makePatch('sha_a1_v2_head');
    repoA1.lastKnownCommitSha = null;
    repoA1.lastIndexedCommitSha = null;
    const staleBothNullRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchBothNull.id}/approve`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(staleBothNullRes.status).toBe(409);
    expect(store.patchProposals.get(patchBothNull.id)!.status).toBe('stale');

    const rejectStaleRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchBothNull.id}/reject`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(rejectStaleRes.status).toBe(409);

    repoA1.lastKnownCommitSha = 'sha_a1_v3';
    repoA1.lastIndexedCommitSha = 'sha_a1_v3';
    const patchToApprove = makePatch('sha_a1_v3');
    const approveRes = await apiRequest<PatchProposalSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchToApprove.id}/approve`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Looks safe for manual apply' } },
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.status).toBe('approved');
    expect(approveRes.data.verificationStatus).toBe('not_run');
    expect(approveRes.data.reviewComment).toBe('Looks safe for manual apply');

    const patchToReject = makePatch('sha_a1_v3');
    const rejectRes = await apiRequest<PatchProposalSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchToReject.id}/reject`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Needs different fix' } },
    );
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.data.status).toBe('rejected');

    const approveRejectedRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchToReject.id}/approve`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    expect(approveRejectedRes.status).toBe(409);

    const regenRes = await apiRequest<RegeneratePatchResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patchToApprove.id}/regenerate`,
      { method: 'POST', cookie: cookieA },
    );
    expect(regenRes.status).toBe(202);
    expect(regenRes.data.patch.status).toBe('stale');
    expect(regenRes.data.job.jobType).toBe('AI_ANALYSIS');
    expect(regenRes.data.job.idempotencyKey).toBe(
      `${wsA.id}:bug:${report.id}:regenerate:${patchToApprove.id}:AI_ANALYSIS`,
    );
    expect(fakeDispatcher.dispatchedAiAnalyses.at(-1)?.payload).toEqual({
      indexingJobId: regenRes.data.job.id,
      workspaceId: wsA.id,
      bugReportId: report.id,
      mode: 'regenerate',
      targetPatchId: patchToApprove.id,
      actorUserId: ownerA.user.id,
    });

    const crossPatchRes = await apiRequest(
      baseUrl,
      `/workspaces/${wsB.id}/bug-intelligence/patches/${patchToApprove.id}/approve`,
      { method: 'POST', cookie: cookieB, body: {} },
    );
    expect(crossPatchRes.status).toBe(404);
  });

  it('re-exports stack-trace parser and diff validator helpers and scopes PrismaBugIntelligenceRepository by workspaceId', async () => {
    const parsed = parseDiagnosticContext({
      stackTrace: 'at handleAuth (src/auth/tokenValidator.ts:12:4)',
    });
    expect(parsed.filePaths).toContain('src/auth/tokenValidator.ts');

    const diffCheck = validateUnifiedDiff(
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new',
    );
    expect(diffCheck.valid).toBe(true);

    const queries: Array<{ op: string; args: unknown }> = [];
    const fakePrisma = {
      bugReport: {
        findFirst: async (args: unknown) => {
          queries.push({ op: 'bugReport.findFirst', args });
          return null;
        },
      },
      patchProposal: {
        findFirst: async (args: unknown) => {
          queries.push({ op: 'patchProposal.findFirst', args });
          return null;
        },
      },
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaBugIntelligenceRepository(fakePrisma);
    expect(await prismaRepo.getBugReportDetail('ws_scoped', 'bug_1')).toBeNull();
    expect(await prismaRepo.findPatchForWorkspace('ws_scoped', 'patch_1')).toBeNull();
    expect(queries[0]).toMatchObject({
      op: 'bugReport.findFirst',
      args: { where: { id: 'bug_1', workspaceId: 'ws_scoped' } },
    });
    expect(queries[1]).toMatchObject({
      op: 'patchProposal.findFirst',
      args: { where: { id: 'patch_1', workspaceId: 'ws_scoped' } },
    });
  });

  it('redacts nested metadata keys (x-api-key, aws_secret_access_key, credential) on createBugReport while preserving safe fields', async () => {
    const res = await apiRequest<BugReportSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        cookie: cookieA,
        body: {
          title: 'Nested metadata secret redaction check',
          repositoryId: repoA1.id,
          description: 'Request failed at downstream webhook',
          metadata: {
            environment: 'staging',
            nested: {
              'x-api-key': 'raw_nested_x_api_key_secret',
              aws_secret_access_key: 'raw_aws_secret_access_key_value',
              credential: 'raw_nested_credential_value',
              safeTag: 'checkout-v2',
            },
          },
        },
      },
    );

    expect(res.status).toBe(201);
    const stored = store.bugReports.get(res.data.id)!;
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain('raw_nested_x_api_key_secret');
    expect(serialized).not.toContain('raw_aws_secret_access_key_value');
    expect(serialized).not.toContain('raw_nested_credential_value');
    expect(stored.metadata).toEqual({
      environment: 'staging',
      nested: {
        'x-api-key': '[REDACTED]',
        aws_secret_access_key: '[REDACTED]',
        credential: '[REDACTED]',
        safeTag: 'checkout-v2',
      },
    });
  });

  it('enforces strict PREVIEW-only patch review state machine and atomic Prisma PREVIEW preconditions', async () => {
    const validDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,1 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+export function validateSessionToken(token: string) { return Boolean(token && token.trim().length > 0); }',
    ].join('\n');

    const report = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'Patch review state machine bug',
      repositoryId: repoA1.id,
      description: 'validateSessionToken issue',
    });

    const createPatchWithStatus = (status: PatchProposalStatus): StoredPatchProposal => {
      const now = new Date();
      const id = store.nextId('pat');
      const p: StoredPatchProposal = {
        id,
        bugReportId: report.id,
        workspaceId: wsA.id,
        repositoryId: repoA1.id,
        baseCommitSha: repoA1.lastKnownCommitSha!,
        targetBranch: 'main',
        title: 'Guard null token',
        summary: 'Add guard',
        unifiedDiff: validDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
        status,
        verificationStatus: 'not_run',
        verificationNotes: 'Not run',
        reviewedByUserId: null,
        reviewedAt: null,
        reviewComment: null,
        supersededById: null,
        createdAt: now,
        updatedAt: now,
      };
      store.patchProposals.set(id, p);
      return p;
    };

    for (const status of ['approved', 'rejected', 'stale'] as const) {
      const patch = createPatchWithStatus(status);
      const res = await apiRequest(
        baseUrl,
        `/workspaces/${wsA.id}/bug-intelligence/patches/${patch.id}/approve`,
        { method: 'POST', cookie: cookieA, body: { comment: 'Attempt invalid approve' } },
      );
      expect(res.status).toBe(409);
      expect(store.patchProposals.get(patch.id)!.status).toBe(status);
    }

    for (const status of ['approved', 'rejected', 'stale'] as const) {
      const patch = createPatchWithStatus(status);
      const res = await apiRequest(
        baseUrl,
        `/workspaces/${wsA.id}/bug-intelligence/patches/${patch.id}/reject`,
        { method: 'POST', cookie: cookieA, body: { comment: 'Attempt invalid reject' } },
      );
      expect(res.status).toBe(409);
      expect(store.patchProposals.get(patch.id)!.status).toBe(status);
    }

    const livePatch = createPatchWithStatus('preview');
    const firstApprove = await apiRequest<PatchProposalSummary>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${livePatch.id}/approve`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Approved once' } },
    );
    expect(firstApprove.status).toBe(200);
    expect(firstApprove.data.status).toBe('approved');

    const secondApprove = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${livePatch.id}/approve`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Double approve' } },
    );
    expect(secondApprove.status).toBe(409);

    const rejectAfterApprove = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${livePatch.id}/reject`,
      { method: 'POST', cookie: cookieA, body: { comment: 'Reject after approve' } },
    );
    expect(rejectAfterApprove.status).toBe(409);

    const racePatch = createPatchWithStatus('preview');
    const originalFindPatch = store.findPatchForWorkspace.bind(store);
    const findSpy = async (workspaceId: string, patchId: string) => {
      const result = await originalFindPatch(workspaceId, patchId);
      if (patchId === racePatch.id) {
        store.patchProposals.get(racePatch.id)!.status = 'stale';
      }
      return result;
    };
    store.findPatchForWorkspace = findSpy;
    try {
      await expect(
        bugService.approvePatch(wsA.id, racePatch.id, ownerA.user.id, { comment: 'Race' }),
      ).rejects.toThrow(ConflictException);
    } finally {
      store.findPatchForWorkspace = originalFindPatch;
    }

    const updateCalls: Array<{ op: string; args: unknown }> = [];
    const fakePrisma = {
      patchProposal: {
        updateMany: async (args: unknown) => {
          updateCalls.push({ op: 'patchProposal.updateMany', args });
          return { count: 0 };
        },
        findFirst: async () => null,
      },
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaBugIntelligenceRepository(fakePrisma);
    expect(
      await prismaRepo.approvePatch({
        workspaceId: wsA.id,
        patchId: 'pat_race',
        actorUserId: ownerA.user.id,
        comment: null,
        now: new Date(),
      }),
    ).toBeNull();
    expect(
      await prismaRepo.rejectPatch({
        workspaceId: wsA.id,
        patchId: 'pat_race',
        actorUserId: ownerA.user.id,
        comment: null,
        now: new Date(),
      }),
    ).toBeNull();
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[0]).toMatchObject({
      op: 'patchProposal.updateMany',
      args: { where: { id: 'pat_race', workspaceId: wsA.id, status: 'PREVIEW' } },
    });
    expect(updateCalls[1]).toMatchObject({
      op: 'patchProposal.updateMany',
      args: { where: { id: 'pat_race', workspaceId: wsA.id, status: 'PREVIEW' } },
    });
  });

  it('prevents concurrent analyze and regenerate jobs on the same BugReport with 409 Conflict without mutating patch status', async () => {
    const validDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,1 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+export function validateSessionToken(token: string) { return Boolean(token && token.trim().length > 0); }',
    ].join('\n');

    const report = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'Concurrent analysis guard check',
      repositoryId: repoA1.id,
      description: 'validateSessionToken crash',
    });

    const makePreviewPatch = () => {
      const now = new Date();
      const id = store.nextId('pat');
      const p: StoredPatchProposal = {
        id,
        bugReportId: report.id,
        workspaceId: wsA.id,
        repositoryId: repoA1.id,
        baseCommitSha: repoA1.lastKnownCommitSha!,
        targetBranch: 'main',
        title: 'Guard null token',
        summary: 'Add guard',
        unifiedDiff: validDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
        status: 'preview',
        verificationStatus: 'not_run',
        verificationNotes: 'Not run',
        reviewedByUserId: null,
        reviewedAt: null,
        reviewComment: null,
        supersededById: null,
        createdAt: now,
        updatedAt: now,
      };
      store.patchProposals.set(id, p);
      return p;
    };

    const patch1 = makePreviewPatch();
    const patch2 = makePreviewPatch();

    const analyzeRes = await apiRequest<AnalyzeBugReportResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${report.id}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(analyzeRes.status).toBe(202);
    expect(store.bugReports.get(report.id)!.status).toBe('analyzing');

    const regenDuringAnalyze = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patch1.id}/regenerate`,
      { method: 'POST', cookie: cookieA },
    );
    expect(regenDuringAnalyze.status).toBe(409);
    expect(store.patchProposals.get(patch1.id)!.status).toBe('preview');

    store.indexingJobs.get(analyzeRes.data.job.id)!.status = 'COMPLETED';
    store.bugReports.get(report.id)!.status = 'analyzed';

    const regen1 = await apiRequest<RegeneratePatchResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patch1.id}/regenerate`,
      { method: 'POST', cookie: cookieA },
    );
    expect(regen1.status).toBe(202);
    expect(store.patchProposals.get(patch1.id)!.status).toBe('stale');
    expect(store.bugReports.get(report.id)!.status).toBe('analyzing');

    const analyzeDuringRegen = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${report.id}/analyze`,
      { method: 'POST', cookie: cookieA },
    );
    expect(analyzeDuringRegen.status).toBe(409);

    const regenOtherPatchDuringRegen = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patch2.id}/regenerate`,
      { method: 'POST', cookie: cookieA },
    );
    expect(regenOtherPatchDuringRegen.status).toBe(409);
    expect(store.patchProposals.get(patch2.id)!.status).toBe('preview');

    const dupRegen1 = await apiRequest<RegeneratePatchResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/patches/${patch1.id}/regenerate`,
      { method: 'POST', cookie: cookieA },
    );
    expect(dupRegen1.status).toBe(202);
    expect(dupRegen1.data.deduplicated).toBe(true);
    expect(dupRegen1.data.job.id).toBe(regen1.data.job.id);

    const txPatchUpdates: unknown[] = [];
    const fakeTx = {
      bugReport: {
        findFirst: async () => ({
          id: report.id,
          workspaceId: wsA.id,
          status: 'ANALYZING',
        }),
        updateMany: async () => ({ count: 0 }),
      },
      patchProposal: {
        findFirst: async () => ({
          id: patch2.id,
          bugReportId: report.id,
          workspaceId: wsA.id,
          status: 'PREVIEW',
        }),
        updateMany: async (args: unknown) => {
          txPatchUpdates.push(args);
          return { count: 1 };
        },
      },
    };
    const fakePrisma = {
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaBugIntelligenceRepository(fakePrisma);
    await expect(prismaRepo.markBugReportAnalyzing(wsA.id, report.id)).rejects.toThrow(
      ConflictException,
    );
    await expect(prismaRepo.markPatchStaleAndStartRegeneration(wsA.id, patch2.id)).rejects.toThrow(
      ConflictException,
    );
    expect(txPatchUpdates).toHaveLength(0);
  });

  it('forces NEEDS_MORE_CONTEXT and declines PatchProposal when zero valid code citations exist across evidence and findings', async () => {
    const created = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'validateSessionToken ungrounded AI output',
      repositoryId: repoA1.id,
      severity: 'high',
      stackTrace: 'TypeError: fail\n    at validateSessionToken (src/auth/tokenValidator.ts:15:5)',
    });

    const validDiff = [
      '--- a/src/auth/tokenValidator.ts',
      '+++ b/src/auth/tokenValidator.ts',
      '@@ -10,1 +10,1 @@',
      '-export function validateSessionToken(token: string) { return token.trim().length > 0; }',
      '+export function validateSessionToken(token: string) { return Boolean(token && token.trim().length > 0); }',
    ].join('\n');

    fakeChatProvider.nextResponse = {
      severity: 'high',
      observedEvidence: [
        {
          kind: 'log',
          summary: 'Observed TypeError in log',
          excerpt: 'TypeError: fail',
        },
        {
          kind: 'code_excerpt',
          summary: 'Hallucinated code excerpt should be dropped',
          excerpt: 'doNotExist()',
          citation: {
            repository: repoA1.fullName,
            branch: 'main',
            commitSha: 'sha_a1_v1',
            filePath: 'src/does-not-exist.ts',
            startLine: 1,
            endLine: 10,
          },
        },
      ],
      hypotheses: [
        {
          rank: 1,
          title: 'Ungrounded hypothesis',
          hypothesis: 'Claims bug without any valid retrieved citation',
          confidence: 0.75,
          supportingEvidence: ['Log mentions TypeError'],
          contradictingEvidence: [],
          verificationStep: 'Inspect source file',
          citations: [
            {
              repository: repoA1.fullName,
              branch: 'main',
              commitSha: 'wrong_commit_sha',
              filePath: 'src/auth/tokenValidator.ts',
              startLine: 10,
              endLine: 20,
            },
          ],
        },
      ],
      suggestedNextStep: 'Verify repository index and attach accurate stack trace.',
      insufficientContext: false,
      patchPreview: {
        title: 'Should be declined due to zero valid citations',
        summary: 'Ungrounded patch',
        unifiedDiff: validDiff,
        affectedFiles: ['src/auth/tokenValidator.ts'],
      },
    };

    const result = await bugService.executeBugAnalysis(wsA.id, created.id, ownerA.user.id);
    expect(result.report.insufficientContext).toBe(true);
    expect(result.report.status).toBe('needs_more_context');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.citations).toHaveLength(0);
    expect(result.patchProposals).toHaveLength(0);
  });

  it('serves ordered multi-agent stageTraces on report detail and GET .../traces with VIEWER RBAC and strict cross-workspace isolation', async () => {
    const report = await bugService.createBugReport(wsA.id, ownerA.user.id, {
      title: 'Multi-agent stage traces isolation & ordering test',
      repositoryId: repoA1.id,
      severity: 'high',
      description: 'Verify ordered stage traces endpoint and RBAC/tenancy.',
    });

    const addTrace = (input: {
      runId: string;
      stageOrder: number;
      stageName: MultiAgentStageName;
      status: MultiAgentStageStatus;
      createdAtIso: string;
    }) => {
      const id = store.nextId('trc');
      store.stageTraces.set(id, {
        id,
        workspaceId: wsA.id,
        bugReportId: report.id,
        indexingJobId: null,
        runId: input.runId,
        stageOrder: input.stageOrder,
        stageName: input.stageName,
        status: input.status,
        model: input.stageName === 'retriever' ? null : 'fake-model',
        promptTokens: input.stageName === 'retriever' ? null : 120,
        completionTokens: input.stageName === 'retriever' ? null : 45,
        durationMs: 25,
        inputSummary: { stage: input.stageName },
        outputSummary: { ok: true },
        validationWarnings:
          input.status === 'downgraded' ? ['Downgraded uncited hypothesis #2'] : [],
        createdAt: input.createdAtIso,
      });
    };

    addTrace({
      runId: 'run_1',
      stageOrder: 1,
      stageName: 'planner',
      status: 'completed',
      createdAtIso: '2026-12-19T01:00:00.000Z',
    });
    addTrace({
      runId: 'run_1',
      stageOrder: 2,
      stageName: 'retriever',
      status: 'completed',
      createdAtIso: '2026-12-19T01:00:00.100Z',
    });
    addTrace({
      runId: 'run_2',
      stageOrder: 1,
      stageName: 'planner',
      status: 'completed',
      createdAtIso: '2026-12-19T02:00:00.000Z',
    });
    addTrace({
      runId: 'run_2',
      stageOrder: 2,
      stageName: 'retriever',
      status: 'completed',
      createdAtIso: '2026-12-19T02:00:00.100Z',
    });
    addTrace({
      runId: 'run_2',
      stageOrder: 3,
      stageName: 'analyst',
      status: 'completed',
      createdAtIso: '2026-12-19T02:00:00.200Z',
    });
    addTrace({
      runId: 'run_2',
      stageOrder: 4,
      stageName: 'reviewer',
      status: 'downgraded',
      createdAtIso: '2026-12-19T02:00:00.300Z',
    });

    const viewerDetailRes = await apiRequest<BugReportDetail>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${report.id}`,
      { cookie: cookieViewerA },
    );
    expect(viewerDetailRes.status).toBe(200);
    expect(
      viewerDetailRes.data.stageTraces?.map((t) => [t.runId, t.stageOrder, t.stageName]),
    ).toEqual([
      ['run_2', 1, 'planner'],
      ['run_2', 2, 'retriever'],
      ['run_2', 3, 'analyst'],
      ['run_2', 4, 'reviewer'],
    ]);

    const viewerTracesRes = await apiRequest<ListBugReportTracesResponse>(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${report.id}/traces`,
      { cookie: cookieViewerA },
    );
    expect(viewerTracesRes.status).toBe(200);
    expect(viewerTracesRes.data.total).toBe(6);
    expect(viewerTracesRes.data.items.map((t) => [t.runId, t.stageOrder, t.stageName])).toEqual([
      ['run_2', 1, 'planner'],
      ['run_2', 2, 'retriever'],
      ['run_2', 3, 'analyst'],
      ['run_2', 4, 'reviewer'],
      ['run_1', 1, 'planner'],
      ['run_1', 2, 'retriever'],
    ]);

    const crossWsForbidden = await apiRequest(
      baseUrl,
      `/workspaces/${wsA.id}/bug-intelligence/reports/${report.id}/traces`,
      { cookie: cookieB },
    );
    expect(crossWsForbidden.status).toBe(403);

    const crossWsNotFound = await apiRequest(
      baseUrl,
      `/workspaces/${wsB.id}/bug-intelligence/reports/${report.id}/traces`,
      { cookie: cookieB },
    );
    expect(crossWsNotFound.status).toBe(404);

    const traceQueries: Array<{ op: string; args: unknown }> = [];
    const fakePrisma = {
      bugReport: {
        findFirst: async (args: unknown) => {
          traceQueries.push({ op: 'bugReport.findFirst', args });
          return { id: report.id };
        },
      },
      bugAnalysisStageTrace: {
        findMany: async (args: unknown) => {
          traceQueries.push({ op: 'bugAnalysisStageTrace.findMany', args });
          return [
            {
              id: 'tr_4',
              workspaceId: wsA.id,
              bugReportId: report.id,
              indexingJobId: null,
              runId: 'run_p',
              stageOrder: 4,
              stageName: 'REVIEWER',
              status: 'COMPLETED',
              model: 'gpt-4o-mini',
              promptTokens: 50,
              completionTokens: 20,
              durationMs: 12,
              inputSummary: {},
              outputSummary: {},
              validationWarnings: [],
              createdAt: new Date('2026-12-19T03:00:00.300Z'),
            },
            {
              id: 'tr_1',
              workspaceId: wsA.id,
              bugReportId: report.id,
              indexingJobId: null,
              runId: 'run_p',
              stageOrder: 1,
              stageName: 'PLANNER',
              status: 'COMPLETED',
              model: 'gpt-4o-mini',
              promptTokens: 40,
              completionTokens: 15,
              durationMs: 10,
              inputSummary: {},
              outputSummary: {},
              validationWarnings: [],
              createdAt: new Date('2026-12-19T03:00:00.000Z'),
            },
          ];
        },
      },
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaBugIntelligenceRepository(fakePrisma);
    const prismaTraces = await prismaRepo.listBugReportTraces(wsA.id, report.id);
    expect(prismaTraces?.map((t) => [t.stageOrder, t.stageName, t.status])).toEqual([
      [1, 'planner', 'completed'],
      [4, 'reviewer', 'completed'],
    ]);
    expect(traceQueries[0]).toMatchObject({
      op: 'bugReport.findFirst',
      args: { where: { id: report.id, workspaceId: wsA.id } },
    });
    expect(traceQueries[1]).toMatchObject({
      op: 'bugAnalysisStageTrace.findMany',
      args: { where: { workspaceId: wsA.id, bugReportId: report.id } },
    });
  });

  it('orders stageTraces deterministically across runs even when stage timestamps tie or input is unsorted', () => {
    const makeTrace = (
      runId: string,
      stageOrder: number,
      createdAt: string,
    ): BugAnalysisStageTraceSummary => ({
      id: `${runId}_${stageOrder}`,
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      indexingJobId: null,
      runId,
      stageOrder,
      stageName: (['planner', 'retriever', 'analyst', 'reviewer'] as const)[stageOrder - 1]!,
      status: 'completed',
      model: null,
      promptTokens: null,
      completionTokens: null,
      durationMs: 10,
      inputSummary: {},
      outputSummary: {},
      validationWarnings: [],
      createdAt,
    });

    const mixed = [
      makeTrace('run_1', 1, '2026-12-19T01:00:00.000Z'),
      makeTrace('run_2', 4, '2026-12-19T02:00:00.000Z'),
      makeTrace('run_2', 1, '2026-12-19T02:00:00.000Z'),
      makeTrace('run_1', 2, '2026-12-19T01:00:00.000Z'),
    ];
    expect(orderLatestRunStageTraces(mixed).map((t) => [t.runId, t.stageOrder])).toEqual([
      ['run_2', 1],
      ['run_2', 4],
    ]);

    const grouped = orderStageTracesGroupedByRun(mixed);
    expect(grouped.map((t) => [t.runId, t.stageOrder])).toEqual([
      ['run_2', 1],
      ['run_2', 4],
      ['run_1', 1],
      ['run_1', 2],
    ]);

    const tiedMixed = [
      makeTrace('run_1', 2, '2026-12-19T02:00:00.000Z'),
      makeTrace('run_2', 3, '2026-12-19T02:00:00.000Z'),
      makeTrace('run_1', 1, '2026-12-19T02:00:00.000Z'),
      makeTrace('run_2', 1, '2026-12-19T02:00:00.000Z'),
    ];
    expect(orderLatestRunStageTraces(tiedMixed).map((t) => [t.runId, t.stageOrder])).toEqual([
      ['run_2', 1],
      ['run_2', 3],
    ]);
    expect(orderStageTracesGroupedByRun(tiedMixed).map((t) => [t.runId, t.stageOrder])).toEqual([
      ['run_2', 1],
      ['run_2', 3],
      ['run_1', 1],
      ['run_1', 2],
    ]);
  });
});
