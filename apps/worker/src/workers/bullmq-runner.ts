import { randomUUID } from 'node:crypto';
import {
  AiConfigurationError,
  createAiChatProvider,
  createEmbeddingProvider,
  type AiChatProvider,
  type AiSdkConfig,
  type EmbeddingProvider,
} from '@atlas/ai-sdk';
import {
  aiAnalysisJobPayloadSchema,
  ATLAS_QUEUE_NAMES,
  driveSyncJobPayloadSchema,
  type AiAnalysisJobPayload,
  type CodeIndexJobPayload,
  type DriveSyncJobPayload,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import { PrismaClient, type JobType } from '@atlas/database';
import type { AtlasLogger } from '@atlas/logger';
import { redactString } from '@atlas/logger';
import type { JobStatus, QueueLimitsConfig } from '@atlas/shared-types';
import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import Redis from 'ioredis';
import {
  BugAnalysisRunner,
  PrismaWorkerBugAnalysisStore,
} from '../bug-intelligence/bug-analysis-runner';
import { WorkerTokenEncryption } from '../common/token-encryption';
import type { WorkerEnvConfig } from '../config/env.schema';
import { WorkerDriveHttpClient } from '../drive/drive-http-client';
import { DriveSyncRunner, PrismaWorkerDriveSyncStore } from '../drive/drive-sync-runner';
import { WorkerGithubAppClient } from '../github/github-app-client';
import {
  classifyJobError,
  computeEffectiveRetryDelayMs,
  JobCancelledError,
  JobPausedError,
  JobTimeoutError,
} from '../indexing/backoff';
import {
  buildBullmqJobId,
  IncrementalIndexer,
  PrismaWorkerIndexingStore,
  StaleLeaseError,
  type WorkerQueueBridge,
} from '../indexing/incremental-indexer';
import type { WorkerRealtimePublisherPort } from '../realtime/realtime-publisher';

const RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
else
  return 0
end
`;

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

export interface RedisSlotClient {
  set(
    key: string,
    value: string,
    expiryMode: 'PX',
    time: number,
    setMode: 'NX',
  ): Promise<'OK' | null>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/**
 * Lease-TTL Redis lock manager enforcing per-workspace sync and per-repository indexing slots.
 * Uses SET NX PX + owner-token Lua renewal/release so crashed workers cannot leak slots permanently.
 */
export class RedisSlotLockManager {
  constructor(private readonly redis: RedisSlotClient) {}

  async acquireSlot(
    keyPrefix: string,
    maxSlots: number,
    ownerToken: string,
    ttlMs: number,
  ): Promise<string | null> {
    const safeMax = Math.max(1, maxSlots);
    const safeTtl = Math.max(1_000, Math.floor(ttlMs));
    for (let slot = 0; slot < safeMax; slot += 1) {
      const key = `${keyPrefix}:${slot}`;
      const result = await this.redis.set(key, ownerToken, 'PX', safeTtl, 'NX');
      if (result === 'OK') {
        return key;
      }
    }
    return null;
  }

  async renewSlot(key: string, ownerToken: string, ttlMs: number): Promise<boolean> {
    const safeTtl = Math.max(1_000, Math.floor(ttlMs));
    const result = await this.redis.eval(RENEW_LOCK_LUA, 1, key, ownerToken, safeTtl);
    return Number(result) === 1;
  }

  async releaseSlot(key: string, ownerToken: string): Promise<boolean> {
    const result = await this.redis.eval(RELEASE_LOCK_LUA, 1, key, ownerToken);
    return Number(result) === 1;
  }
}

export interface BullMqJobLike<TData = unknown> {
  id?: string;
  data: TData;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

export interface AcquireJobAttemptResult {
  allowed: boolean;
  reason?:
    | 'not_found'
    | 'cancelled'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'stale_generation'
    | 'attempts_exhausted';
  attempts?: number;
  maxAttempts?: number;
  syncRunId?: string | null;
  bugReportId?: string | null;
}

export interface ExpiredLeaseReclaimCandidate {
  id: string;
  jobType: JobType;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  commitSha: string | null;
  branch: string | null;
  attempts: number;
  maxAttempts: number;
  previousBullmqJobId: string | null;
  nextBullmqJobId: string;
  nextGeneration: number;
  syncRun: {
    id: string;
    installationId: string;
    trigger: 'MANUAL' | 'WEBHOOK' | 'SCHEDULED';
    targetBranch: string;
    baseCommitSha: string | null;
    targetCommitSha: string;
  } | null;
}

export interface ExpiredProcessingJobRecord {
  id: string;
  jobType: JobType;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  bugReportId?: string | null;
  driveItemId?: string | null;
  idempotencyKey?: string;
  commitSha: string | null;
  branch: string | null;
  attempts: number;
  maxAttempts: number;
  dispatchGeneration: number;
  bullmqJobId: string | null;
  bugReport?: {
    createdByUserId: string;
  } | null;
  driveItem?: {
    selectedByUserId: string | null;
    integration: {
      connectedByUserId: string | null;
    };
  } | null;
  syncRun: {
    id: string;
    installationId: string;
    trigger: 'MANUAL' | 'WEBHOOK' | 'SCHEDULED';
    targetBranch: string;
    baseCommitSha: string | null;
    targetCommitSha: string;
  } | null;
}

export interface ReclaimExpiredLeasesResult {
  reclaimed: number;
  failedExhausted: number;
}

export interface WorkerLeaseStore {
  acquireJobAttempt(params: {
    indexingJobId: string;
    bullmqJobId?: string;
    leaseOwner: string;
    leaseExpiresAt: Date;
  }): Promise<AcquireJobAttemptResult>;
  renewJobLease(params: {
    indexingJobId: string;
    leaseOwner: string;
    leaseExpiresAt: Date;
    heartbeatAt: Date;
  }): Promise<void>;
  markJobScheduledRetry(params: {
    indexingJobId: string;
    leaseOwner?: string;
    nextRetryAt: Date;
    errorCode: string;
    errorMessage: string;
  }): Promise<void>;
  markJobCancelled(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    bugReportId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    reason?: string;
  }): Promise<void>;
  markJobPaused(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    reason?: string;
  }): Promise<void>;
  markJobPermanentFailure(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    bugReportId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    errorCode: string;
    errorMessage: string;
    isPermanentFailure: boolean;
  }): Promise<void>;
  markAiAnalysisFailed?(params: {
    indexingJobId: string;
    workspaceId?: string;
    bugReportId: string;
    leaseOwner?: string;
    errorCode: string;
    errorMessage: string;
    isPermanentFailure: boolean;
  }): Promise<void>;
  listExpiredProcessingJobs(now: Date): Promise<ExpiredProcessingJobRecord[]>;
  reclaimJobForRetry(params: {
    indexingJobId: string;
    nextGeneration: number;
    nextBullmqJobId: string;
    expectedGeneration?: number;
    now?: Date;
  }): Promise<boolean>;
}

export interface WorkerRequeuePort {
  resolvePayload?(params: {
    jobType: JobType;
    previousBullmqJobId: string | null;
    fallbackPayload: Record<string, unknown> | null;
  }): Promise<unknown | null>;
  requeueJob(params: {
    jobType: JobType;
    previousBullmqJobId: string | null;
    nextBullmqJobId: string;
    attempts: number;
    fallbackPayload: Record<string, unknown> | null;
    resolvedPayload?: unknown;
  }): Promise<void>;
}

/**
 * Prisma-backed lease, attempt, retry, failure, and stale-lease recovery store.
 */
export class PrismaWorkerLeaseStore implements WorkerLeaseStore {
  constructor(private readonly prisma: PrismaClient) {}

  async acquireJobAttempt(params: {
    indexingJobId: string;
    bullmqJobId?: string;
    leaseOwner: string;
    leaseExpiresAt: Date;
  }): Promise<AcquireJobAttemptResult> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.indexingJob.findUnique({
        where: { id: params.indexingJobId },
        select: {
          id: true,
          workspaceId: true,
          jobType: true,
          status: true,
          attempts: true,
          maxAttempts: true,
          cancelRequested: true,
          pauseRequested: true,
          startedAt: true,
          syncRunId: true,
          bugReportId: true,
          bullmqJobId: true,
          dispatchGeneration: true,
        },
      });

      if (!existing) {
        return { allowed: false, reason: 'not_found' };
      }

      if (
        existing.bullmqJobId &&
        params.bullmqJobId &&
        existing.bullmqJobId !== params.bullmqJobId
      ) {
        return { allowed: false, reason: 'stale_generation', syncRunId: existing.syncRunId };
      }

      if (existing.status === 'COMPLETED') {
        return { allowed: false, reason: 'completed', syncRunId: existing.syncRunId };
      }

      if (existing.status === 'FAILED') {
        return { allowed: false, reason: 'failed', syncRunId: existing.syncRunId };
      }

      if (existing.cancelRequested || existing.status === 'CANCELLED') {
        await tx.indexingJob.updateMany({
          where: {
            id: existing.id,
            workspaceId: existing.workspaceId,
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelRequested: true,
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: 'JOB_CANCELLED',
            errorMessage: 'Job cancelled before attempt execution',
          },
        });
        if (existing.syncRunId) {
          await tx.syncRun.updateMany({
            where: {
              id: existing.syncRunId,
              workspaceId: existing.workspaceId,
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            },
            data: {
              status: 'CANCELLED',
              completedAt: now,
              errorCode: 'JOB_CANCELLED',
              errorMessage: 'Job cancelled before attempt execution',
            },
          });
        }
        if (existing.jobType === 'AI_ANALYSIS' && existing.bugReportId) {
          const otherActiveJob = await tx.indexingJob.findFirst({
            where: {
              workspaceId: existing.workspaceId,
              bugReportId: existing.bugReportId,
              jobType: 'AI_ANALYSIS',
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
              id: { not: existing.id },
            },
            select: { id: true },
          });
          if (!otherActiveJob) {
            await tx.bugReport?.updateMany({
              where: {
                id: existing.bugReportId,
                workspaceId: existing.workspaceId,
                status: 'ANALYZING',
              },
              data: {
                status: 'FAILED',
              },
            });
          }
        }
        return {
          allowed: false,
          reason: 'cancelled',
          attempts: existing.attempts,
          maxAttempts: existing.maxAttempts,
          syncRunId: existing.syncRunId,
          bugReportId: existing.bugReportId,
        };
      }

      if (existing.pauseRequested || existing.status === 'PAUSED') {
        await tx.indexingJob.updateMany({
          where: {
            id: existing.id,
            workspaceId: existing.workspaceId,
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
          },
          data: {
            status: 'PAUSED',
            pauseRequested: true,
            leaseOwner: null,
            leaseExpiresAt: null,
          },
        });
        return {
          allowed: false,
          reason: 'paused',
          attempts: existing.attempts,
          maxAttempts: existing.maxAttempts,
          syncRunId: existing.syncRunId,
          bugReportId: existing.bugReportId,
        };
      }

      if (existing.attempts >= existing.maxAttempts) {
        await tx.indexingJob.updateMany({
          where: {
            id: existing.id,
            workspaceId: existing.workspaceId,
            status: { in: ['QUEUED', 'PROCESSING'] },
          },
          data: {
            status: 'FAILED',
            isPermanentFailure: false,
            errorCode: 'MAX_ATTEMPTS_EXHAUSTED',
            errorMessage: 'Job reached maximum allowed attempts',
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
          },
        });
        if (existing.syncRunId) {
          await tx.syncRun.updateMany({
            where: {
              id: existing.syncRunId,
              workspaceId: existing.workspaceId,
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            },
            data: {
              status: 'FAILED',
              errorCode: 'MAX_ATTEMPTS_EXHAUSTED',
              errorMessage: 'Job reached maximum allowed attempts',
              completedAt: now,
            },
          });
        }
        if (existing.bugReportId) {
          await tx.bugReport?.updateMany({
            where: {
              id: existing.bugReportId,
              workspaceId: existing.workspaceId,
              status: { notIn: ['RESOLVED'] },
            },
            data: {
              status: 'FAILED',
            },
          });
        }
        return {
          allowed: false,
          reason: 'attempts_exhausted',
          attempts: existing.attempts,
          maxAttempts: existing.maxAttempts,
          syncRunId: existing.syncRunId,
          bugReportId: existing.bugReportId,
        };
      }

      const transition = await tx.indexingJob.updateMany({
        where: {
          id: existing.id,
          workspaceId: existing.workspaceId,
          status: { in: ['QUEUED', 'PROCESSING'] },
          cancelRequested: false,
          pauseRequested: false,
          ...(params.bullmqJobId
            ? { OR: [{ bullmqJobId: params.bullmqJobId }, { bullmqJobId: null }] }
            : {}),
        },
        data: {
          status: 'PROCESSING',
          attempts: { increment: 1 },
          leaseOwner: params.leaseOwner,
          leaseExpiresAt: params.leaseExpiresAt,
          lastHeartbeatAt: now,
          startedAt: existing.startedAt ?? now,
          nextRetryAt: null,
        },
      });

      if (transition.count === 0) {
        return { allowed: false, reason: 'stale_generation', syncRunId: existing.syncRunId };
      }

      return {
        allowed: true,
        attempts: existing.attempts + 1,
        maxAttempts: existing.maxAttempts,
        syncRunId: existing.syncRunId,
        bugReportId: existing.bugReportId,
      };
    });
  }

  async renewJobLease(params: {
    indexingJobId: string;
    leaseOwner: string;
    leaseExpiresAt: Date;
    heartbeatAt: Date;
  }): Promise<void> {
    await this.prisma.indexingJob.updateMany({
      where: {
        id: params.indexingJobId,
        leaseOwner: params.leaseOwner,
        status: 'PROCESSING',
      },
      data: {
        leaseExpiresAt: params.leaseExpiresAt,
        lastHeartbeatAt: params.heartbeatAt,
      },
    });
  }

  async markJobScheduledRetry(params: {
    indexingJobId: string;
    leaseOwner?: string;
    nextRetryAt: Date;
    errorCode: string;
    errorMessage: string;
  }): Promise<void> {
    await this.prisma.indexingJob.updateMany({
      where: {
        id: params.indexingJobId,
        status: 'PROCESSING',
        ...(params.leaseOwner ? { leaseOwner: params.leaseOwner } : {}),
      },
      data: {
        status: 'QUEUED',
        nextRetryAt: params.nextRetryAt,
        errorCode: params.errorCode,
        errorMessage: redactString(params.errorMessage).slice(0, 1000),
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
  }

  async markJobCancelled(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    bugReportId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    reason?: string;
  }): Promise<void> {
    const now = new Date();
    const safeReason = params.reason
      ? redactString(params.reason).slice(0, 1000)
      : 'Job cancelled at safe point';
    await this.prisma.$transaction(async (tx) => {
      const jobResult = await tx.indexingJob.updateMany({
        where: {
          id: params.indexingJobId,
          ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
          status: { notIn: ['COMPLETED', 'FAILED'] },
          ...(params.leaseOwner
            ? {
                OR: [
                  { status: 'CANCELLED' },
                  { cancelRequested: true },
                  { leaseOwner: params.leaseOwner },
                  { leaseOwner: null },
                ],
              }
            : {}),
        },
        data: {
          status: 'CANCELLED',
          cancelRequested: true,
          completedAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          errorCode: 'JOB_CANCELLED',
          errorMessage: safeReason,
        },
      });
      if (jobResult.count === 0) {
        return;
      }

      if (params.syncRunId) {
        await tx.syncRun.updateMany({
          where: {
            id: params.syncRunId,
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

      const jobRecord = await tx.indexingJob.findUnique({
        where: { id: params.indexingJobId },
        select: {
          id: true,
          workspaceId: true,
          jobType: true,
          bugReportId: true,
        },
      });

      const effectiveJobType =
        jobRecord?.jobType ?? (params.bugReportId ? 'AI_ANALYSIS' : undefined);
      const effectiveBugReportId = jobRecord?.bugReportId ?? params.bugReportId ?? null;
      const effectiveWorkspaceId = jobRecord?.workspaceId ?? params.workspaceId;

      if (effectiveJobType === 'AI_ANALYSIS' && effectiveBugReportId && effectiveWorkspaceId) {
        const otherActiveJob = await tx.indexingJob.findFirst({
          where: {
            workspaceId: effectiveWorkspaceId,
            bugReportId: effectiveBugReportId,
            jobType: 'AI_ANALYSIS',
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
            id: { not: params.indexingJobId },
          },
          select: { id: true },
        });
        if (!otherActiveJob) {
          await tx.bugReport?.updateMany({
            where: {
              id: effectiveBugReportId,
              workspaceId: effectiveWorkspaceId,
              status: 'ANALYZING',
            },
            data: {
              status: 'FAILED',
            },
          });
        }
      }
    });
  }

  async markJobPaused(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    reason?: string;
  }): Promise<void> {
    const safeReason = params.reason ? redactString(params.reason).slice(0, 1000) : undefined;
    await this.prisma.$transaction(async (tx) => {
      const jobResult = await tx.indexingJob.updateMany({
        where: {
          id: params.indexingJobId,
          ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
          status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
          cancelRequested: false,
          ...(params.leaseOwner
            ? {
                OR: [{ leaseOwner: params.leaseOwner }, { status: 'PAUSED', pauseRequested: true }],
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
      if (jobResult.count === 0) {
        return;
      }

      const targetSyncRunId =
        params.syncRunId ??
        (
          await tx.indexingJob.findUnique({
            where: { id: params.indexingJobId },
            select: { syncRunId: true },
          })
        )?.syncRunId ??
        null;

      if (targetSyncRunId) {
        await tx.syncRun.updateMany({
          where: {
            id: targetSyncRunId,
            ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
            status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
          },
          data: {
            status: 'PAUSED',
          },
        });
      }
    });
  }

  async markJobPermanentFailure(params: {
    indexingJobId: string;
    syncRunId?: string | null;
    bugReportId?: string | null;
    workspaceId?: string;
    leaseOwner?: string;
    errorCode: string;
    errorMessage: string;
    isPermanentFailure: boolean;
  }): Promise<void> {
    const now = new Date();
    const safeMsg = redactString(params.errorMessage).slice(0, 1000);
    await this.prisma.$transaction(async (tx) => {
      const jobResult = await tx.indexingJob.updateMany({
        where: {
          id: params.indexingJobId,
          ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
          status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
          ...(params.leaseOwner ? { leaseOwner: params.leaseOwner } : {}),
        },
        data: {
          status: 'FAILED',
          isPermanentFailure: params.isPermanentFailure,
          errorCode: params.errorCode,
          errorMessage: safeMsg,
          completedAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
        },
      });
      if (jobResult.count > 0) {
        if (params.syncRunId) {
          await tx.syncRun.updateMany({
            where: {
              id: params.syncRunId,
              status: { notIn: ['CANCELLED', 'COMPLETED', 'FAILED'] },
            },
            data: {
              status: 'FAILED',
              errorCode: params.errorCode,
              errorMessage: safeMsg,
              completedAt: now,
            },
          });
        }

        const existingJobMeta = await tx.indexingJob.findUnique({
          where: { id: params.indexingJobId },
          select: { bugReportId: true, driveItemId: true },
        });

        const targetBugReportId =
          params.bugReportId !== undefined
            ? params.bugReportId
            : (existingJobMeta?.bugReportId ?? null);

        if (targetBugReportId) {
          await tx.bugReport?.updateMany({
            where: {
              id: targetBugReportId,
              ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              status: { notIn: ['RESOLVED'] },
            },
            data: {
              status: 'FAILED',
            },
          });
        }

        const targetDriveItemId = existingJobMeta?.driveItemId ?? null;
        if (targetDriveItemId) {
          await tx.driveItem?.updateMany({
            where: {
              id: targetDriveItemId,
              ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              syncStatus: { not: 'DISCONNECTED' },
            },
            data: {
              syncStatus: 'FAILED',
              errorMessage: safeMsg,
            },
          });
        }
      }
    });
  }

  async markAiAnalysisFailed(params: {
    indexingJobId: string;
    workspaceId?: string;
    bugReportId: string;
    leaseOwner?: string;
    errorCode: string;
    errorMessage: string;
    isPermanentFailure: boolean;
  }): Promise<void> {
    await this.markJobPermanentFailure({
      indexingJobId: params.indexingJobId,
      workspaceId: params.workspaceId,
      bugReportId: params.bugReportId,
      leaseOwner: params.leaseOwner,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
      isPermanentFailure: params.isPermanentFailure,
    });
  }

  async listExpiredProcessingJobs(now: Date): Promise<ExpiredProcessingJobRecord[]> {
    return this.prisma.indexingJob.findMany({
      where: {
        status: 'PROCESSING',
        leaseExpiresAt: { lt: now },
      },
      select: {
        id: true,
        jobType: true,
        workspaceId: true,
        repositoryId: true,
        syncRunId: true,
        bugReportId: true,
        driveItemId: true,
        idempotencyKey: true,
        commitSha: true,
        branch: true,
        attempts: true,
        maxAttempts: true,
        dispatchGeneration: true,
        bullmqJobId: true,
        bugReport: {
          select: {
            createdByUserId: true,
          },
        },
        driveItem: {
          select: {
            selectedByUserId: true,
            integration: {
              select: {
                connectedByUserId: true,
              },
            },
          },
        },
        syncRun: {
          select: {
            id: true,
            installationId: true,
            trigger: true,
            targetBranch: true,
            baseCommitSha: true,
            targetCommitSha: true,
          },
        },
      },
    });
  }

  async reclaimJobForRetry(params: {
    indexingJobId: string;
    nextGeneration: number;
    nextBullmqJobId: string;
    expectedGeneration?: number;
    now?: Date;
  }): Promise<boolean> {
    const result = await this.prisma.indexingJob.updateMany({
      where: {
        id: params.indexingJobId,
        status: 'PROCESSING',
        ...(params.expectedGeneration !== undefined
          ? { dispatchGeneration: params.expectedGeneration }
          : {}),
        ...(params.now ? { leaseExpiresAt: { lt: params.now } } : {}),
      },
      data: {
        status: 'QUEUED',
        dispatchGeneration: params.nextGeneration,
        bullmqJobId: params.nextBullmqJobId,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: new Date(),
      },
    });
    return result.count > 0;
  }
}

export interface JobExecutionContext {
  indexingJobId: string;
  workspaceId?: string;
  jobType?: JobType;
  repositoryId?: string | null;
  syncRunId?: string | null;
  bugReportId?: string | null;
  slotPrefix: string;
  maxSlots: number;
}

export interface WorkerJobExecutionContext {
  abortSignal: AbortSignal;
  leaseOwner: string;
}

export interface WorkerJobCoordinatorOptions {
  leaseStore: WorkerLeaseStore;
  slotLocks: RedisSlotLockManager;
  limits: QueueLimitsConfig;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  slotDeferralMs?: number;
  logger: AtlasLogger;
  realtimePublisher?: WorkerRealtimePublisherPort;
  workerInstanceId?: string;
  nowFn?: () => number;
  randomFn?: () => number;
}

/**
 * Coordinates slot locking (with DelayedError deferral that preserves attempt counts),
 * lease heartbeats, job timeout AbortController, error classification, and stale lease reclamation.
 */
export class WorkerJobCoordinator {
  private readonly slotDeferralMs: number;
  private readonly workerInstanceId: string;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;

  constructor(private readonly options: WorkerJobCoordinatorOptions) {
    this.slotDeferralMs = Math.max(250, options.slotDeferralMs ?? 2_000);
    this.workerInstanceId =
      options.workerInstanceId ?? `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.nowFn = options.nowFn ?? Date.now;
    this.randomFn = options.randomFn ?? Math.random;
  }

  private async publishJobStatusBestEffort(params: {
    workspaceId?: string;
    jobId: string;
    jobType?: JobType;
    status: JobStatus;
    repositoryId?: string | null;
    bugReportId?: string | null;
    attempts: number;
    maxAttempts: number;
    errorCode: string | null;
    errorMessage: string | null;
  }): Promise<void> {
    if (!this.options.realtimePublisher || !params.workspaceId || !params.jobType) {
      return;
    }

    try {
      await this.options.realtimePublisher.publishJobStatus({
        workspaceId: params.workspaceId,
        jobId: params.jobId,
        jobType: params.jobType,
        status: params.status,
        repositoryId: params.repositoryId || null,
        bugReportId: params.bugReportId || null,
        attempts: Math.max(0, params.attempts),
        maxAttempts: Math.max(1, params.maxAttempts),
        errorCode: params.errorCode,
        errorMessage: params.errorMessage,
        updatedAt: new Date(this.nowFn()).toISOString(),
      });
    } catch (error) {
      this.options.logger.warn(
        {
          indexingJobId: params.jobId,
          workspaceId: params.workspaceId,
          status: params.status,
          error: error instanceof Error ? redactString(error.message) : String(error),
        },
        'Failed to publish realtime job status event',
      );
    }
  }

  async executeWithLeaseAndSlot<TData, TResult>(
    bullmqJob: BullMqJobLike<TData>,
    token: string | undefined,
    context: JobExecutionContext,
    handler: (executionContext: WorkerJobExecutionContext) => Promise<TResult>,
  ): Promise<TResult | void> {
    const ownerToken = `${this.workerInstanceId}:${randomUUID()}`;
    const acquiredSlotKey = await this.options.slotLocks.acquireSlot(
      context.slotPrefix,
      context.maxSlots,
      ownerToken,
      this.options.leaseDurationMs,
    );

    if (!acquiredSlotKey) {
      await bullmqJob.moveToDelayed(this.nowFn() + this.slotDeferralMs, token);
      throw new DelayedError('Concurrency slot busy; deferred without consuming attempt');
    }

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const attemptState = await this.options.leaseStore.acquireJobAttempt({
        indexingJobId: context.indexingJobId,
        bullmqJobId: bullmqJob.id,
        leaseOwner: ownerToken,
        leaseExpiresAt: new Date(this.nowFn() + this.options.leaseDurationMs),
      });

      const defaultMaxAttempts = Math.max(1, this.options.limits.maxJobRetries + 1);
      if (!attemptState.allowed) {
        if (attemptState.reason === 'cancelled') {
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'CANCELLED',
            repositoryId: context.repositoryId ?? null,
            bugReportId: context.bugReportId ?? attemptState.bugReportId ?? null,
            attempts: attemptState.attempts ?? 0,
            maxAttempts: attemptState.maxAttempts ?? defaultMaxAttempts,
            errorCode: 'JOB_CANCELLED',
            errorMessage: 'Job cancelled before attempt execution',
          });
          return;
        }
        if (attemptState.reason === 'paused') {
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'PAUSED',
            repositoryId: context.repositoryId ?? null,
            bugReportId: context.bugReportId ?? attemptState.bugReportId ?? null,
            attempts: attemptState.attempts ?? 0,
            maxAttempts: attemptState.maxAttempts ?? defaultMaxAttempts,
            errorCode: null,
            errorMessage: null,
          });
          return;
        }
        if (
          attemptState.reason === 'completed' ||
          attemptState.reason === 'failed' ||
          attemptState.reason === 'stale_generation'
        ) {
          return;
        }
        if (attemptState.reason === 'attempts_exhausted') {
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'FAILED',
            repositoryId: context.repositoryId ?? null,
            bugReportId: context.bugReportId ?? attemptState.bugReportId ?? null,
            attempts: attemptState.attempts ?? 0,
            maxAttempts: attemptState.maxAttempts ?? defaultMaxAttempts,
            errorCode: 'MAX_ATTEMPTS_EXHAUSTED',
            errorMessage: 'Job reached maximum allowed attempts',
          });
        }
        throw new UnrecoverableError(`Job cannot start: ${attemptState.reason ?? 'unknown'}`);
      }

      const attempts = attemptState.attempts ?? 1;
      const maxAttempts = attemptState.maxAttempts ?? defaultMaxAttempts;
      const syncRunId = context.syncRunId ?? attemptState.syncRunId ?? null;
      const bugReportId = context.bugReportId ?? attemptState.bugReportId ?? null;

      await this.publishJobStatusBestEffort({
        workspaceId: context.workspaceId,
        jobId: context.indexingJobId,
        jobType: context.jobType,
        status: 'PROCESSING',
        repositoryId: context.repositoryId ?? null,
        bugReportId,
        attempts,
        maxAttempts,
        errorCode: null,
        errorMessage: null,
      });

      const abortController = new AbortController();
      timeoutTimer = setTimeout(() => {
        abortController.abort(
          new JobTimeoutError('Job execution exceeded configured jobTimeoutMs'),
        );
      }, this.options.limits.jobTimeoutMs);

      heartbeatTimer = setInterval(() => {
        const now = this.nowFn();
        const nextExpiry = new Date(now + this.options.leaseDurationMs);
        void this.options.slotLocks
          .renewSlot(acquiredSlotKey, ownerToken, this.options.leaseDurationMs)
          .catch((err: unknown) => {
            this.options.logger.warn(
              { err, indexingJobId: context.indexingJobId },
              'Failed to renew Redis slot lock TTL',
            );
          });
        void this.options.leaseStore
          .renewJobLease({
            indexingJobId: context.indexingJobId,
            leaseOwner: ownerToken,
            leaseExpiresAt: nextExpiry,
            heartbeatAt: new Date(now),
          })
          .catch((err: unknown) => {
            this.options.logger.warn(
              { err, indexingJobId: context.indexingJobId },
              'Failed to renew DB job lease',
            );
          });
      }, this.options.heartbeatIntervalMs);

      try {
        const result = await handler({
          abortSignal: abortController.signal,
          leaseOwner: ownerToken,
        });
        await this.publishJobStatusBestEffort({
          workspaceId: context.workspaceId,
          jobId: context.indexingJobId,
          jobType: context.jobType,
          status: 'COMPLETED',
          repositoryId: context.repositoryId ?? null,
          bugReportId,
          attempts,
          maxAttempts,
          errorCode: null,
          errorMessage: null,
        });
        return result;
      } catch (error) {
        if (error instanceof StaleLeaseError) {
          this.options.logger.warn(
            { indexingJobId: context.indexingJobId, leaseOwner: ownerToken },
            'Worker lost lease before job completion; exiting cleanly',
          );
          return;
        }

        if (error instanceof JobPausedError) {
          const reason = error.message || 'Job paused at safe point';
          await this.options.leaseStore.markJobPaused({
            indexingJobId: context.indexingJobId,
            syncRunId,
            workspaceId: context.workspaceId,
            leaseOwner: ownerToken,
            reason,
          });
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'PAUSED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: null,
            errorMessage: reason,
          });
          return;
        }

        if (error instanceof JobCancelledError) {
          const reason = error.message || 'Job cancelled at safe point';
          await this.options.leaseStore.markJobCancelled({
            indexingJobId: context.indexingJobId,
            syncRunId,
            bugReportId,
            workspaceId: context.workspaceId,
            leaseOwner: ownerToken,
            reason,
          });
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'CANCELLED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: 'JOB_CANCELLED',
            errorMessage: reason,
          });
          return;
        }

        const effectiveError =
          abortController.signal.aborted && abortController.signal.reason instanceof Error
            ? abortController.signal.reason
            : error;

        if (effectiveError instanceof StaleLeaseError) {
          this.options.logger.warn(
            { indexingJobId: context.indexingJobId, leaseOwner: ownerToken },
            'Worker lost lease before job completion; exiting cleanly',
          );
          return;
        }

        if (effectiveError instanceof JobPausedError) {
          const reason = effectiveError.message || 'Job paused at safe point';
          await this.options.leaseStore.markJobPaused({
            indexingJobId: context.indexingJobId,
            syncRunId,
            workspaceId: context.workspaceId,
            leaseOwner: ownerToken,
            reason,
          });
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'PAUSED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: null,
            errorMessage: reason,
          });
          return;
        }

        if (effectiveError instanceof JobCancelledError) {
          const reason = effectiveError.message || 'Job cancelled at safe point';
          await this.options.leaseStore.markJobCancelled({
            indexingJobId: context.indexingJobId,
            syncRunId,
            bugReportId,
            workspaceId: context.workspaceId,
            leaseOwner: ownerToken,
            reason,
          });
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'CANCELLED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: 'JOB_CANCELLED',
            errorMessage: reason,
          });
          return;
        }

        const classification = classifyJobError(effectiveError);

        if (classification.kind === 'permanent') {
          if (bugReportId && this.options.leaseStore.markAiAnalysisFailed) {
            await this.options.leaseStore.markAiAnalysisFailed({
              indexingJobId: context.indexingJobId,
              workspaceId: context.workspaceId,
              bugReportId,
              leaseOwner: ownerToken,
              errorCode: classification.code,
              errorMessage: classification.message,
              isPermanentFailure: true,
            });
          } else {
            await this.options.leaseStore.markJobPermanentFailure({
              indexingJobId: context.indexingJobId,
              syncRunId,
              bugReportId,
              workspaceId: context.workspaceId,
              leaseOwner: ownerToken,
              errorCode: classification.code,
              errorMessage: classification.message,
              isPermanentFailure: true,
            });
          }
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'FAILED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: classification.code,
            errorMessage: classification.message,
          });
          throw new UnrecoverableError(classification.message);
        }

        if (attempts >= maxAttempts) {
          if (bugReportId && this.options.leaseStore.markAiAnalysisFailed) {
            await this.options.leaseStore.markAiAnalysisFailed({
              indexingJobId: context.indexingJobId,
              workspaceId: context.workspaceId,
              bugReportId,
              leaseOwner: ownerToken,
              errorCode: classification.code,
              errorMessage: classification.message,
              isPermanentFailure: false,
            });
          } else {
            await this.options.leaseStore.markJobPermanentFailure({
              indexingJobId: context.indexingJobId,
              syncRunId,
              bugReportId,
              workspaceId: context.workspaceId,
              leaseOwner: ownerToken,
              errorCode: classification.code,
              errorMessage: classification.message,
              isPermanentFailure: false,
            });
          }
          await this.publishJobStatusBestEffort({
            workspaceId: context.workspaceId,
            jobId: context.indexingJobId,
            jobType: context.jobType,
            status: 'FAILED',
            repositoryId: context.repositoryId ?? null,
            bugReportId,
            attempts,
            maxAttempts,
            errorCode: classification.code,
            errorMessage: classification.message,
          });
          throw new UnrecoverableError(
            `Exhausted ${attempts}/${maxAttempts} attempts: ${classification.message}`,
          );
        }

        const delayMs = computeEffectiveRetryDelayMs({
          attempt: attempts,
          baseMs: this.options.limits.jobBackoffBaseMs,
          maxMs: this.options.limits.jobBackoffMaxMs,
          retryAfterMs: classification.retryAfterMs,
          randomFn: this.randomFn,
        });
        const retryAt = this.nowFn() + delayMs;

        await this.options.leaseStore.markJobScheduledRetry({
          indexingJobId: context.indexingJobId,
          leaseOwner: ownerToken,
          nextRetryAt: new Date(retryAt),
          errorCode: classification.code,
          errorMessage: classification.message,
        });
        await this.publishJobStatusBestEffort({
          workspaceId: context.workspaceId,
          jobId: context.indexingJobId,
          jobType: context.jobType,
          status: 'QUEUED',
          repositoryId: context.repositoryId ?? null,
          bugReportId,
          attempts,
          maxAttempts,
          errorCode: classification.code,
          errorMessage: classification.message,
        });

        await bullmqJob.moveToDelayed(retryAt, token);
        throw new DelayedError(classification.message);
      }
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      await this.options.slotLocks
        .releaseSlot(acquiredSlotKey, ownerToken)
        .catch((err: unknown) => {
          this.options.logger.warn(
            { err, indexingJobId: context.indexingJobId },
            'Failed to release Redis slot lock',
          );
        });
    }
  }

  /**
   * Reclaims PROCESSING jobs whose leaseExpiresAt has passed, incrementing dispatchGeneration
   * and re-enqueueing with a generation-scoped bullmqJobId or marking FAILED if exhausted.
   */
  async reclaimExpiredLeases(
    requeuePort: WorkerRequeuePort,
    now: Date = new Date(this.nowFn()),
  ): Promise<ReclaimExpiredLeasesResult> {
    const expiredJobs = await this.options.leaseStore.listExpiredProcessingJobs(now);
    let reclaimed = 0;
    let failedExhausted = 0;

    for (const job of expiredJobs) {
      if (job.attempts >= job.maxAttempts) {
        if (
          job.jobType === 'AI_ANALYSIS' &&
          job.bugReportId &&
          this.options.leaseStore.markAiAnalysisFailed
        ) {
          await this.options.leaseStore.markAiAnalysisFailed({
            indexingJobId: job.id,
            workspaceId: job.workspaceId,
            bugReportId: job.bugReportId,
            errorCode: 'LEASE_EXPIRED',
            errorMessage: 'Worker lease expired after exhausting max attempts',
            isPermanentFailure: false,
          });
        } else {
          await this.options.leaseStore.markJobPermanentFailure({
            indexingJobId: job.id,
            syncRunId: job.syncRunId,
            bugReportId: job.bugReportId,
            workspaceId: job.workspaceId,
            errorCode: 'LEASE_EXPIRED',
            errorMessage: 'Worker lease expired after exhausting max attempts',
            isPermanentFailure: false,
          });
        }
        await this.publishJobStatusBestEffort({
          workspaceId: job.workspaceId,
          jobId: job.id,
          jobType: job.jobType,
          status: 'FAILED',
          repositoryId: job.repositoryId,
          bugReportId: job.bugReportId ?? null,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          errorCode: 'LEASE_EXPIRED',
          errorMessage: 'Worker lease expired after exhausting max attempts',
        });
        failedExhausted += 1;
        continue;
      }

      const nextGeneration = job.dispatchGeneration + 1;
      const nextBullmqJobId = buildBullmqJobId(job.id, nextGeneration);

      let fallbackPayload: Record<string, unknown> | null = null;
      if (job.jobType === 'REPO_SYNC' && job.syncRun && job.repositoryId) {
        fallbackPayload = {
          indexingJobId: job.id,
          syncRunId: job.syncRun.id,
          workspaceId: job.workspaceId,
          repositoryId: job.repositoryId,
          installationId: job.syncRun.installationId,
          trigger: job.syncRun.trigger,
          branch: job.syncRun.targetBranch,
          baseCommitSha: job.syncRun.baseCommitSha,
          targetCommitSha: job.syncRun.targetCommitSha,
        };
      } else if (
        job.jobType === 'AI_ANALYSIS' &&
        job.bugReportId &&
        job.idempotencyKey &&
        job.bugReport?.createdByUserId
      ) {
        const match = /^.+:bug:([^:]+):(analyze|regenerate):([^:]+):AI_ANALYSIS$/.exec(
          job.idempotencyKey,
        );
        if (match && match[1] === job.bugReportId) {
          const mode = match[2] === 'regenerate' ? 'regenerate' : 'analyze';
          const rawTargetPatch = match[3];
          const candidate: Record<string, unknown> = {
            indexingJobId: job.id,
            workspaceId: job.workspaceId,
            bugReportId: job.bugReportId,
            mode,
            actorUserId: job.bugReport.createdByUserId,
            ...(mode === 'regenerate' && rawTargetPatch && rawTargetPatch !== 'latest'
              ? { targetPatchId: rawTargetPatch }
              : {}),
          };
          const validated = aiAnalysisJobPayloadSchema.safeParse(candidate);
          if (validated.success) {
            fallbackPayload = validated.data as Record<string, unknown>;
          }
        }
      } else if (job.jobType === 'DRIVE_SYNC' && job.driveItemId) {
        const actorUserId =
          job.driveItem?.selectedByUserId ??
          job.driveItem?.integration?.connectedByUserId ??
          'system';
        const candidate: Record<string, unknown> = {
          indexingJobId: job.id,
          workspaceId: job.workspaceId,
          driveItemId: job.driveItemId,
          actorUserId,
        };
        const validated = driveSyncJobPayloadSchema.safeParse(candidate);
        if (validated.success) {
          fallbackPayload = validated.data as Record<string, unknown>;
        }
      }

      let resolvedPayload: unknown | null = fallbackPayload;
      if (requeuePort.resolvePayload) {
        resolvedPayload = await requeuePort.resolvePayload({
          jobType: job.jobType,
          previousBullmqJobId: job.bullmqJobId,
          fallbackPayload,
        });
        if (!resolvedPayload) {
          if (
            job.jobType === 'AI_ANALYSIS' &&
            job.bugReportId &&
            this.options.leaseStore.markAiAnalysisFailed
          ) {
            await this.options.leaseStore.markAiAnalysisFailed({
              indexingJobId: job.id,
              workspaceId: job.workspaceId,
              bugReportId: job.bugReportId,
              errorCode: 'RECLAIM_PAYLOAD_UNAVAILABLE',
              errorMessage: 'Unable to reconstruct BullMQ payload for expired job lease',
              isPermanentFailure: true,
            });
          } else {
            await this.options.leaseStore.markJobPermanentFailure({
              indexingJobId: job.id,
              syncRunId: job.syncRunId,
              bugReportId: job.bugReportId,
              workspaceId: job.workspaceId,
              errorCode: 'RECLAIM_PAYLOAD_UNAVAILABLE',
              errorMessage: 'Unable to reconstruct BullMQ payload for expired job lease',
              isPermanentFailure: true,
            });
          }
          await this.publishJobStatusBestEffort({
            workspaceId: job.workspaceId,
            jobId: job.id,
            jobType: job.jobType,
            status: 'FAILED',
            repositoryId: job.repositoryId,
            bugReportId: job.bugReportId ?? null,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            errorCode: 'RECLAIM_PAYLOAD_UNAVAILABLE',
            errorMessage: 'Unable to reconstruct BullMQ payload for expired job lease',
          });
          failedExhausted += 1;
          continue;
        }
      }

      const updated = await this.options.leaseStore.reclaimJobForRetry({
        indexingJobId: job.id,
        nextGeneration,
        nextBullmqJobId,
        expectedGeneration: job.dispatchGeneration,
        now,
      });

      if (!updated) {
        continue;
      }

      await requeuePort.requeueJob({
        jobType: job.jobType,
        previousBullmqJobId: job.bullmqJobId,
        nextBullmqJobId,
        attempts: job.maxAttempts,
        fallbackPayload,
        resolvedPayload,
      });
      await this.publishJobStatusBestEffort({
        workspaceId: job.workspaceId,
        jobId: job.id,
        jobType: job.jobType,
        status: 'QUEUED',
        repositoryId: job.repositoryId,
        bugReportId: job.bugReportId ?? null,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        errorCode: null,
        errorMessage: null,
      });
      reclaimed += 1;
    }

    return { reclaimed, failedExhausted };
  }
}

