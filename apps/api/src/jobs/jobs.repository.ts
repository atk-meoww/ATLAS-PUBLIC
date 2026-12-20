import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ListJobsQuery } from '@atlas/contracts';
import type {
  DriveItemKind,
  GithubInstallationStatus,
  IntegrationStatus,
  JobStatus,
  JobType,
  Prisma,
  PrismaClient,
  SyncTrigger,
} from '@atlas/database';
import { redactString } from '@atlas/logger';
import type {
  IndexingJobLogEntry,
  IndexingJobSummary,
  QueueLimitsConfig,
  QueueMetricsSummary,
  SyncRunSummary,
} from '@atlas/shared-types';
import { buildBullmqJobId } from './queue-dispatcher';

export const JOBS_REPOSITORY_PORT = Symbol('JOBS_REPOSITORY_PORT');
export const DRIVE_JOBS_PORT = Symbol('DRIVE_JOBS_PORT');

const ACTIVE_JOB_STATUSES: JobStatus[] = ['QUEUED', 'PROCESSING', 'PAUSED'];
const TERMINAL_JOB_STATUSES: JobStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
const GITHUB_AND_CODE_JOB_TYPES: JobType[] = ['REPO_SYNC', 'CODE_INDEX', 'AI_ANALYSIS'];

export interface DriveItemTargetContext {
  id: string;
  workspaceId: string;
  integrationId: string;
  externalFileId: string;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  selected: boolean;
  integrationStatus: IntegrationStatus;
}

export interface CreateDriveSyncJobInput {
  workspaceId: string;
  driveItemId: string;
  idempotencyKey: string;
  maxAttempts: number;
  initialLog: IndexingJobLogEntry;
}

export interface EnqueueDriveSyncRecordResult {
  job: IndexingJobSummary;
  deduplicated: boolean;
}

export interface DriveJobsRepositoryPort {
  findActiveJobByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null>;
  getQueueDepthCounts(
    workspaceId: string,
  ): Promise<{ globalActive: number; workspaceActive: number }>;
  findDriveItemTargetContext(
    workspaceId: string,
    driveItemId: string,
  ): Promise<DriveItemTargetContext | null>;
  createOrReuseDriveSyncJob(input: CreateDriveSyncJobInput): Promise<EnqueueDriveSyncRecordResult>;
  rollbackUndispatchedDriveSyncJob(workspaceId: string, jobId: string): Promise<boolean>;
  cancelJobsForDriveItem(
    workspaceId: string,
    driveItemId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult>;
  cancelDriveJobsForWorkspace(workspaceId: string, now: Date): Promise<BulkJobCancellationResult>;
}

export interface JobRepositoryTargetContext {
  id: string;
  workspaceId: string;
  installationRecordId: string;
  installationExternalId: string;
  githubRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

export interface CreateRepoSyncJobInput {
  workspaceId: string;
  repositoryId: string;
  installationRecordId: string;
  trigger: SyncTrigger;
  branch: string;
  baseCommitSha: string | null;
  targetCommitSha: string;
  idempotencyKey: string;
  maxAttempts: number;
  initialLog: IndexingJobLogEntry;
}

export interface EnqueueRepoSyncRecordResult {
  job: IndexingJobSummary;
  syncRun: SyncRunSummary;
  deduplicated: boolean;
}

export interface CreateAiAnalysisJobInput {
  workspaceId: string;
  bugReportId: string;
  repositoryId: string | null;
  commitSha: string | null;
  branch: string | null;
  idempotencyKey: string;
  maxAttempts: number;
  initialLog: IndexingJobLogEntry;
}

export interface EnqueueAiAnalysisRecordResult {
  job: IndexingJobSummary;
  deduplicated: boolean;
}

export interface PreparedResumeJobResult {
  job: IndexingJobSummary;
  syncRun: SyncRunSummary | null;
  previousGeneration: number;
  previousBullmqJobId: string | null;
}

export interface BulkJobCancellationResult {
  cancelledCount: number;
  cancelRequestedCount: number;
}

export interface JobsRepositoryPort {
  findRepositoryTargetContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<JobRepositoryTargetContext | null>;

  findActiveJobByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null>;

  getQueueDepthCounts(
    workspaceId: string,
  ): Promise<{ globalActive: number; workspaceActive: number }>;

  createOrReuseRepoSyncJob(input: CreateRepoSyncJobInput): Promise<EnqueueRepoSyncRecordResult>;

