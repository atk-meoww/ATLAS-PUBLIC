import { redactSensitiveContent, type EmbeddingProvider } from '@atlas/ai-sdk';
import {
  codeIndexJobPayloadSchema,
  repoSyncJobPayloadSchema,
  type ChangedFileManifestEntry,
  type CodeIndexJobPayload,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import {
  encodeFloat32Vector,
  type Prisma,
  PrismaClient,
  withSqliteBusyRetry,
} from '@atlas/database';
import { redactString } from '@atlas/logger';
import type { IndexingJobLogEntry, QueueLimitsConfig } from '@atlas/shared-types';
import { GithubNotFoundError, type WorkerGithubPort } from '../github/github-app-client';
import {
  InstallationRevokedError,
  IntegrationDisconnectedError,
  JobCancelledError,
  JobPausedError,
  JobTimeoutError,
  JobValidationError,
  RepositoryDeselectedError,
} from './backoff';
import { chunkCodeFile, computeContentHash, type ChunkedCodeSegment } from './chunker';
import {
  containsBinaryNullBytes,
  IndexBudgetTracker,
  isPathExcluded,
  normalizeRepoPath,
} from './file-filter';

export class StaleLeaseError extends Error {
  constructor(message = 'Worker lease is no longer active or owned by this worker') {
    super(message);
    this.name = 'StaleLeaseError';
  }
}

export interface RepoSyncContext {
  abortSignal?: AbortSignal;
  leaseOwner?: string;
}

export interface CodeIndexContext {
  abortSignal?: AbortSignal;
  leaseOwner?: string;
}

export interface JobPolicyState {
  workspaceId: string;
  repositoryId: string;
  installationId: string;
  repositorySelected: boolean;
  installationActive: boolean;
  integrationActive: boolean;
  cancelRequested: boolean;
  pauseRequested: boolean;
  jobStatus: string;
  leaseOwner?: string | null;
  repository: {
    id: string;
    owner: string;
    name: string;
    fullName: string;
    defaultBranch: string;
    lastIndexedCommitSha: string | null;
    lastKnownCommitSha: string | null;
  };
  installation: {
    id: string;
    externalInstallationId: string;
  };
}

export interface ExistingCodeFileRecord {
  id: string;
  filePath: string;
  contentHash: string;
  isDeleted: boolean;
}

export interface StagedUpsertFile {
  filePath: string;
  previousPath?: string;
  contentHash: string;
  language: string | null;
  byteSize: number;
  lineCount: number;
  chunks: ChunkedCodeSegment[];
}

export interface StagedRenameOnlyFile {
  previousPath: string;
  filePath: string;
}

export interface CommitIndexBatchInput {
  workspaceId: string;
  repositoryId: string;
  syncRunId: string;
  indexingJobId: string;
  branch: string;
  targetCommitSha: string;
  upserts: StagedUpsertFile[];
  renames: StagedRenameOnlyFile[];
  deletes: string[];
  filesProcessed: number;
  filesSkipped: number;
  bytesProcessed: number;
  leaseOwner?: string;
}

export interface EnqueueCodeIndexJobInput {
  workspaceId: string;
  repositoryId: string;
  syncRunId: string;
  installationId: string;
  branch: string;
  baseCommitSha: string | null;
  targetCommitSha: string;
  maxAttempts: number;
  isFullFallback: boolean;
  changedFiles: ChangedFileManifestEntry[];
}

export interface EnqueueCodeIndexJobResult {
  indexingJobId: string;
  dispatchGeneration: number;
  bullmqJobId: string;
  status: string;
  deduplicated: boolean;
  payload: CodeIndexJobPayload;
}

/**
 * Computes the generation-scoped BullMQ job identifier without colons (BullMQ 5 forbids `:` in custom jobIds).
 */
export function buildBullmqJobId(jobId: string, dispatchGeneration: number): string {
  return `${jobId}__g${dispatchGeneration}`;
}

/**
 * Storage port abstracting repository policy checks, sync metadata, and atomic index commits.
 */
export interface WorkerIndexingStore {
  getJobPolicyState(params: {
    workspaceId: string;
    repositoryId: string;
    installationId: string;
    indexingJobId: string;
  }): Promise<JobPolicyState | null>;
  findExistingCodeFiles(
    workspaceId: string,
    repositoryId: string,
  ): Promise<ExistingCodeFileRecord[]>;
  appendJobLog(
    indexingJobId: string,
    entry: IndexingJobLogEntry,
    workspaceId?: string,
  ): Promise<void>;
  markSyncRunProcessing(
    syncRunId: string,
    details: { isFullFallback?: boolean; baseCommitSha?: string | null },
    workspaceId?: string,
  ): Promise<void>;
  recordSyncDiscoveryStats(
    syncRunId: string,
    stats: { isFullFallback: boolean; filesSkipped: number },
    workspaceId?: string,
  ): Promise<void>;
  completeRepoSyncWithNoChanges(params: {
    indexingJobId: string;
    syncRunId: string;
    workspaceId: string;
    repositoryId: string;
    targetCommitSha: string;
    filesSkipped: number;
    isFullFallback: boolean;
    leaseOwner?: string;
  }): Promise<void>;
  enqueueOrDeduplicateCodeIndexJob(
    input: EnqueueCodeIndexJobInput,
  ): Promise<EnqueueCodeIndexJobResult>;
  completeRepoSyncJob(
    indexingJobId: string,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void>;
  commitIndexBatch(input: CommitIndexBatchInput): Promise<void>;
  markJobCancelled(
    indexingJobId: string,
    syncRunId?: string | null,
    reason?: string,
    workspaceId?: string,
  ): Promise<void>;
  markJobPaused(
    indexingJobId: string,
    reason?: string,
    syncRunId?: string | null,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void>;
}

/**
 * Queue dispatch bridge used by REPO_SYNC to enqueue metadata-only CODE_INDEX jobs.
 */
export interface WorkerQueueBridge {
  dispatchCodeIndex(
    payload: CodeIndexJobPayload,
    options: { jobId: string; attempts: number },
  ): Promise<void>;
}

export interface IncrementalIndexerOptions {
  store: WorkerIndexingStore;
  github: WorkerGithubPort;
  queueBridge: WorkerQueueBridge;
  limits: QueueLimitsConfig;
  indexVersion: string;
  embeddingProvider?: EmbeddingProvider;
  embeddingBatchSize?: number;
  blobBatchSize?: number;
  nowFn?: () => Date;
}

export interface RepoSyncProcessResult {
  outcome: 'noop' | 'dispatched_code_index';
  isFullFallback: boolean;
  changedFileCount: number;
  filesSkipped: number;
  codeIndexJobId?: string;
}

export interface CodeIndexProcessResult {
  filesProcessed: number;
  filesSkipped: number;
  bytesProcessed: number;
  chunksWritten: number;
}

/**
 * Prisma-backed production store for worker indexing & atomic commit swaps.
 */
export class PrismaWorkerIndexingStore implements WorkerIndexingStore {
  constructor(private readonly prisma: PrismaClient) {}

  async getJobPolicyState(params: {
    workspaceId: string;
    repositoryId: string;
    installationId: string;
    indexingJobId: string;
  }): Promise<JobPolicyState | null> {
    const [job, repo] = await Promise.all([
      this.prisma.indexingJob.findFirst({
        where: { id: params.indexingJobId, workspaceId: params.workspaceId },
        select: {
          id: true,
          status: true,
          cancelRequested: true,
          pauseRequested: true,
          leaseOwner: true,
        },
      }),
      this.prisma.githubRepository.findFirst({
        where: {
          id: params.repositoryId,
          workspaceId: params.workspaceId,
        },
        include: {
          installation: {
            include: {
              integration: {
                select: { status: true },
              },
            },
          },
        },
      }),
    ]);

    if (!job || !repo) {
      return null;
    }

    return {
      workspaceId: params.workspaceId,
      repositoryId: repo.id,
      installationId: repo.installationId,
      repositorySelected: repo.selected,
      installationActive: repo.installation.status === 'ACTIVE',
      integrationActive: repo.installation.integration.status === 'ACTIVE',
      cancelRequested: job.cancelRequested,
      pauseRequested: job.pauseRequested,
      jobStatus: job.status,
      leaseOwner: job.leaseOwner,
      repository: {
        id: repo.id,
        owner: repo.owner,
        name: repo.name,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        lastIndexedCommitSha: repo.lastIndexedCommitSha,
        lastKnownCommitSha: repo.lastKnownCommitSha,
      },
      installation: {
        id: repo.installation.id,
        externalInstallationId: repo.installation.installationId,
      },
    };
  }

  async findExistingCodeFiles(
    workspaceId: string,
    repositoryId: string,
  ): Promise<ExistingCodeFileRecord[]> {
    return this.prisma.codeFile.findMany({
      where: { workspaceId, repositoryId },
      select: {
        id: true,
        filePath: true,
        contentHash: true,
        isDeleted: true,
      },
    });
  }

  async appendJobLog(
    indexingJobId: string,
    entry: IndexingJobLogEntry,
    workspaceId?: string,
  ): Promise<void> {
    await withSqliteBusyRetry(async () => {
      const job = await this.prisma.indexingJob.findFirst({
        where: { id: indexingJobId, ...(workspaceId ? { workspaceId } : {}) },
        select: { workspaceId: true, logs: true },
      });
      if (!job) {
        return;
      }
      const existingLogs = Array.isArray(job.logs)
        ? (job.logs as unknown as IndexingJobLogEntry[])
        : [];
      const safeEntry: IndexingJobLogEntry = {
        timestamp: entry.timestamp,
        level: entry.level,
        event: entry.event,
        message: redactString(entry.message),
      };
      const nextLogs = [...existingLogs, safeEntry].slice(-100);
      await this.prisma.indexingJob.updateMany({
        where: { id: indexingJobId, workspaceId: workspaceId ?? job.workspaceId },
        data: { logs: nextLogs as unknown as Prisma.InputJsonValue },
      });
    });
  }

  async markSyncRunProcessing(
    syncRunId: string,
    details: { isFullFallback?: boolean; baseCommitSha?: string | null },
    workspaceId?: string,
  ): Promise<void> {
    await this.prisma.syncRun.updateMany({
      where: {
        id: syncRunId,
        ...(workspaceId ? { workspaceId } : {}),
        status: { in: ['QUEUED', 'PROCESSING'] },
      },
      data: {
        status: 'PROCESSING',
        startedAt: new Date(),
        ...(details.isFullFallback !== undefined ? { isFullFallback: details.isFullFallback } : {}),
        ...(details.baseCommitSha !== undefined ? { baseCommitSha: details.baseCommitSha } : {}),
      },
    });
  }

  async recordSyncDiscoveryStats(
    syncRunId: string,
    stats: { isFullFallback: boolean; filesSkipped: number },
    workspaceId?: string,
  ): Promise<void> {
    await this.prisma.syncRun.updateMany({
      where: {
        id: syncRunId,
        ...(workspaceId ? { workspaceId } : {}),
        status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
      },
      data: {
        isFullFallback: stats.isFullFallback,
        filesSkipped: stats.filesSkipped,
      },
    });
  }

  async completeRepoSyncWithNoChanges(params: {
    indexingJobId: string;
    syncRunId: string;
    workspaceId: string;
    repositoryId: string;
    targetCommitSha: string;
    filesSkipped: number;
    isFullFallback: boolean;
    leaseOwner?: string;
  }): Promise<void> {
    const now = new Date();
    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const jobResult = await tx.indexingJob.updateMany({
          where: {
            id: params.indexingJobId,
            workspaceId: params.workspaceId,
            status: params.leaseOwner ? 'PROCESSING' : { in: ['QUEUED', 'PROCESSING'] },
            ...(params.leaseOwner ? { leaseOwner: params.leaseOwner } : {}),
            cancelRequested: false,
            pauseRequested: false,
          },
          data: {
            status: 'COMPLETED',
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
          },
        });
        if (jobResult.count === 0) {
          if (params.leaseOwner) {
            const current = await tx.indexingJob.findFirst({
              where: { id: params.indexingJobId, workspaceId: params.workspaceId },
              select: {
                status: true,
                cancelRequested: true,
                pauseRequested: true,
                leaseOwner: true,
              },
            });
            if (current?.leaseOwner !== params.leaseOwner) {
              throw new StaleLeaseError('Worker lease lost before no-change sync completion');
            }
            if (current?.cancelRequested || current?.status === 'CANCELLED') {
              throw new JobCancelledError('Job cancelled before no-change sync completion');
            }
            if (current?.pauseRequested || current?.status === 'PAUSED') {
              throw new JobPausedError('Job paused before no-change sync completion');
            }
            throw new StaleLeaseError('Job is no longer active or lease was lost');
          }
          return;
        }

        await tx.githubRepository.updateMany({
          where: { id: params.repositoryId, workspaceId: params.workspaceId },
          data: {
            lastIndexedCommitSha: params.targetCommitSha,
            lastSyncedAt: now,
          },
        });
        await tx.syncRun.updateMany({
          where: {
            id: params.syncRunId,
            workspaceId: params.workspaceId,
            status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
          },
          data: {
            status: 'COMPLETED',
            isFullFallback: params.isFullFallback,
            filesProcessed: 0,
            filesSkipped: params.filesSkipped,
            bytesProcessed: 0,
            completedAt: now,
            errorCode: null,
            errorMessage: null,
          },
        });
      }),
    );
  }

  async enqueueOrDeduplicateCodeIndexJob(
    input: EnqueueCodeIndexJobInput,
  ): Promise<EnqueueCodeIndexJobResult> {
    const idempotencyKey = `${input.workspaceId}:${input.repositoryId}:${input.targetCommitSha}:CODE_INDEX`;

    const buildPayload = (indexingJobId: string): CodeIndexJobPayload => ({
      indexingJobId,
      syncRunId: input.syncRunId,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      installationId: input.installationId,
      branch: input.branch,
      baseCommitSha: input.baseCommitSha,
      targetCommitSha: input.targetCommitSha,
      isFullFallback: input.isFullFallback,
      changedFiles: input.changedFiles,
    });

    const resolveValidBullmqId = async (existing: {
      id: string;
      status: string;
      dispatchGeneration: number;
      bullmqJobId: string | null;
    }): Promise<string> => {
      const validId =
        existing.bullmqJobId && !existing.bullmqJobId.includes(':')
          ? existing.bullmqJobId
          : buildBullmqJobId(existing.id, existing.dispatchGeneration);
      if (existing.status === 'QUEUED' && existing.bullmqJobId !== validId) {
        await this.prisma.indexingJob.updateMany({
          where: { id: existing.id, workspaceId: input.workspaceId, status: 'QUEUED' },
          data: { bullmqJobId: validId },
        });
      }
      return validId;
    };

    const existing = await this.prisma.indexingJob.findFirst({
      where: {
        workspaceId: input.workspaceId,
        idempotencyKey,
        status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
      },
    });
    if (existing) {
      const bullmqJobId = await resolveValidBullmqId(existing);
      return {
        indexingJobId: existing.id,
        dispatchGeneration: existing.dispatchGeneration,
        bullmqJobId,
        status: existing.status,
        deduplicated: true,
        payload: buildPayload(existing.id),
      };
    }

    try {
      const created = await withSqliteBusyRetry(() =>
        this.prisma.$transaction(async (tx) => {
          const job = await tx.indexingJob.create({
            data: {
              workspaceId: input.workspaceId,
              repositoryId: input.repositoryId,
              syncRunId: input.syncRunId,
              jobType: 'CODE_INDEX',
              status: 'QUEUED',
              commitSha: input.targetCommitSha,
              branch: input.branch,
              idempotencyKey,
              dispatchGeneration: 0,
              maxAttempts: input.maxAttempts,
            },
          });
          const bullmqJobId = buildBullmqJobId(job.id, 0);
          return tx.indexingJob.update({
            where: { id: job.id, workspaceId: input.workspaceId },
            data: { bullmqJobId },
          });
        }),
      );

      return {
        indexingJobId: created.id,
        dispatchGeneration: created.dispatchGeneration,
        bullmqJobId: created.bullmqJobId ?? buildBullmqJobId(created.id, 0),
        status: created.status,
        deduplicated: false,
        payload: buildPayload(created.id),
      };
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2002'
      ) {
        const active = await this.prisma.indexingJob.findFirst({
          where: {
            workspaceId: input.workspaceId,
            idempotencyKey,
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
          },
        });
        if (active) {
          const bullmqJobId = await resolveValidBullmqId(active);
          return {
            indexingJobId: active.id,
            dispatchGeneration: active.dispatchGeneration,
            bullmqJobId,
            status: active.status,
            deduplicated: true,
            payload: buildPayload(active.id),
          };
        }
      }
      throw error;
    }
  }

  async completeRepoSyncJob(
    indexingJobId: string,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void> {
    const result = await this.prisma.indexingJob.updateMany({
      where: {
        id: indexingJobId,
        ...(workspaceId ? { workspaceId } : {}),
        status: leaseOwner ? 'PROCESSING' : { in: ['QUEUED', 'PROCESSING'] },
        ...(leaseOwner ? { leaseOwner } : {}),
        cancelRequested: false,
        pauseRequested: false,
      },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        errorCode: null,
        errorMessage: null,
      },
    });
    if (result.count === 0 && leaseOwner) {
      const current = await this.prisma.indexingJob.findFirst({
        where: { id: indexingJobId, ...(workspaceId ? { workspaceId } : {}) },
        select: {
          status: true,
          cancelRequested: true,
          pauseRequested: true,
          leaseOwner: true,
        },
      });
      if (current?.leaseOwner !== leaseOwner) {
        throw new StaleLeaseError('Worker lease lost before REPO_SYNC completion');
      }
      if (current?.cancelRequested || current?.status === 'CANCELLED') {
        throw new JobCancelledError('Job cancelled before REPO_SYNC completion');
      }
      if (current?.pauseRequested || current?.status === 'PAUSED') {
        throw new JobPausedError('Job paused before REPO_SYNC completion');
      }
      throw new StaleLeaseError('Job is no longer active or lease was lost');
    }
  }

  async commitIndexBatch(input: CommitIndexBatchInput): Promise<void> {
    const now = new Date();
    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const jobUpdate = await tx.indexingJob.updateMany({
          where: {
            id: input.indexingJobId,
            workspaceId: input.workspaceId,
            status: input.leaseOwner ? 'PROCESSING' : { in: ['QUEUED', 'PROCESSING'] },
            ...(input.leaseOwner ? { leaseOwner: input.leaseOwner } : {}),
            cancelRequested: false,
            pauseRequested: false,
          },
          data: {
            status: 'COMPLETED',
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
          },
        });
        if (jobUpdate.count === 0) {
          const current = await tx.indexingJob.findFirst({
            where: { id: input.indexingJobId, workspaceId: input.workspaceId },
            select: {
              status: true,
              cancelRequested: true,
              pauseRequested: true,
              leaseOwner: true,
            },
          });
          if (input.leaseOwner && current?.leaseOwner !== input.leaseOwner) {
            throw new StaleLeaseError('Worker lease lost before commit completion');
          }
          if (current?.cancelRequested || current?.status === 'CANCELLED') {
            throw new JobCancelledError('Job cancelled before commit completion');
          }
          if (current?.pauseRequested || current?.status === 'PAUSED') {
            throw new JobPausedError('Job paused before commit completion');
          }
          if (input.leaseOwner) {
            throw new StaleLeaseError('Job is no longer active or lease was lost before commit');
          }
          throw new JobCancelledError('Job is no longer active for commit');
        }

        const targetPaths = new Set<string>([
          ...input.renames.map((r) => r.filePath),
          ...input.upserts.map((u) => u.filePath),
        ]);

        for (const filePath of input.deletes) {
          if (targetPaths.has(filePath)) {
            continue;
          }
          const existing = await tx.codeFile.findUnique({
            where: {
              workspaceId_repositoryId_filePath: {
                workspaceId: input.workspaceId,
                repositoryId: input.repositoryId,
                filePath,
              },
            },
            select: { id: true },
          });
          if (existing) {
            await tx.codeChunk.deleteMany({
              where: { codeFileId: existing.id, workspaceId: input.workspaceId },
            });
            await tx.codeFile.update({
              where: { id: existing.id, workspaceId: input.workspaceId },
              data: {
                isDeleted: true,
                branch: input.branch,
                commitSha: input.targetCommitSha,
                indexedAt: now,
              },
            });
          }
        }

        for (const upsert of input.upserts) {
          if (
            upsert.previousPath &&
            upsert.previousPath !== upsert.filePath &&
            !targetPaths.has(upsert.previousPath)
          ) {
            const previous = await tx.codeFile.findUnique({
              where: {
                workspaceId_repositoryId_filePath: {
                  workspaceId: input.workspaceId,
                  repositoryId: input.repositoryId,
                  filePath: upsert.previousPath,
                },
              },
              select: { id: true },
            });
            if (previous) {
              await tx.codeChunk.deleteMany({
                where: { codeFileId: previous.id, workspaceId: input.workspaceId },
              });
              await tx.codeFile.update({
                where: { id: previous.id, workspaceId: input.workspaceId },
                data: {
                  isDeleted: true,
                  branch: input.branch,
                  commitSha: input.targetCommitSha,
                  indexedAt: now,
                },
              });
            }
          }
        }

        if (input.renames.length > 0) {
          const resolvedRenames: Array<{ sourceId: string; filePath: string }> = [];
          const claimedSourceIds = new Set<string>();

          for (const rename of input.renames) {
            const previous = await tx.codeFile.findUnique({
              where: {
                workspaceId_repositoryId_filePath: {
                  workspaceId: input.workspaceId,
                  repositoryId: input.repositoryId,
                  filePath: rename.previousPath,
                },
              },
              select: { id: true },
            });
            if (previous && !claimedSourceIds.has(previous.id)) {
              claimedSourceIds.add(previous.id);
              resolvedRenames.push({ sourceId: previous.id, filePath: rename.filePath });
            }
          }

          for (const item of resolvedRenames) {
            await tx.codeFile.update({
              where: { id: item.sourceId, workspaceId: input.workspaceId },
              data: { filePath: `__atlas_rename_tmp__/${item.sourceId}` },
            });
          }

          for (const item of resolvedRenames) {
            const conflictingTarget = await tx.codeFile.findUnique({
              where: {
                workspaceId_repositoryId_filePath: {
                  workspaceId: input.workspaceId,
                  repositoryId: input.repositoryId,
                  filePath: item.filePath,
                },
              },
              select: { id: true },
            });
            if (conflictingTarget && !claimedSourceIds.has(conflictingTarget.id)) {
              await tx.codeChunk.deleteMany({
                where: { codeFileId: conflictingTarget.id, workspaceId: input.workspaceId },
              });
              await tx.codeFile.delete({
                where: { id: conflictingTarget.id, workspaceId: input.workspaceId },
              });
            }
          }

          for (const item of resolvedRenames) {
            await tx.codeFile.update({
              where: { id: item.sourceId, workspaceId: input.workspaceId },
              data: {
                filePath: item.filePath,
                branch: input.branch,
                commitSha: input.targetCommitSha,
                isDeleted: false,
                indexedAt: now,
              },
            });
            await tx.codeChunk.updateMany({
              where: { codeFileId: item.sourceId, workspaceId: input.workspaceId },
              data: {
                filePath: item.filePath,
                branch: input.branch,
                commitSha: input.targetCommitSha,
              },
            });
          }
        }

        for (const upsert of input.upserts) {
          const codeFile = await tx.codeFile.upsert({
            where: {
              workspaceId_repositoryId_filePath: {
                workspaceId: input.workspaceId,
                repositoryId: input.repositoryId,
                filePath: upsert.filePath,
              },
            },
            create: {
              workspaceId: input.workspaceId,
              repositoryId: input.repositoryId,
              sourceType: 'GITHUB_CODE',
              branch: input.branch,
              commitSha: input.targetCommitSha,
              filePath: upsert.filePath,
              contentHash: upsert.contentHash,
              language: upsert.language,
              byteSize: upsert.byteSize,
              lineCount: upsert.lineCount,
              isDeleted: false,
              indexedAt: now,
            },
            update: {
              sourceType: 'GITHUB_CODE',
              branch: input.branch,
              commitSha: input.targetCommitSha,
              contentHash: upsert.contentHash,
              language: upsert.language,
              byteSize: upsert.byteSize,
              lineCount: upsert.lineCount,
              isDeleted: false,
              indexedAt: now,
            },
            select: { id: true },
          });

          await tx.codeChunk.deleteMany({
            where: { codeFileId: codeFile.id, workspaceId: input.workspaceId },
          });
          if (upsert.chunks.length > 0) {
            await tx.codeChunk.createMany({
              data: upsert.chunks.map((chunk) => {
                let embeddingModel: string | null = null;
                let embeddingDimension: number | null = null;
                let embedding: Uint8Array<ArrayBuffer> | null = null;

                if (chunk.embedding && chunk.embedding.length > 0) {
                  const dimension = chunk.embeddingDimension ?? chunk.embedding.length;
                  if (dimension !== chunk.embedding.length) {
                    throw new JobValidationError(
                      `Embedding dimension mismatch before persistence: expected ${dimension}, got ${chunk.embedding.length}`,
                    );
                  }
                  for (let k = 0; k < chunk.embedding.length; k += 1) {
                    const val = chunk.embedding[k];
                    if (typeof val !== 'number' || !Number.isFinite(val)) {
                      throw new JobValidationError(
                        `Embedding vector contains non-finite value at index ${k}`,
                      );
                    }
                  }
                  embeddingModel = chunk.embeddingModel ?? null;
                  embeddingDimension = dimension;
                  const encoded = encodeFloat32Vector(chunk.embedding);
                  const bytes = new Uint8Array(encoded.byteLength);
                  bytes.set(encoded);
                  embedding = bytes;
                }

                return {
                  workspaceId: input.workspaceId,
                  repositoryId: input.repositoryId,
                  codeFileId: codeFile.id,
                  sourceType: 'GITHUB_CODE',
                  branch: input.branch,
                  commitSha: input.targetCommitSha,
                  filePath: upsert.filePath,
                  chunkIndex: chunk.chunkIndex,
                  startLine: chunk.startLine,
                  endLine: chunk.endLine,
                  content: chunk.content,
                  contentHash: chunk.contentHash,
                  symbols: chunk.symbols,
                  imports: chunk.imports,
                  references: chunk.references,
                  indexVersion: chunk.indexVersion,
                  ...(embedding !== null ? { embeddingModel, embeddingDimension, embedding } : {}),
                };
              }),
            });
          }
        }

        await tx.githubRepository.updateMany({
          where: { id: input.repositoryId, workspaceId: input.workspaceId },
          data: {
            lastIndexedCommitSha: input.targetCommitSha,
            lastSyncedAt: now,
          },
        });

        await tx.syncRun.updateMany({
          where: {
            id: input.syncRunId,
            workspaceId: input.workspaceId,
            status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
          },
          data: {
            status: 'COMPLETED',
            filesProcessed: input.filesProcessed,
            filesSkipped: { increment: input.filesSkipped },
            bytesProcessed: input.bytesProcessed,
            completedAt: now,
            errorCode: null,
            errorMessage: null,
          },
        });
      }),
    );
  }

  async markJobCancelled(
    indexingJobId: string,
    syncRunId?: string | null,
    reason?: string,
    workspaceId?: string,
  ): Promise<void> {
    const now = new Date();
    const safeReason = reason ? redactString(reason) : 'Job cancelled at safe point';
    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.indexingJob.updateMany({
          where: {
            id: indexingJobId,
            ...(workspaceId ? { workspaceId } : {}),
            status: { notIn: ['COMPLETED', 'FAILED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelRequested: true,
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: 'JOB_CANCELLED',
            errorMessage: safeReason,
          },
        });
        if (syncRunId) {
          await tx.syncRun.updateMany({
            where: {
              id: syncRunId,
              ...(workspaceId ? { workspaceId } : {}),
              status: { notIn: ['COMPLETED', 'FAILED'] },
            },
            data: {
              status: 'CANCELLED',
              completedAt: now,
              errorCode: 'JOB_CANCELLED',
              errorMessage: safeReason,
            },
          });
        }
      }),
    );
  }

  async markJobPaused(
    indexingJobId: string,
    reason?: string,
    syncRunId?: string | null,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void> {
    const safeReason = reason ? redactString(reason).slice(0, 1000) : undefined;
    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const jobResult = await tx.indexingJob.updateMany({
          where: {
            id: indexingJobId,
            ...(workspaceId ? { workspaceId } : {}),
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            cancelRequested: false,
            ...(leaseOwner
              ? {
                  OR: [{ leaseOwner }, { status: 'PAUSED', pauseRequested: true }],
                }
              : {}),
          },
          data: {
            status: 'PAUSED',
            pauseRequested: true,
            leaseOwner: null,
            leaseExpiresAt: null,
            ...(safeReason !== undefined ? { errorMessage: safeReason } : {}),
          },
        });
        if (syncRunId && jobResult.count > 0) {
          await tx.syncRun.updateMany({
            where: {
              id: syncRunId,
              ...(workspaceId ? { workspaceId } : {}),
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            },
            data: {
              status: 'PAUSED',
            },
          });
        }
      }),
    );
  }
}