export type AiAnalysisJobHandler = (
  payload: AiAnalysisJobPayload,
  abortSignal: AbortSignal,
  context?: { leaseOwner?: string },
) => Promise<unknown>;

export interface BullMqWorkerRunnerOptions {
  env: WorkerEnvConfig;
  prisma: PrismaClient;
  logger: AtlasLogger;
  aiAnalysisHandler?: AiAnalysisJobHandler;
  bugAnalysisRunner?: BugAnalysisRunner;
  driveSyncRunner?: DriveSyncRunner;
  aiChatProvider?: AiChatProvider;
  embeddingProvider?: EmbeddingProvider;
  realtimePublisher?: WorkerRealtimePublisherPort;
}

/**
 * Instantiates an AiChatProvider when chat configuration is complete; returns undefined when unconfigured.
 */
export function createOptionalAiChatProvider(
  aiSdk: AiSdkConfig,
  logger?: AtlasLogger,
): AiChatProvider | undefined {
  if (!aiSdk.chat.provider && !aiSdk.chat.apiKey && !aiSdk.chat.model) {
    return undefined;
  }

  try {
    return createAiChatProvider(aiSdk);
  } catch (error) {
    if (error instanceof AiConfigurationError) {
      logger?.warn(
        { provider: aiSdk.chat.provider ?? null, reason: error.message },
        'AI chat provider is partially configured; worker will start without chat LLM credentials',
      );
      return undefined;
    }
    throw error;
  }
}