  createOrReuseAiAnalysisJob(
    input: CreateAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisRecordResult>;

  rollbackUndispatchedSyncRun(
    workspaceId: string,
    syncRunId: string,
    jobId: string,
  ): Promise<boolean>;

  rollbackUndispatchedAiAnalysisJob(workspaceId: string, jobId: string): Promise<boolean>;

  listJobs(
    workspaceId: string,
    query: ListJobsQuery,
  ): Promise<{ items: IndexingJobSummary[]; total: number }>;

  getJobById(workspaceId: string, jobId: string): Promise<IndexingJobSummary | null>;

  getJobWithSyncRun(
    workspaceId: string,
    jobId: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null>;

  pauseJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null>;

  prepareResumeJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<PreparedResumeJobResult | null>;

  revertFailedResume(
    workspaceId: string,
    jobId: string,
    previousGeneration: number,
    previousBullmqJobId: string | null,
  ): Promise<void>;

  cancelJob(
    workspaceId: string,
    jobId: string,
    now: Date,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null>;

  cancelJobsForRepository(
    workspaceId: string,
    repositoryId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult>;

  cancelJobsForWorkspaceOrInstallation(
    workspaceId: string,
    installationRecordId: string | undefined,
    now: Date,
  ): Promise<BulkJobCancellationResult>;

  getQueueMetrics(workspaceId: string, limits: QueueLimitsConfig): Promise<QueueMetricsSummary>;

  findDriveItemTargetContext?(
    workspaceId: string,
    driveItemId: string,
  ): Promise<DriveItemTargetContext | null>;
}

function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

export function normalizeJobLogs(raw: unknown): IndexingJobLogEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized: IndexingJobLogEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const level =
      entry.level === 'info' || entry.level === 'warn' || entry.level === 'error'
        ? entry.level
        : 'info';
    const timestamp =
      typeof entry.timestamp === 'string' && entry.timestamp.length > 0
        ? entry.timestamp
        : new Date().toISOString();
    const event =
      typeof entry.event === 'string' && entry.event.length > 0 ? entry.event : 'job_event';
    const message = typeof entry.message === 'string' ? redactString(entry.message) : '';
    normalized.push({ timestamp, level, event, message });
  }
  return normalized;
}

export function toSyncRunSummary(row: {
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
}): SyncRunSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    installationId: row.installationId,
    trigger: row.trigger,
    targetBranch: row.targetBranch,
    baseCommitSha: row.baseCommitSha,
    targetCommitSha: row.targetCommitSha,
    status: row.status,
    isFullFallback: row.isFullFallback,
    filesProcessed: row.filesProcessed,
    filesSkipped: row.filesSkipped,
    bytesProcessed: row.bytesProcessed,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage ? redactString(row.errorMessage) : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toIndexingJobSummary(row: {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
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
  logs: unknown;
  queuedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
}): IndexingJobSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    syncRunId: row.syncRunId,
    driveItemId: row.driveItemId ?? null,
    jobType: row.jobType,
    status: row.status,
    commitSha: row.commitSha,
    branch: row.branch,
    idempotencyKey: row.idempotencyKey,
    dispatchGeneration: row.dispatchGeneration,
    bullmqJobId: row.bullmqJobId,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    pauseRequested: row.pauseRequested,
    cancelRequested: row.cancelRequested,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: row.leaseExpiresAt ? row.leaseExpiresAt.toISOString() : null,
    lastHeartbeatAt: row.lastHeartbeatAt ? row.lastHeartbeatAt.toISOString() : null,
    nextRetryAt: row.nextRetryAt ? row.nextRetryAt.toISOString() : null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage ? redactString(row.errorMessage) : null,
    isPermanentFailure: row.isPermanentFailure,
    logs: normalizeJobLogs(row.logs),
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function sanitizeLogEntry(entry: IndexingJobLogEntry): IndexingJobLogEntry {
  return {
    timestamp: entry.timestamp,
    level: entry.level,
    event: entry.event,
    message: redactString(entry.message),
  };
}

/**
 * Prisma repository for SyncRun and IndexingJob records.
 * All workspace operations enforce explicit workspaceId scoping.
 */
export class PrismaJobsRepository implements JobsRepositoryPort, DriveJobsRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async findRepositoryTargetContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<JobRepositoryTargetContext | null> {
    const row = await this.getClient().githubRepository.findFirst({
      where: { id: repositoryId, workspaceId },
      include: {
        installation: {
          include: {
            integration: {
              select: { status: true },
            },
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
      installationRecordId: row.installation.id,
      installationExternalId: row.installation.installationId,
      githubRepoId: row.githubRepoId,
      owner: row.owner,
      name: row.name,
      fullName: row.fullName,
      defaultBranch: row.defaultBranch,
      selected: row.selected,
      lastKnownCommitSha: row.lastKnownCommitSha,
      lastIndexedCommitSha: row.lastIndexedCommitSha,
      installationStatus: row.installation.status,
      integrationStatus: row.installation.integration.status,
    };
  }

  async findActiveJobByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null> {
    const row = await this.getClient().indexingJob.findFirst({
      where: {
        workspaceId,
        idempotencyKey,
        status: { in: ACTIVE_JOB_STATUSES },
      },
      include: {
        syncRun: true,
      },
    });

    if (!row) {
      return null;
    }

    return {
      job: toIndexingJobSummary(row),
      syncRun: row.syncRun ? toSyncRunSummary(row.syncRun) : null,
    };
  }

  async getQueueDepthCounts(
    workspaceId: string,
  ): Promise<{ globalActive: number; workspaceActive: number }> {
    const prisma = this.getClient();
    const [globalActive, workspaceActive] = await prisma.$transaction([
      prisma.indexingJob.count({
        where: { status: { in: ACTIVE_JOB_STATUSES } },
      }),
      prisma.indexingJob.count({
        where: { workspaceId, status: { in: ACTIVE_JOB_STATUSES } },
      }),
    ]);

    return { globalActive, workspaceActive };
  }

  async createOrReuseRepoSyncJob(
    input: CreateRepoSyncJobInput,
  ): Promise<EnqueueRepoSyncRecordResult> {
    const prisma = this.getClient();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.indexingJob.findFirst({
            where: {
              workspaceId: input.workspaceId,
              idempotencyKey: input.idempotencyKey,
              status: { in: ACTIVE_JOB_STATUSES },
            },
            include: { syncRun: true },
          });

          if (existing && existing.syncRun) {
            return {
              job: toIndexingJobSummary(existing),
              syncRun: toSyncRunSummary(existing.syncRun),
              deduplicated: true,
            };
          }

          const syncRun = await tx.syncRun.create({
            data: {
              workspaceId: input.workspaceId,
              repositoryId: input.repositoryId,
              installationId: input.installationRecordId,
              trigger: input.trigger,
              targetBranch: input.branch,
              baseCommitSha: input.baseCommitSha,
              targetCommitSha: input.targetCommitSha,
              status: 'QUEUED',
            },
          });

          const initialLog = sanitizeLogEntry(input.initialLog);
          const createdJob = await tx.indexingJob.create({
            data: {
              workspaceId: input.workspaceId,
              repositoryId: input.repositoryId,
              syncRunId: syncRun.id,
              jobType: 'REPO_SYNC',
              status: 'QUEUED',
              commitSha: input.targetCommitSha,
              branch: input.branch,
              idempotencyKey: input.idempotencyKey,
              dispatchGeneration: 0,
              attempts: 0,
              maxAttempts: input.maxAttempts,
              logs: [initialLog] as unknown as Prisma.InputJsonValue,
            },
          });

          const bullmqJobId = buildBullmqJobId(createdJob.id, createdJob.dispatchGeneration);
          const updatedJob = await tx.indexingJob.update({
            where: { id: createdJob.id, workspaceId: input.workspaceId },
            data: { bullmqJobId },
          });

          return {
            job: toIndexingJobSummary(updatedJob),
            syncRun: toSyncRunSummary(syncRun),
            deduplicated: false,
          };
        });
      } catch (error) {
        if (isPrismaUniqueError(error)) {
          const winner = await this.findActiveJobByIdempotencyKey(
            input.workspaceId,
            input.idempotencyKey,
          );
          if (winner && winner.syncRun) {
            return {
              job: winner.job,
              syncRun: winner.syncRun,
              deduplicated: true,
            };
          }
          if (attempt === 0) {
            continue;
          }
        }
        throw error;
      }
    }

    throw new ConflictException('Concurrent sync enqueue conflict; please retry');
  }

  async rollbackUndispatchedSyncRun(
    workspaceId: string,
    syncRunId: string,
    jobId: string,
  ): Promise<boolean> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const deletedJobs = await tx.indexingJob.deleteMany({
        where: { id: jobId, workspaceId, status: 'QUEUED', attempts: 0 },
      });
      if (deletedJobs.count === 0) {
        return false;
      }
      await tx.syncRun.deleteMany({
        where: { id: syncRunId, workspaceId, status: 'QUEUED' },
      });
      return true;
    });
  }