/**
 * Implements REPO_SYNC (incremental compare / tree fallback + manifest dispatch)
 * and CODE_INDEX (batched blob fetch, chunking, redaction, safe-points, atomic swap).
 */
export class IncrementalIndexer {
  private readonly blobBatchSize: number;
  private readonly embeddingBatchSize: number;
  private readonly nowFn: () => Date;

  constructor(private readonly options: IncrementalIndexerOptions) {
    this.blobBatchSize = Math.max(1, options.blobBatchSize ?? 20);
    this.embeddingBatchSize = Math.max(1, options.embeddingBatchSize ?? 32);
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private normalizeExecutionContext(
    contextOrSignal?: AbortSignal | RepoSyncContext | CodeIndexContext,
  ): { abortSignal?: AbortSignal; leaseOwner?: string } {
    if (!contextOrSignal) {
      return {};
    }
    if (typeof (contextOrSignal as AbortSignal).aborted === 'boolean') {
      return { abortSignal: contextOrSignal as AbortSignal };
    }
    return contextOrSignal as RepoSyncContext | CodeIndexContext;
  }

  private async assertSafePoint(
    params: {
      workspaceId: string;
      repositoryId: string;
      installationId: string;
      indexingJobId: string;
      syncRunId?: string;
      leaseOwner?: string;
    },
    abortSignal?: AbortSignal,
  ): Promise<JobPolicyState> {
    if (abortSignal?.aborted) {
      throw new JobTimeoutError('Job execution exceeded configured timeout');
    }

    const state = await this.options.store.getJobPolicyState(params);
    if (!state) {
      throw new RepositoryDeselectedError('Repository or indexing job record no longer exists');
    }

    if (
      params.leaseOwner &&
      state.leaseOwner !== undefined &&
      (state.jobStatus !== 'PROCESSING' || state.leaseOwner !== params.leaseOwner)
    ) {
      throw new StaleLeaseError('Worker lease is no longer active for this job');
    }

    if (state.cancelRequested || state.jobStatus === 'CANCELLED') {
      await this.options.store.markJobCancelled(
        params.indexingJobId,
        params.syncRunId,
        'Job cancelled at safe point',
        params.workspaceId,
      );
      throw new JobCancelledError('Job cancelled at safe point');
    }

    if (state.pauseRequested || state.jobStatus === 'PAUSED') {
      await this.options.store.markJobPaused(
        params.indexingJobId,
        'Job paused at safe point',
        params.syncRunId,
        params.leaseOwner,
        params.workspaceId,
      );
      throw new JobPausedError('Job paused at safe point');
    }

    if (!state.integrationActive) {
      throw new IntegrationDisconnectedError('GitHub integration is disconnected or revoked');
    }

    if (!state.installationActive) {
      throw new InstallationRevokedError('GitHub App installation is suspended or revoked');
    }

    if (!state.repositorySelected) {
      throw new RepositoryDeselectedError('Repository is no longer selected for indexing');
    }

    return state;
  }

  async processRepoSync(
    rawPayload: unknown,
    contextOrSignal?: AbortSignal | RepoSyncContext,
  ): Promise<RepoSyncProcessResult> {
    const { abortSignal, leaseOwner } = this.normalizeExecutionContext(contextOrSignal);
    const parsed = repoSyncJobPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new JobValidationError(`Invalid REPO_SYNC payload: ${parsed.error.message}`);
    }
    const payload: RepoSyncJobPayload = parsed.data;

    const state = await this.assertSafePoint(
      {
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        installationId: payload.installationId,
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        leaseOwner,
      },
      abortSignal,
    );

    const baselineSha = state.repository.lastIndexedCommitSha ?? payload.baseCommitSha;
    await this.options.store.markSyncRunProcessing(
      payload.syncRunId,
      {
        baseCommitSha: baselineSha,
      },
      payload.workspaceId,
    );

    if (
      state.repository.lastIndexedCommitSha &&
      state.repository.lastIndexedCommitSha === payload.targetCommitSha
    ) {
      await this.options.store.completeRepoSyncWithNoChanges({
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        targetCommitSha: payload.targetCommitSha,
        filesSkipped: 0,
        isFullFallback: false,
        leaseOwner,
      });
      return {
        outcome: 'noop',
        isFullFallback: false,
        changedFileCount: 0,
        filesSkipped: 0,
      };
    }

    const tokenResponse = await this.options.github.createInstallationAccessToken(
      state.installation.externalInstallationId,
    );
    const token = tokenResponse.token;
    const { owner, name } = state.repository;

    let isFullFallback = false;
    let fallbackReason: string | undefined;
    let filesSkipped = 0;
    const changedFiles: ChangedFileManifestEntry[] = [];

    if (baselineSha) {
      try {
        const compare = await this.options.github.compareCommits(
          token,
          owner,
          name,
          baselineSha,
          payload.targetCommitSha,
        );

        if (compare.truncated) {
          isFullFallback = true;
          fallbackReason = 'compare_truncated';
        } else if (compare.status === 'diverged') {
          isFullFallback = true;
          fallbackReason = 'compare_diverged';
        } else {
          let acceptedCount = 0;
          for (const file of compare.files) {
            const filePath = normalizeRepoPath(file.filename);
            if (file.status === 'removed') {
              if (!isPathExcluded(filePath).excluded) {
                changedFiles.push({ action: 'delete', filePath });
              } else {
                filesSkipped += 1;
              }
              continue;
            }

            if (file.status === 'renamed' && file.previousFilename) {
              const previousPath = normalizeRepoPath(file.previousFilename);
              const prevExcluded = isPathExcluded(previousPath).excluded;
              const nextExcluded = isPathExcluded(filePath).excluded;

              if (prevExcluded && nextExcluded) {
                filesSkipped += 1;
                continue;
              }
              if (!prevExcluded && nextExcluded) {
                changedFiles.push({ action: 'delete', filePath: previousPath });
                filesSkipped += 1;
                continue;
              }
              if (acceptedCount >= this.options.limits.maxFilesPerJob) {
                filesSkipped += 1;
                continue;
              }
              if (prevExcluded && !nextExcluded) {
                changedFiles.push({
                  action: 'upsert',
                  filePath,
                  ...(file.sha ? { blobSha: file.sha } : {}),
                });
                acceptedCount += 1;
                continue;
              }
              changedFiles.push({
                action: 'rename',
                filePath,
                previousPath,
                ...(file.sha ? { blobSha: file.sha } : {}),
              });
              acceptedCount += 1;
              continue;
            }

            if (isPathExcluded(filePath).excluded) {
              filesSkipped += 1;
              continue;
            }

            if (acceptedCount >= this.options.limits.maxFilesPerJob) {
              filesSkipped += 1;
              continue;
            }

            changedFiles.push({
              action: 'upsert',
              filePath,
              ...(file.sha ? { blobSha: file.sha } : {}),
            });
            acceptedCount += 1;
          }
        }
      } catch (error) {
        if (error instanceof GithubNotFoundError) {
          isFullFallback = true;
          fallbackReason = 'compare_baseline_not_found';
        } else {
          throw error;
        }
      }
    } else {
      isFullFallback = true;
      fallbackReason = 'missing_baseline_commit';
    }

    if (isFullFallback) {
      await this.options.store.appendJobLog(
        payload.indexingJobId,
        {
          timestamp: this.nowFn().toISOString(),
          level: 'info',
          event: 'full_index_fallback',
          message: `Falling back to full tree index (${fallbackReason ?? 'unknown_reason'})`,
        },
        payload.workspaceId,
      );

      const tree = await this.options.github.getCommitTree(
        token,
        owner,
        name,
        payload.targetCommitSha,
      );
      if (tree.truncated) {
        throw new JobValidationError(
          `Repository tree for commit ${payload.targetCommitSha} was truncated by GitHub; cannot safely compute full-tree sync`,
        );
      }

      const budget = new IndexBudgetTracker(this.options.limits);
      const activeTreePaths = new Set<string>();

      for (const entry of tree.entries) {
        if (entry.type !== 'blob') {
          continue;
        }
        const filePath = normalizeRepoPath(entry.path);
        const pathCheck = isPathExcluded(filePath);
        if (pathCheck.excluded) {
          budget.recordSkipped();
          continue;
        }
        activeTreePaths.add(filePath);
        const size = entry.size ?? 0;
        const budgetCheck = budget.canAccept(size);
        if (!budgetCheck.allowed) {
          budget.recordSkipped();
          continue;
        }
        budget.recordProcessed(size);
        changedFiles.push({
          action: 'upsert',
          filePath,
          blobSha: entry.sha,
          ...(entry.size !== undefined ? { byteSize: entry.size } : {}),
        });
      }

      const existingFiles = await this.options.store.findExistingCodeFiles(
        payload.workspaceId,
        payload.repositoryId,
      );
      for (const existing of existingFiles) {
        if (!existing.isDeleted && !activeTreePaths.has(existing.filePath)) {
          changedFiles.push({
            action: 'delete',
            filePath: existing.filePath,
          });
        }
      }

      filesSkipped += budget.filesSkipped;
    }

    await this.assertSafePoint(
      {
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        installationId: payload.installationId,
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        leaseOwner,
      },
      abortSignal,
    );

    if (changedFiles.length === 0) {
      await this.options.store.completeRepoSyncWithNoChanges({
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        targetCommitSha: payload.targetCommitSha,
        filesSkipped,
        isFullFallback,
        leaseOwner,
      });
      return {
        outcome: 'noop',
        isFullFallback,
        changedFileCount: 0,
        filesSkipped,
      };
    }

    await this.options.store.recordSyncDiscoveryStats(
      payload.syncRunId,
      {
        isFullFallback,
        filesSkipped,
      },
      payload.workspaceId,
    );

    const maxAttempts = Math.max(1, this.options.limits.maxJobRetries + 1);
    const child = await this.options.store.enqueueOrDeduplicateCodeIndexJob({
      workspaceId: payload.workspaceId,
      repositoryId: payload.repositoryId,
      syncRunId: payload.syncRunId,
      installationId: payload.installationId,
      branch: payload.branch,
      baseCommitSha: baselineSha ?? null,
      targetCommitSha: payload.targetCommitSha,
      maxAttempts,
      isFullFallback,
      changedFiles,
    });

    if (!child.deduplicated || child.status === 'QUEUED') {
      await this.options.queueBridge.dispatchCodeIndex(child.payload, {
        jobId: child.bullmqJobId,
        attempts: maxAttempts,
      });
    }

    await this.options.store.completeRepoSyncJob(
      payload.indexingJobId,
      leaseOwner,
      payload.workspaceId,
    );

    return {
      outcome: 'dispatched_code_index',
      isFullFallback,
      changedFileCount: changedFiles.length,
      filesSkipped,
      codeIndexJobId: child.indexingJobId,
    };
  }