/**
 * Instantiates an EmbeddingProvider when embedding configuration is complete; returns undefined when unconfigured.
 */
export function createOptionalEmbeddingProvider(
  aiSdk: AiSdkConfig,
  logger?: AtlasLogger,
): EmbeddingProvider | undefined {
  if (!aiSdk.embedding.provider) {
    return undefined;
  }

  try {
    return createEmbeddingProvider(aiSdk);
  } catch (error) {
    if (error instanceof AiConfigurationError) {
      logger?.warn(
        { provider: aiSdk.embedding.provider, reason: error.message },
        'Embedding provider is partially configured; indexing will proceed without vector embeddings',
      );
      return undefined;
    }
    throw error;
  }
}

/**
 * BullMQ worker lifecycle manager registering REPO_SYNC, CODE_INDEX, DRIVE_SYNC, and extensible AI_ANALYSIS workers.
 */
export class BullMqWorkerRunner {
  private readonly redisConnection: Redis;
  private readonly duplicatedConnections: Redis[] = [];
  private readonly repoSyncQueue: Queue<RepoSyncJobPayload>;
  private readonly codeIndexQueue: Queue<CodeIndexJobPayload>;
  private readonly aiAnalysisQueue: Queue<AiAnalysisJobPayload>;
  private readonly driveSyncQueue: Queue<DriveSyncJobPayload>;
  private readonly workers: Worker[] = [];
  private readonly coordinator: WorkerJobCoordinator;
  private readonly indexer: IncrementalIndexer;
  private readonly bugAnalysisRunner: BugAnalysisRunner;
  private readonly driveSyncRunner: DriveSyncRunner;
  private reaperInterval?: ReturnType<typeof setInterval>;

