import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  ATLAS_QUEUE_NAMES,
  aiAnalysisJobPayloadSchema,
  codeIndexJobPayloadSchema,
  driveSyncJobPayloadSchema,
  repoSyncJobPayloadSchema,
  type AiAnalysisJobPayload,
  type CodeIndexJobPayload,
  type DriveSyncJobPayload,
  type RepoSyncJobPayload,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type { IndexingJobSummary } from '@atlas/shared-types';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';

export const QUEUE_DISPATCHER_PORT = Symbol('QUEUE_DISPATCHER_PORT');

export interface QueueDispatchResult {
  bullmqJobId: string;
}

export interface QueueDispatcherPort {
  dispatchRepoSync(
    job: IndexingJobSummary,
    payload: RepoSyncJobPayload,
  ): Promise<QueueDispatchResult>;
  resumeCodeIndexJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult>;
  dispatchAiAnalysis(
    job: IndexingJobSummary,
    payload: AiAnalysisJobPayload,
  ): Promise<QueueDispatchResult>;
  resumeAiAnalysisJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult>;
  dispatchDriveSync?(
    job: IndexingJobSummary,
    payload: DriveSyncJobPayload,
  ): Promise<QueueDispatchResult>;
  resumeDriveSyncJob?(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult>;
}

/**
 * Computes the generation-scoped BullMQ job identifier so resumed/reclaimed jobs
 * never collide with retained completed/failed BullMQ records.
 * BullMQ 5 rejects custom jobIds containing `:`, so `__g` is used as separator.
 */
export function buildBullmqJobId(jobId: string, dispatchGeneration: number): string {
  return `${jobId}__g${dispatchGeneration}`;
}

/**
 * Production BullMQ dispatcher backed by Redis. Fails closed with HTTP 503
 * whenever REDIS_URL is unconfigured or Redis cannot accept the job.
 */
@Injectable()
export class BullMqQueueDispatcher implements QueueDispatcherPort, OnModuleDestroy {
  private readonly queues = new Map<string, Queue>();

  constructor(
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  private requireRedisUrl(): string {
    const redisUrl = this.env.redisUrl?.trim();
    if (!redisUrl) {
      throw new ServiceUnavailableException(
        'REDIS_URL is not configured; background job queue is unavailable',
      );
    }
    return redisUrl;
  }

  private getOrCreateQueue(queueName: string): Queue {
    const redisUrl = this.requireRedisUrl();
    const existing = this.queues.get(queueName);
    if (existing) {
      return existing;
    }

    const queue = new Queue(queueName, {
      connection: {
        url: redisUrl,
        maxRetriesPerRequest: null,
        connectTimeout: 5000,
      },
    });
    queue.on('error', (error: Error) => {
      this.logger?.warn(
        { queueName, errorMessage: error.message },
        'BullMQ queue client encountered a Redis error',
      );
    });

    this.queues.set(queueName, queue);
    return queue;
  }

  async dispatchRepoSync(
    job: IndexingJobSummary,
    payload: RepoSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    const validatedPayload = repoSyncJobPayloadSchema.parse(payload);
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.REPO_SYNC);

    try {
      await queue.add('REPO_SYNC', validatedPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.REPO_SYNC,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to dispatch REPO_SYNC job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async resumeCodeIndexJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.CODE_INDEX);
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume CODE_INDEX job because previous queue payload reference is missing',
      );
    }