  async createOrReuseAiAnalysisJob(
    input: CreateAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisRecordResult> {
    const prisma = this.getClient();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.indexingJob.findFirst({
            where: {
              workspaceId: input.workspaceId,
              idempotencyKey: input.idempotencyKey,
              status: { in: ACTIVE_JOB_STATUSES },
            },
          });

          if (existing) {
            return {
              job: toIndexingJobSummary(existing),
              deduplicated: true,
            };
          }

          const initialLog = sanitizeLogEntry(input.initialLog);
          const createdJob = await tx.indexingJob.create({
            data: {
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
              attempts: 0,
              maxAttempts: input.maxAttempts,
              logs: [initialLog] as unknown as Prisma.InputJsonValue,
            },
          });

          const bullmqJobId = buildBullmqJobId(createdJob.id, createdJob.dispatchGeneration);
          const updatedJob = await tx.indexingJob.update({
            where: { id: createdJob.id, workspaceId: input.workspaceId },
            data: { bullmqJobId },
          });

          return {
            job: toIndexingJobSummary(updatedJob),
            deduplicated: false,
          };
        });
      } catch (error) {
        if (isPrismaUniqueError(error)) {
          const winner = await this.findActiveJobByIdempotencyKey(
            input.workspaceId,
            input.idempotencyKey,
          );
          if (winner) {
            return {
              job: winner.job,
              deduplicated: true,
            };
          }
          if (attempt === 0) {
            continue;
          }
        }
        throw error;
      }
    }

    throw new ConflictException('Concurrent AI analysis enqueue conflict; please retry');
  }

  async rollbackUndispatchedAiAnalysisJob(workspaceId: string, jobId: string): Promise<boolean> {
    const deleted = await this.getClient().indexingJob.deleteMany({
      where: {
        id: jobId,
        workspaceId,
        jobType: 'AI_ANALYSIS',
        status: 'QUEUED',
        attempts: 0,
      },
    });
    return deleted.count > 0;
  }

  async findDriveItemTargetContext(
    workspaceId: string,
    driveItemId: string,
  ): Promise<DriveItemTargetContext | null> {
    const row = await this.getClient().driveItem.findFirst({
      where: { id: driveItemId, workspaceId },
      include: {
        integration: {
          select: { provider: true, status: true },
        },
      },
    });

    if (!row || row.integration.provider !== 'GOOGLE_DRIVE') {
      return null;
    }

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      integrationId: row.integrationId,
      externalFileId: row.externalFileId,
      name: row.name,
      mimeType: row.mimeType,
      kind: row.kind,
      selected: row.selected,
      integrationStatus: row.integration.status,
    };
  }

  async createOrReuseDriveSyncJob(
    input: CreateDriveSyncJobInput,
  ): Promise<EnqueueDriveSyncRecordResult> {
    const prisma = this.getClient();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.indexingJob.findFirst({
            where: {
              workspaceId: input.workspaceId,
              idempotencyKey: input.idempotencyKey,
              status: { in: ACTIVE_JOB_STATUSES },
            },
          });

          if (existing) {
            return {
              job: toIndexingJobSummary(existing),
              deduplicated: true,
            };
          }

          const initialLog = sanitizeLogEntry(input.initialLog);
          const createdJob = await tx.indexingJob.create({
            data: {
              workspaceId: input.workspaceId,
              repositoryId: null,
              syncRunId: null,
              driveItemId: input.driveItemId,
              jobType: 'DRIVE_SYNC',
              status: 'QUEUED',
              commitSha: null,
              branch: null,
              idempotencyKey: input.idempotencyKey,
              dispatchGeneration: 0,
              attempts: 0,
              maxAttempts: input.maxAttempts,
              logs: [initialLog] as unknown as Prisma.InputJsonValue,
            },
          });

          const bullmqJobId = buildBullmqJobId(createdJob.id, createdJob.dispatchGeneration);
          const updatedJob = await tx.indexingJob.update({
            where: { id: createdJob.id, workspaceId: input.workspaceId },
            data: { bullmqJobId },
          });

          return {
            job: toIndexingJobSummary(updatedJob),
            deduplicated: false,
          };
        });
      } catch (error) {
        if (isPrismaUniqueError(error)) {
          const winner = await this.findActiveJobByIdempotencyKey(
            input.workspaceId,
            input.idempotencyKey,
          );
          if (winner) {
            return {
              job: winner.job,
              deduplicated: true,
            };
          }
          if (attempt === 0) {
            continue;
          }
        }
        throw error;
      }
    }

    throw new ConflictException('Concurrent Drive sync enqueue conflict; please retry');
  }

  async rollbackUndispatchedDriveSyncJob(workspaceId: string, jobId: string): Promise<boolean> {
    const deleted = await this.getClient().indexingJob.deleteMany({
      where: {
        id: jobId,
        workspaceId,
        jobType: 'DRIVE_SYNC',
        status: 'QUEUED',
        attempts: 0,
      },
    });
    return deleted.count > 0;
  }

  async cancelJobsForDriveItem(
    workspaceId: string,
    driveItemId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    const prisma = this.getClient();
    const [cancelled, requested] = await prisma.$transaction([
      prisma.indexingJob.updateMany({
        where: {
          workspaceId,
          driveItemId,
          jobType: 'DRIVE_SYNC',
          status: { in: ['QUEUED', 'PAUSED'] },
        },
        data: {
          status: 'CANCELLED',
          cancelRequested: false,
          completedAt: now,
        },
      }),
      prisma.indexingJob.updateMany({
        where: {
          workspaceId,
          driveItemId,
          jobType: 'DRIVE_SYNC',
          status: 'PROCESSING',
        },
        data: {
          cancelRequested: true,
        },
      }),
    ]);

    return {
      cancelledCount: cancelled.count,
      cancelRequestedCount: requested.count,
    };
  }

  async cancelDriveJobsForWorkspace(
    workspaceId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    const prisma = this.getClient();
    const [cancelled, requested] = await prisma.$transaction([
      prisma.indexingJob.updateMany({
        where: {
          workspaceId,
          jobType: 'DRIVE_SYNC',
          status: { in: ['QUEUED', 'PAUSED'] },
        },
        data: {
          status: 'CANCELLED',
          cancelRequested: false,
          completedAt: now,
        },
      }),
      prisma.indexingJob.updateMany({
        where: {
          workspaceId,
          jobType: 'DRIVE_SYNC',
          status: 'PROCESSING',
        },
        data: {
          cancelRequested: true,
        },
      }),
    ]);

    return {
      cancelledCount: cancelled.count,
      cancelRequestedCount: requested.count,
    };
  }

  async listJobs(
    workspaceId: string,
    query: ListJobsQuery,
  ): Promise<{ items: IndexingJobSummary[]; total: number }> {
    const prisma = this.getClient();
    const where: Prisma.IndexingJobWhereInput = {
      workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.repositoryId ? { repositoryId: query.repositoryId } : {}),
    };

    const [total, rows] = await prisma.$transaction([
      prisma.indexingJob.count({ where }),
      prisma.indexingJob.findMany({
        where,
        orderBy: { queuedAt: 'desc' },
        take: query.limit,
      }),
    ]);

    return {
      items: rows.map(toIndexingJobSummary),
      total,
    };
  }

  async getJobById(workspaceId: string, jobId: string): Promise<IndexingJobSummary | null> {
    const row = await this.getClient().indexingJob.findFirst({
      where: { id: jobId, workspaceId },
    });
    return row ? toIndexingJobSummary(row) : null;
  }

  async getJobWithSyncRun(
    workspaceId: string,
    jobId: string,
  ): Promise<{ job: IndexingJobSummary; syncRun: SyncRunSummary | null } | null> {
    const row = await this.getClient().indexingJob.findFirst({
      where: { id: jobId, workspaceId },
      include: { syncRun: true },
    });

    if (!row) {
      return null;
    }

    return {
      job: toIndexingJobSummary(row),
      syncRun: row.syncRun ? toSyncRunSummary(row.syncRun) : null,
    };
  }

  async pauseJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null> {
    const prisma = this.getClient();
    const sanitizedLog = sanitizeLogEntry(logEntry);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
      });
      if (!existing) {
        return null;
      }

      if (TERMINAL_JOB_STATUSES.includes(existing.status)) {
        throw new ConflictException(`Cannot pause job in ${existing.status} state`);
      }

      if (existing.status === 'PAUSED') {
        return toIndexingJobSummary(existing);
      }

      const nextLogs = [...normalizeJobLogs(existing.logs), sanitizedLog];

      if (existing.status === 'QUEUED') {
        const updated = await tx.indexingJob.updateMany({
          where: { id: jobId, workspaceId, status: 'QUEUED' },
          data: {
            status: 'PAUSED',
            pauseRequested: false,
            logs: nextLogs as unknown as Prisma.InputJsonValue,
          },
        });
        if (updated.count === 0) {
          throw new ConflictException('Job state changed concurrently; retry pause');
        }
        if (existing.syncRunId) {
          await tx.syncRun.updateMany({
            where: { id: existing.syncRunId, workspaceId, status: 'QUEUED' },
            data: { status: 'PAUSED' },
          });
        }
      } else if (existing.status === 'PROCESSING') {
        if (existing.pauseRequested) {
          return toIndexingJobSummary(existing);
        }
        const updated = await tx.indexingJob.updateMany({
          where: { id: jobId, workspaceId, status: 'PROCESSING' },
          data: {
            pauseRequested: true,
            logs: nextLogs as unknown as Prisma.InputJsonValue,
          },
        });
        if (updated.count === 0) {
          throw new ConflictException('Job state changed concurrently; retry pause');
        }
      }

      const refreshed = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
      });
      return refreshed ? toIndexingJobSummary(refreshed) : null;
    });
  }

  async prepareResumeJob(
    workspaceId: string,
    jobId: string,
    logEntry: IndexingJobLogEntry,
  ): Promise<PreparedResumeJobResult | null> {
    const prisma = this.getClient();
    const sanitizedLog = sanitizeLogEntry(logEntry);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
        include: { syncRun: true },
      });
      if (!existing) {
        return null;
      }

      if (existing.status !== 'PAUSED') {
        throw new ConflictException(
          `Only PAUSED jobs can be resumed (current: ${existing.status})`,
        );
      }

      const nextGeneration = existing.dispatchGeneration + 1;
      const nextBullmqJobId = buildBullmqJobId(existing.id, nextGeneration);
      const nextLogs = [...normalizeJobLogs(existing.logs), sanitizedLog];

      const updated = await tx.indexingJob.updateMany({
        where: {
          id: jobId,
          workspaceId,
          status: 'PAUSED',
          dispatchGeneration: existing.dispatchGeneration,
        },
        data: {
          status: 'QUEUED',
          pauseRequested: false,
          cancelRequested: false,
          nextRetryAt: null,
          dispatchGeneration: nextGeneration,
          bullmqJobId: nextBullmqJobId,
          logs: nextLogs as unknown as Prisma.InputJsonValue,
        },
      });

      if (updated.count === 0) {
        throw new ConflictException('Job state changed concurrently; retry resume');
      }

      if (existing.syncRunId) {
        await tx.syncRun.updateMany({
          where: { id: existing.syncRunId, workspaceId, status: 'PAUSED' },
          data: { status: 'QUEUED' },
        });
      }

      const refreshed = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
        include: { syncRun: true },
      });
      if (!refreshed) {
        return null;
      }

      return {
        job: toIndexingJobSummary(refreshed),
        syncRun: refreshed.syncRun ? toSyncRunSummary(refreshed.syncRun) : null,
        previousGeneration: existing.dispatchGeneration,
        previousBullmqJobId: existing.bullmqJobId,
      };
    });
  }

  async revertFailedResume(
    workspaceId: string,
    jobId: string,
    previousGeneration: number,
    previousBullmqJobId: string | null,
  ): Promise<void> {
    const prisma = this.getClient();
    await prisma.$transaction(async (tx) => {
      const existing = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
        select: { syncRunId: true },
      });
      await tx.indexingJob.updateMany({
        where: {
          id: jobId,
          workspaceId,
          status: 'QUEUED',
          dispatchGeneration: previousGeneration + 1,
        },
        data: {
          status: 'PAUSED',
          dispatchGeneration: previousGeneration,
          bullmqJobId: previousBullmqJobId,
        },
      });
      if (existing?.syncRunId) {
        await tx.syncRun.updateMany({
          where: { id: existing.syncRunId, workspaceId, status: 'QUEUED' },
          data: { status: 'PAUSED' },
        });
      }
    });
  }

  private async failAbandonedAiAnalysisBugReports(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    bugReportIds: readonly string[],
  ): Promise<void> {
    const uniqueBugReportIds = Array.from(
      new Set(bugReportIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    );
    if (uniqueBugReportIds.length === 0) {
      return;
    }

    const stillActiveRows = await tx.indexingJob.findMany({
      where: {
        workspaceId,
        bugReportId: { in: uniqueBugReportIds },
        jobType: 'AI_ANALYSIS',
        status: { in: ACTIVE_JOB_STATUSES },
      },
      select: { bugReportId: true },
    });

    const stillActiveBugReportIds = new Set(
      stillActiveRows
        .map((row) => row.bugReportId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );

    const abandonedBugReportIds = uniqueBugReportIds.filter(
      (id) => !stillActiveBugReportIds.has(id),
    );
    if (abandonedBugReportIds.length === 0) {
      return;
    }

    await tx.bugReport.updateMany({
      where: {
        id: { in: abandonedBugReportIds },
        workspaceId,
        status: 'ANALYZING',
      },
      data: { status: 'FAILED' },
    });
  }

  async cancelJob(
    workspaceId: string,
    jobId: string,
    now: Date,
    logEntry: IndexingJobLogEntry,
  ): Promise<IndexingJobSummary | null> {
    const prisma = this.getClient();
    const sanitizedLog = sanitizeLogEntry(logEntry);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
      });
      if (!existing) {
        return null;
      }

      if (TERMINAL_JOB_STATUSES.includes(existing.status)) {
        throw new ConflictException(`Cannot cancel job in ${existing.status} state`);
      }

      const nextLogs = [...normalizeJobLogs(existing.logs), sanitizedLog];

      if (existing.status === 'QUEUED' || existing.status === 'PAUSED') {
        const updated = await tx.indexingJob.updateMany({
          where: { id: jobId, workspaceId, status: { in: ['QUEUED', 'PAUSED'] } },
          data: {
            status: 'CANCELLED',
            cancelRequested: false,
            completedAt: now,
            logs: nextLogs as unknown as Prisma.InputJsonValue,
          },
        });
        if (updated.count === 0) {
          throw new ConflictException('Job state changed concurrently; retry cancel');
        }
        if (
          existing.syncRunId &&
          (existing.jobType === 'CODE_INDEX' || existing.jobType === 'REPO_SYNC')
        ) {
          await tx.syncRun.updateMany({
            where: {
              id: existing.syncRunId,
              workspaceId,
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            },
            data: { status: 'CANCELLED', completedAt: now },
          });
        }
        if (existing.jobType === 'AI_ANALYSIS' && existing.bugReportId) {
          await this.failAbandonedAiAnalysisBugReports(tx, workspaceId, [existing.bugReportId]);
        }
      } else if (existing.status === 'PROCESSING') {
        if (existing.cancelRequested) {
          return toIndexingJobSummary(existing);
        }
        const updated = await tx.indexingJob.updateMany({
          where: { id: jobId, workspaceId, status: 'PROCESSING' },
          data: {
            cancelRequested: true,
            logs: nextLogs as unknown as Prisma.InputJsonValue,
          },
        });
        if (updated.count === 0) {
          throw new ConflictException('Job state changed concurrently; retry cancel');
        }
      }

      const refreshed = await tx.indexingJob.findFirst({
        where: { id: jobId, workspaceId },
      });
      return refreshed ? toIndexingJobSummary(refreshed) : null;
    });
  }

  async cancelJobsForRepository(
    workspaceId: string,
    repositoryId: string,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const [cancellableSyncRunRows, cancellableAiRows] = await Promise.all([
        tx.indexingJob.findMany({
          where: {
            workspaceId,
            repositoryId,
            status: { in: ['QUEUED', 'PAUSED'] },
            jobType: { in: ['REPO_SYNC', 'CODE_INDEX'] },
            syncRunId: { not: null },
          },
          select: { syncRunId: true },
        }),
        tx.indexingJob.findMany({
          where: {
            workspaceId,
            repositoryId,
            status: { in: ['QUEUED', 'PAUSED'] },
            jobType: 'AI_ANALYSIS',
            bugReportId: { not: null },
          },
          select: { bugReportId: true },
        }),
      ]);
      const cancellableSyncRunIds = Array.from(
        new Set(
          cancellableSyncRunRows
            .map((row) => row.syncRunId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      );
      const affectedBugReportIds = Array.from(
        new Set(
          cancellableAiRows
            .map((row) => row.bugReportId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      );

      const [cancelled, requested] = await Promise.all([
        tx.indexingJob.updateMany({
          where: {
            workspaceId,
            repositoryId,
            status: { in: ['QUEUED', 'PAUSED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelRequested: false,
            completedAt: now,
          },
        }),
        tx.indexingJob.updateMany({
          where: {
            workspaceId,
            repositoryId,
            status: 'PROCESSING',
          },
          data: {
            cancelRequested: true,
          },
        }),
      ]);

      await tx.syncRun.updateMany({
        where: {
          workspaceId,
          repositoryId,
          OR: [
            { status: { in: ['QUEUED', 'PAUSED'] } },
            ...(cancellableSyncRunIds.length > 0
              ? [
                  {
                    id: { in: cancellableSyncRunIds },
                    status: 'PROCESSING' as JobStatus,
                    jobs: { none: { status: 'PROCESSING' as JobStatus } },
                  },
                ]
              : []),
          ],
        },
        data: {
          status: 'CANCELLED',
          completedAt: now,
        },
      });

      await this.failAbandonedAiAnalysisBugReports(tx, workspaceId, affectedBugReportIds);

      return {
        cancelledCount: cancelled.count,
        cancelRequestedCount: requested.count,
      };
    });
  }

  async cancelJobsForWorkspaceOrInstallation(
    workspaceId: string,
    installationRecordId: string | undefined,
    now: Date,
  ): Promise<BulkJobCancellationResult> {
    const prisma = this.getClient();
    const jobScope: Prisma.IndexingJobWhereInput = installationRecordId
      ? {
          workspaceId,
          jobType: { in: GITHUB_AND_CODE_JOB_TYPES },
          OR: [
            { repository: { installationId: installationRecordId } },
            { syncRun: { installationId: installationRecordId } },
          ],
        }
      : {
          workspaceId,
          jobType: { in: GITHUB_AND_CODE_JOB_TYPES },
        };

    const syncRunScope: Prisma.SyncRunWhereInput = installationRecordId
      ? { workspaceId, installationId: installationRecordId }
      : { workspaceId };

    return prisma.$transaction(async (tx) => {
      const [cancellableSyncRunRows, cancellableAiRows] = await Promise.all([
        tx.indexingJob.findMany({
          where: {
            ...jobScope,
            status: { in: ['QUEUED', 'PAUSED'] },
            jobType: { in: ['REPO_SYNC', 'CODE_INDEX'] },
            syncRunId: { not: null },
          },
          select: { syncRunId: true },
        }),
        tx.indexingJob.findMany({
          where: {
            ...jobScope,
            status: { in: ['QUEUED', 'PAUSED'] },
            jobType: 'AI_ANALYSIS',
            bugReportId: { not: null },
          },
          select: { bugReportId: true },
        }),
      ]);
      const cancellableSyncRunIds = Array.from(
        new Set(
          cancellableSyncRunRows
            .map((row) => row.syncRunId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      );
      const affectedBugReportIds = Array.from(
        new Set(
          cancellableAiRows
            .map((row) => row.bugReportId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      );

      const [cancelled, requested] = await Promise.all([
        tx.indexingJob.updateMany({
          where: {
            ...jobScope,
            status: { in: ['QUEUED', 'PAUSED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelRequested: false,
            completedAt: now,
          },
        }),
        tx.indexingJob.updateMany({
          where: {
            ...jobScope,
            status: 'PROCESSING',
          },
          data: {
            cancelRequested: true,
          },
        }),
      ]);

      await tx.syncRun.updateMany({
        where: {
          ...syncRunScope,
          OR: [
            { status: { in: ['QUEUED', 'PAUSED'] } },
            ...(cancellableSyncRunIds.length > 0
              ? [
                  {
                    id: { in: cancellableSyncRunIds },
                    status: 'PROCESSING' as JobStatus,
                    jobs: { none: { status: 'PROCESSING' as JobStatus } },
                  },
                ]
              : []),
          ],
        },
        data: {
          status: 'CANCELLED',
          completedAt: now,
        },
      });

      await this.failAbandonedAiAnalysisBugReports(tx, workspaceId, affectedBugReportIds);

      return {
        cancelledCount: cancelled.count,
        cancelRequestedCount: requested.count,
      };
    });
  }

  async getQueueMetrics(
    workspaceId: string,
    limits: QueueLimitsConfig,
  ): Promise<QueueMetricsSummary> {
    const prisma = this.getClient();
    const [groupedCounts, retriedCount, oldestQueued] = await prisma.$transaction([
      prisma.indexingJob.groupBy({
        by: ['status'],
        where: { workspaceId },
        orderBy: { status: 'asc' },
        _count: { _all: true },
      }),
      prisma.indexingJob.count({
        where: { workspaceId, attempts: { gt: 1 } },
      }),
      prisma.indexingJob.findFirst({
        where: { workspaceId, status: 'QUEUED' },
        orderBy: { queuedAt: 'asc' },
        select: { queuedAt: true },
      }),
    ]);

    const counts: Record<JobStatus, number> = {
      QUEUED: 0,
      PROCESSING: 0,
      PAUSED: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };

    for (const row of groupedCounts) {
      const countValue =
        typeof row._count === 'object' && row._count !== null && '_all' in row._count
          ? Number(row._count._all ?? 0)
          : 0;
      counts[row.status] = countValue;
    }

    const oldestQueuedJobAgeMs = oldestQueued
      ? Math.max(0, Date.now() - oldestQueued.queuedAt.getTime())
      : null;

    return {
      workspaceId,
      queued: counts.QUEUED,
      processing: counts.PROCESSING,
      paused: counts.PAUSED,
      completed: counts.COMPLETED,
      failed: counts.FAILED,
      cancelled: counts.CANCELLED,
      retried: retriedCount,
      oldestQueuedJobAgeMs,
      limits,
    };
  }
}