  constructor(private readonly options: BullMqWorkerRunnerOptions) {
    if (!options.env.redisUrl) {
      throw new Error('REDIS_URL is required to start BullMqWorkerRunner');
    }

    this.redisConnection = new Redis(options.env.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });

    const queueConnection = this.createBullMqConnection();
    const defaultJobOpts = {
      removeOnComplete: 500,
      removeOnFail: 500,
    };

    this.repoSyncQueue = new Queue<RepoSyncJobPayload>(ATLAS_QUEUE_NAMES.REPO_SYNC, {
      connection: queueConnection,
      defaultJobOptions: defaultJobOpts,
    });
    this.codeIndexQueue = new Queue<CodeIndexJobPayload>(ATLAS_QUEUE_NAMES.CODE_INDEX, {
      connection: queueConnection,
      defaultJobOptions: defaultJobOpts,
    });
    this.aiAnalysisQueue = new Queue<AiAnalysisJobPayload>(ATLAS_QUEUE_NAMES.AI_ANALYSIS, {
      connection: queueConnection,
      defaultJobOptions: defaultJobOpts,
    });
    this.driveSyncQueue = new Queue<DriveSyncJobPayload>(ATLAS_QUEUE_NAMES.DRIVE_SYNC, {
      connection: queueConnection,
      defaultJobOptions: defaultJobOpts,
    });