    let previousPayload: CodeIndexJobPayload;
    try {
      const previousJob = await queue.getJob(previousBullmqJobId);
      if (!previousJob?.data) {
        throw new ConflictException(
          'Cannot resume CODE_INDEX job because its queued payload is no longer available in BullMQ',
        );
      }
      const parsed = codeIndexJobPayloadSchema.safeParse(previousJob.data);
      if (!parsed.success) {
        throw new ConflictException(
          'Cannot resume CODE_INDEX job because its queued payload is invalid',
        );
      }
      if (parsed.data.indexingJobId !== job.id || parsed.data.workspaceId !== job.workspaceId) {
        throw new ConflictException(
          'Cannot resume CODE_INDEX job because the queued payload does not match the job scope',
        );
      }
      previousPayload = parsed.data;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.CODE_INDEX,
          jobId: job.id,
          workspaceId: job.workspaceId,
          previousBullmqJobId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue lookup error',
        },
        'Failed to read previous CODE_INDEX job payload from BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }

    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    try {
      await queue.add('CODE_INDEX', previousPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.CODE_INDEX,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to re-dispatch CODE_INDEX job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async dispatchAiAnalysis(
    job: IndexingJobSummary,
    payload: AiAnalysisJobPayload,
  ): Promise<QueueDispatchResult> {
    const validatedPayload = aiAnalysisJobPayloadSchema.parse(payload);
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.AI_ANALYSIS);

    try {
      await queue.add('AI_ANALYSIS', validatedPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.AI_ANALYSIS,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to dispatch AI_ANALYSIS job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async resumeAiAnalysisJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.AI_ANALYSIS);
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume AI_ANALYSIS job because previous queue payload reference is missing',
      );
    }

    let previousPayload: AiAnalysisJobPayload;
    try {
      const previousJob = await queue.getJob(previousBullmqJobId);
      if (!previousJob?.data) {
        throw new ConflictException(
          'Cannot resume AI_ANALYSIS job because its queued payload is no longer available in BullMQ',
        );
      }
      const parsed = aiAnalysisJobPayloadSchema.safeParse(previousJob.data);
      if (!parsed.success) {
        throw new ConflictException(
          'Cannot resume AI_ANALYSIS job because its queued payload is invalid',
        );
      }
      if (parsed.data.indexingJobId !== job.id || parsed.data.workspaceId !== job.workspaceId) {
        throw new ConflictException(
          'Cannot resume AI_ANALYSIS job because the queued payload does not match the job scope',
        );
      }
      previousPayload = parsed.data;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.AI_ANALYSIS,
          jobId: job.id,
          workspaceId: job.workspaceId,
          previousBullmqJobId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue lookup error',
        },
        'Failed to read previous AI_ANALYSIS job payload from BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }

    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    try {
      await queue.add('AI_ANALYSIS', previousPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.AI_ANALYSIS,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to re-dispatch AI_ANALYSIS job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async dispatchDriveSync(
    job: IndexingJobSummary,
    payload: DriveSyncJobPayload,
  ): Promise<QueueDispatchResult> {
    const validatedPayload = driveSyncJobPayloadSchema.parse(payload);
    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.DRIVE_SYNC);

    try {
      await queue.add('DRIVE_SYNC', validatedPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.DRIVE_SYNC,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to dispatch DRIVE_SYNC job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async resumeDriveSyncJob(
    job: IndexingJobSummary,
    previousBullmqJobId: string | null,
  ): Promise<QueueDispatchResult> {
    const queue = this.getOrCreateQueue(ATLAS_QUEUE_NAMES.DRIVE_SYNC);
    if (!previousBullmqJobId) {
      throw new ConflictException(
        'Cannot resume DRIVE_SYNC job because previous queue payload reference is missing',
      );
    }

    let previousPayload: DriveSyncJobPayload;
    try {
      const previousJob = await queue.getJob(previousBullmqJobId);
      if (!previousJob?.data) {
        throw new ConflictException(
          'Cannot resume DRIVE_SYNC job because its queued payload is no longer available in BullMQ',
        );
      }
      const parsed = driveSyncJobPayloadSchema.safeParse(previousJob.data);
      if (!parsed.success) {
        throw new ConflictException(
          'Cannot resume DRIVE_SYNC job because its queued payload is invalid',
        );
      }
      if (parsed.data.indexingJobId !== job.id || parsed.data.workspaceId !== job.workspaceId) {
        throw new ConflictException(
          'Cannot resume DRIVE_SYNC job because the queued payload does not match the job scope',
        );
      }
      previousPayload = parsed.data;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.DRIVE_SYNC,
          jobId: job.id,
          workspaceId: job.workspaceId,
          previousBullmqJobId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue lookup error',
        },
        'Failed to read previous DRIVE_SYNC job payload from BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }

    const bullmqJobId = buildBullmqJobId(job.id, job.dispatchGeneration);
    try {
      await queue.add('DRIVE_SYNC', previousPayload, {
        jobId: bullmqJobId,
        attempts: job.maxAttempts,
        backoff: {
          type: 'exponential',
          delay: this.env.queueLimits.jobBackoffBaseMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return { bullmqJobId };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      this.logger?.error(
        {
          queueName: ATLAS_QUEUE_NAMES.DRIVE_SYNC,
          jobId: job.id,
          workspaceId: job.workspaceId,
          errorMessage: error instanceof Error ? error.message : 'Unknown queue dispatch error',
        },
        'Failed to re-dispatch DRIVE_SYNC job to BullMQ',
      );
      throw new ServiceUnavailableException('Background job queue is unavailable');
    }
  }

  async onModuleDestroy(): Promise<void> {
    const queues = Array.from(this.queues.values());
    this.queues.clear();
    await Promise.allSettled(queues.map((queue) => queue.close()));
  }
}