  async processCodeIndex(
    rawPayload: unknown,
    contextOrSignal?: AbortSignal | CodeIndexContext,
  ): Promise<CodeIndexProcessResult> {
    const { abortSignal, leaseOwner } = this.normalizeExecutionContext(contextOrSignal);
    const parsed = codeIndexJobPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new JobValidationError(`Invalid CODE_INDEX payload: ${parsed.error.message}`);
    }
    const payload: CodeIndexJobPayload = parsed.data;

    const initialState = await this.assertSafePoint(
      {
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        installationId: payload.installationId,
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        leaseOwner,
      },
      abortSignal,
    );

    const existingRecords = await this.options.store.findExistingCodeFiles(
      payload.workspaceId,
      payload.repositoryId,
    );
    const existingByPath = new Map<string, ExistingCodeFileRecord>(
      existingRecords.map((record) => [record.filePath, record]),
    );

    const upserts: StagedUpsertFile[] = [];
    const renames: StagedRenameOnlyFile[] = [];
    const deletes: string[] = [];
    const budget = new IndexBudgetTracker(this.options.limits);
    let chunksWritten = 0;

    if (payload.changedFiles.length > 0) {
      const needsBlobFetch = payload.changedFiles.some(
        (entry) => entry.action !== 'delete' && Boolean(entry.blobSha),
      );
      const token = needsBlobFetch
        ? (
            await this.options.github.createInstallationAccessToken(
              initialState.installation.externalInstallationId,
            )
          ).token
        : '';

      const { owner, name } = initialState.repository;

      for (let i = 0; i < payload.changedFiles.length; i += this.blobBatchSize) {
        await this.assertSafePoint(
          {
            workspaceId: payload.workspaceId,
            repositoryId: payload.repositoryId,
            installationId: payload.installationId,
            indexingJobId: payload.indexingJobId,
            syncRunId: payload.syncRunId,
            leaseOwner,
          },
          abortSignal,
        );

        const batch = payload.changedFiles.slice(i, i + this.blobBatchSize);
        for (const entry of batch) {
          const normalizedPath = normalizeRepoPath(entry.filePath);

          if (entry.action === 'delete') {
            deletes.push(normalizedPath);
            continue;
          }

          if (isPathExcluded(normalizedPath).excluded) {
            if (entry.action === 'rename' && entry.previousPath) {
              deletes.push(normalizeRepoPath(entry.previousPath));
            }
            budget.recordSkipped();
            continue;
          }

          if (
            entry.contentHash &&
            entry.action === 'upsert' &&
            existingByPath.get(normalizedPath)?.isDeleted === false &&
            existingByPath.get(normalizedPath)?.contentHash === entry.contentHash
          ) {
            budget.recordSkipped();
            continue;
          }

          if (!entry.blobSha) {
            budget.recordSkipped();
            continue;
          }

          const preflightSize = entry.byteSize ?? 1;
          if (!budget.canAccept(preflightSize).allowed) {
            if (entry.action === 'rename' && entry.previousPath) {
              deletes.push(normalizeRepoPath(entry.previousPath));
            }
            budget.recordSkipped();
            continue;
          }

          const blob = await this.options.github.getBlobContent(token, owner, name, entry.blobSha);

          if (
            !budget.canAccept(blob.buffer.byteLength).allowed ||
            containsBinaryNullBytes(blob.buffer)
          ) {
            if (entry.action === 'rename' && entry.previousPath) {
              deletes.push(normalizeRepoPath(entry.previousPath));
            }
            budget.recordSkipped();
            continue;
          }

          const rawText = blob.buffer.toString('utf8');
          const decodedUtf8Bytes = Buffer.byteLength(rawText, 'utf8');
          if (!budget.canAccept(decodedUtf8Bytes).allowed) {
            if (entry.action === 'rename' && entry.previousPath) {
              deletes.push(normalizeRepoPath(entry.previousPath));
            }
            budget.recordSkipped();
            continue;
          }

          const contentHash = computeContentHash(rawText);

          if (entry.action === 'upsert') {
            const existing = existingByPath.get(normalizedPath);
            if (existing && !existing.isDeleted && existing.contentHash === contentHash) {
              budget.recordSkipped();
              continue;
            }
          }

          if (entry.action === 'rename' && entry.previousPath) {
            const previousPath = normalizeRepoPath(entry.previousPath);
            const existingPrev = existingByPath.get(previousPath);
            if (
              existingPrev &&
              !existingPrev.isDeleted &&
              existingPrev.contentHash === contentHash
            ) {
              renames.push({ previousPath, filePath: normalizedPath });
              budget.recordProcessed(decodedUtf8Bytes);
              continue;
            }
          }

          const chunked = chunkCodeFile({
            filePath: normalizedPath,
            rawContent: rawText,
            indexVersion: this.options.indexVersion,
          });

          if (!budget.canAccept(chunked.byteSize).allowed) {
            if (entry.action === 'rename' && entry.previousPath) {
              deletes.push(normalizeRepoPath(entry.previousPath));
            }
            budget.recordSkipped();
            continue;
          }

          budget.recordProcessed(chunked.byteSize);
          chunksWritten += chunked.chunks.length;
          upserts.push({
            filePath: normalizedPath,
            ...(entry.action === 'rename' && entry.previousPath
              ? { previousPath: normalizeRepoPath(entry.previousPath) }
              : {}),
            contentHash: chunked.contentHash,
            language: chunked.language,
            byteSize: chunked.byteSize,
            lineCount: chunked.lineCount,
            chunks: chunked.chunks,
          });
        }
      }
    }