    const slotLocks = new RedisSlotLockManager(this.redisConnection);
    const leaseStore = new PrismaWorkerLeaseStore(options.prisma);

    this.coordinator = new WorkerJobCoordinator({
      leaseStore,
      slotLocks,
      limits: options.env.queueLimits,
      leaseDurationMs: options.env.jobLeaseDurationMs,
      heartbeatIntervalMs: options.env.jobHeartbeatIntervalMs,
      logger: options.logger,
      realtimePublisher: options.realtimePublisher,
    });

    const githubClient = new WorkerGithubAppClient({
      githubAppId: options.env.githubAppId,
      githubAppPrivateKey: options.env.githubAppPrivateKey,
      githubApiBaseUrl: options.env.githubApiBaseUrl,
    });

    const indexingStore = new PrismaWorkerIndexingStore(options.prisma);
    const queueBridge: WorkerQueueBridge = {
      dispatchCodeIndex: async (payload, jobOpts) => {
        await this.codeIndexQueue.add('code-index', payload, {
          jobId: jobOpts.jobId,
          attempts: jobOpts.attempts,
          removeOnComplete: 500,
          removeOnFail: 500,
        });
      },
    };

    const embeddingProvider =
      options.embeddingProvider ??
      createOptionalEmbeddingProvider(options.env.aiSdk, options.logger);

    const aiChatProvider =
      options.aiChatProvider ?? createOptionalAiChatProvider(options.env.aiSdk, options.logger);

    this.indexer = new IncrementalIndexer({
      store: indexingStore,
      github: githubClient,
      queueBridge,
      limits: options.env.queueLimits,
      indexVersion: options.env.indexVersion,
      embeddingProvider,
    });

    this.bugAnalysisRunner =
      options.bugAnalysisRunner ??
      new BugAnalysisRunner({
        store: new PrismaWorkerBugAnalysisStore(
          options.prisma,
          options.env.semanticSearchMaxCandidates,
        ),
        chatProvider: aiChatProvider,
        embeddingProvider,
        limits: options.env.queueLimits,
        multiAgent: options.env.multiAgent,
        logger: options.logger,
        realtimePublisher: options.realtimePublisher,
      });

    this.driveSyncRunner =
      options.driveSyncRunner ??
      new DriveSyncRunner({
        store: new PrismaWorkerDriveSyncStore(options.prisma),
        driveClient: new WorkerDriveHttpClient({
          clientId: options.env.googleDriveClientId,
          clientSecret: options.env.googleDriveClientSecret,
          tokenUrl: options.env.googleDriveTokenUrl,
          apiBaseUrl: options.env.googleDriveApiBaseUrl,
        }),
        tokenEncryption: new WorkerTokenEncryption({
          tokenEncryptionKey: options.env.tokenEncryptionKey,
          tokenEncryptionKeyVersion: options.env.tokenEncryptionKeyVersion,
          tokenEncryptionKeys: options.env.tokenEncryptionKeys,
        }),
        maxFileSizeBytes: options.env.driveMaxFileSizeBytes,
        maxExtractedChars: options.env.driveMaxExtractedChars,
        chunkMaxChars: options.env.driveChunkMaxChars,
        logger: options.logger,
      });