    if (this.options.embeddingProvider && upserts.length > 0) {
      await this.populateChunkEmbeddings(
        this.options.embeddingProvider,
        upserts,
        {
          workspaceId: payload.workspaceId,
          repositoryId: payload.repositoryId,
          installationId: payload.installationId,
          indexingJobId: payload.indexingJobId,
          syncRunId: payload.syncRunId,
          leaseOwner,
        },
        abortSignal,
      );
    }

    await this.assertSafePoint(
      {
        workspaceId: payload.workspaceId,
        repositoryId: payload.repositoryId,
        installationId: payload.installationId,
        indexingJobId: payload.indexingJobId,
        syncRunId: payload.syncRunId,
        leaseOwner,
      },
      abortSignal,
    );

    await this.options.store.commitIndexBatch({
      workspaceId: payload.workspaceId,
      repositoryId: payload.repositoryId,
      syncRunId: payload.syncRunId,
      indexingJobId: payload.indexingJobId,
      branch: payload.branch,
      targetCommitSha: payload.targetCommitSha,
      upserts,
      renames,
      deletes,
      filesProcessed: budget.filesProcessed,
      filesSkipped: budget.filesSkipped,
      bytesProcessed: budget.bytesProcessed,
      leaseOwner,
    });

    return {
      filesProcessed: budget.filesProcessed,
      filesSkipped: budget.filesSkipped,
      bytesProcessed: budget.bytesProcessed,
      chunksWritten,
    };
  }

  private async populateChunkEmbeddings(
    embeddingProvider: EmbeddingProvider,
    upserts: StagedUpsertFile[],
    safePointParams: {
      workspaceId: string;
      repositoryId: string;
      installationId: string;
      indexingJobId: string;
      syncRunId?: string;
      leaseOwner?: string;
    },
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const allChunks = upserts.flatMap((upsert) => upsert.chunks);
    if (allChunks.length === 0) {
      return;
    }

    for (let i = 0; i < allChunks.length; i += this.embeddingBatchSize) {
      await this.assertSafePoint(safePointParams, abortSignal);

      const batchChunks = allChunks.slice(i, i + this.embeddingBatchSize);
      const batchTexts = batchChunks.map((chunk) => redactSensitiveContent(chunk.content));
      const result = await embeddingProvider.embedBatch(batchTexts);

      if (!Number.isInteger(result.dimension) || result.dimension <= 0) {
        throw new JobValidationError(
          `Embedding provider returned invalid dimension: ${String(result.dimension)}`,
        );
      }

      if (
        embeddingProvider.configuredDimension !== undefined &&
        result.dimension !== embeddingProvider.configuredDimension
      ) {
        throw new JobValidationError(
          `Embedding dimension mismatch: configured ${embeddingProvider.configuredDimension}, provider returned ${result.dimension}`,
        );
      }

      if (result.embeddings.length !== batchChunks.length) {
        throw new JobValidationError(
          `Embedding batch count mismatch: expected ${batchChunks.length}, got ${result.embeddings.length}`,
        );
      }

      const modelName = result.model || embeddingProvider.model;
      for (let j = 0; j < batchChunks.length; j += 1) {
        const chunk = batchChunks[j];
        const vector = result.embeddings[j];
        if (!chunk || !Array.isArray(vector)) {
          throw new JobValidationError(`Missing embedding vector at batch index ${j}`);
        }
        if (vector.length !== result.dimension) {
          throw new JobValidationError(
            `Embedding vector dimension mismatch at batch index ${j}: expected ${result.dimension}, got ${vector.length}`,
          );
        }
        if (
          embeddingProvider.configuredDimension !== undefined &&
          vector.length !== embeddingProvider.configuredDimension
        ) {
          throw new JobValidationError(
            `Embedding vector dimension mismatch at batch index ${j}: configured ${embeddingProvider.configuredDimension}, got ${vector.length}`,
          );
        }
        for (let k = 0; k < vector.length; k += 1) {
          const val = vector[k];
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            throw new JobValidationError(
              `Embedding vector at batch index ${j} contains non-finite value at offset ${k}`,
            );
          }
        }

        chunk.embedding = vector;
        chunk.embeddingModel = modelName;
        chunk.embeddingDimension = result.dimension;
      }
    }
  }
}