    const resolvedAiHandler: AiAnalysisJobHandler =
      options.aiAnalysisHandler ??
      ((payload, abortSignal, context) =>
        this.bugAnalysisRunner.processAiAnalysis(payload, {
          abortSignal,
          leaseOwner: context?.leaseOwner,
        }));

    this.registerWorkers(resolvedAiHandler);
  }

  private createBullMqConnection(): Redis {
    const conn = this.redisConnection.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    this.duplicatedConnections.push(conn);
    return conn;
  }

  private registerWorkers(aiAnalysisHandler?: AiAnalysisJobHandler): void {
    const limits = this.options.env.queueLimits;

    const repoSyncWorker = new Worker<RepoSyncJobPayload>(
      ATLAS_QUEUE_NAMES.REPO_SYNC,
      async (job: Job<RepoSyncJobPayload>, token?: string) =>
        this.coordinator.executeWithLeaseAndSlot(
          job,
          token,
          {
            indexingJobId: job.data.indexingJobId,
            workspaceId: job.data.workspaceId,
            jobType: 'REPO_SYNC',
            repositoryId: job.data.repositoryId,
            syncRunId: job.data.syncRunId,
            slotPrefix: `atlas:slot:sync:workspace:${job.data.workspaceId}`,
            maxSlots: limits.maxConcurrentSyncPerWorkspace,
          },
          ({ abortSignal, leaseOwner }) =>
            this.indexer.processRepoSync(job.data, { abortSignal, leaseOwner }),
        ),
      {
        connection: this.createBullMqConnection(),
        concurrency: limits.maxConcurrentRepoSyncs,
      },
    );

    const codeIndexWorker = new Worker<CodeIndexJobPayload>(
      ATLAS_QUEUE_NAMES.CODE_INDEX,
      async (job: Job<CodeIndexJobPayload>, token?: string) =>
        this.coordinator.executeWithLeaseAndSlot(
          job,
          token,
          {
            indexingJobId: job.data.indexingJobId,
            workspaceId: job.data.workspaceId,
            jobType: 'CODE_INDEX',
            repositoryId: job.data.repositoryId,
            syncRunId: job.data.syncRunId,
            slotPrefix: `atlas:slot:index:repo:${job.data.repositoryId}`,
            maxSlots: limits.maxConcurrentIndexPerRepo,
          },
          ({ abortSignal, leaseOwner }) =>
            this.indexer.processCodeIndex(job.data, { abortSignal, leaseOwner }),
        ),
      {
        connection: this.createBullMqConnection(),
        concurrency: limits.maxIndexingWorkers,
      },
    );

    const driveSyncWorker = new Worker<DriveSyncJobPayload>(
      ATLAS_QUEUE_NAMES.DRIVE_SYNC,
      async (job: Job<DriveSyncJobPayload>, token?: string) =>
        this.coordinator.executeWithLeaseAndSlot(
          job,
          token,
          {
            indexingJobId: job.data.indexingJobId,
            workspaceId: job.data.workspaceId,
            jobType: 'DRIVE_SYNC',
            repositoryId: null,
            slotPrefix: `atlas:slot:drive:workspace:${job.data.workspaceId}`,
            maxSlots: limits.maxConcurrentSyncPerWorkspace,
          },
          ({ abortSignal, leaseOwner }) =>
            this.driveSyncRunner.processDriveSync(job.data, { abortSignal, leaseOwner }),
        ),
      {
        connection: this.createBullMqConnection(),
        concurrency: limits.maxIndexingWorkers,
      },
    );

    this.attachWorkerLogging(repoSyncWorker, ATLAS_QUEUE_NAMES.REPO_SYNC);
    this.attachWorkerLogging(codeIndexWorker, ATLAS_QUEUE_NAMES.CODE_INDEX);
    this.attachWorkerLogging(driveSyncWorker, ATLAS_QUEUE_NAMES.DRIVE_SYNC);
    this.workers.push(repoSyncWorker, codeIndexWorker, driveSyncWorker);

    if (aiAnalysisHandler) {
      const aiWorker = new Worker<AiAnalysisJobPayload>(
        ATLAS_QUEUE_NAMES.AI_ANALYSIS,
        async (job: Job<AiAnalysisJobPayload>, token?: string) =>
          this.coordinator.executeWithLeaseAndSlot(
            job,
            token,
            {
              indexingJobId: job.data.indexingJobId,
              workspaceId: job.data.workspaceId,
              jobType: 'AI_ANALYSIS',
              repositoryId: null,
              bugReportId: job.data.bugReportId,
              slotPrefix: `atlas:slot:ai:workspace:${job.data.workspaceId}`,
              maxSlots: limits.maxConcurrentAiJobs,
            },
            ({ abortSignal, leaseOwner }) =>
              aiAnalysisHandler(job.data, abortSignal, { leaseOwner }),
          ),
        {
          connection: this.createBullMqConnection(),
          concurrency: limits.maxConcurrentAiJobs,
        },
      );
      this.attachWorkerLogging(aiWorker, ATLAS_QUEUE_NAMES.AI_ANALYSIS);
      this.workers.push(aiWorker);
    }
  }

  private attachWorkerLogging(worker: Worker, queueName: string): void {
    worker.on('error', (error) => {
      this.options.logger.error({ err: error, queueName }, 'BullMQ worker error');
    });
    worker.on('failed', (job, error) => {
      this.options.logger.warn(
        {
          queueName,
          bullmqJobId: job?.id,
          err: error,
        },
        'BullMQ job failed',
      );
    });
  }

  startLeaseReaper(): void {
    if (this.reaperInterval) {
      return;
    }
    const intervalMs = Math.max(5_000, Math.floor(this.options.env.jobLeaseDurationMs / 2));
    this.reaperInterval = setInterval(() => {
      void this.reclaimExpiredLeases().catch((err: unknown) => {
        this.options.logger.error({ err }, 'Failed to reclaim expired job leases');
      });
    }, intervalMs);
    this.reaperInterval.unref();
  }

  async reclaimExpiredLeases(): Promise<ReclaimExpiredLeasesResult> {
    const getQueueForType = (jobType: JobType) => {
      if (jobType === 'REPO_SYNC') {
        return this.repoSyncQueue;
      }
      if (jobType === 'CODE_INDEX') {
        return this.codeIndexQueue;
      }
      if (jobType === 'DRIVE_SYNC') {
        return this.driveSyncQueue;
      }
      return this.aiAnalysisQueue;
    };

    return this.coordinator.reclaimExpiredLeases({
      resolvePayload: async (params) => {
        const queue = getQueueForType(params.jobType);
        if (params.previousBullmqJobId) {
          const previousJob = await queue.getJob(params.previousBullmqJobId);
          if (previousJob?.data) {
            if (params.jobType === 'AI_ANALYSIS') {
              const parsed = aiAnalysisJobPayloadSchema.safeParse(previousJob.data);
              return parsed.success ? parsed.data : null;
            }
            if (params.jobType === 'DRIVE_SYNC') {
              const parsed = driveSyncJobPayloadSchema.safeParse(previousJob.data);
              return parsed.success ? parsed.data : null;
            }
            return previousJob.data;
          }
        }
        if (params.jobType === 'AI_ANALYSIS' && params.fallbackPayload) {
          const parsed = aiAnalysisJobPayloadSchema.safeParse(params.fallbackPayload);
          return parsed.success ? parsed.data : null;
        }
        if (params.jobType === 'DRIVE_SYNC' && params.fallbackPayload) {
          const parsed = driveSyncJobPayloadSchema.safeParse(params.fallbackPayload);
          return parsed.success ? parsed.data : null;
        }
        return params.fallbackPayload ?? null;
      },
      requeueJob: async (params) => {
        const payload = params.resolvedPayload ?? params.fallbackPayload;

        if (!payload) {
          this.options.logger.warn(
            { bullmqJobId: params.nextBullmqJobId, jobType: params.jobType },
            'Unable to reconstruct payload for reclaimed job',
          );
          return;
        }

        if (params.jobType === 'REPO_SYNC') {
          await this.repoSyncQueue.add('repo-sync', payload as RepoSyncJobPayload, {
            jobId: params.nextBullmqJobId,
            attempts: params.attempts,
            removeOnComplete: 500,
            removeOnFail: 500,
          });
        } else if (params.jobType === 'CODE_INDEX') {
          await this.codeIndexQueue.add('code-index', payload as CodeIndexJobPayload, {
            jobId: params.nextBullmqJobId,
            attempts: params.attempts,
            removeOnComplete: 500,
            removeOnFail: 500,
          });
        } else if (params.jobType === 'DRIVE_SYNC') {
          await this.driveSyncQueue.add('drive-sync', payload as DriveSyncJobPayload, {
            jobId: params.nextBullmqJobId,
            attempts: params.attempts,
            removeOnComplete: 500,
            removeOnFail: 500,
          });
        } else if (params.jobType === 'AI_ANALYSIS') {
          await this.aiAnalysisQueue.add('ai-analysis', payload as AiAnalysisJobPayload, {
            jobId: params.nextBullmqJobId,
            attempts: params.attempts,
            removeOnComplete: 500,
            removeOnFail: 500,
          });
        }
      },
    });
  }

  async close(): Promise<void> {
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = undefined;
    }

    await Promise.all(this.workers.map((worker) => worker.close()));
    await Promise.all([
      this.repoSyncQueue.close(),
      this.codeIndexQueue.close(),
      this.driveSyncQueue.close(),
      this.aiAnalysisQueue.close(),
    ]);

    for (const conn of [...this.duplicatedConnections, this.redisConnection]) {
      try {
        await conn.quit();
      } catch {
        conn.disconnect();
      }
    }
  }
}
