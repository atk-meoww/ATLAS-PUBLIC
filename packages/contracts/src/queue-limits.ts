import { z } from 'zod';
import type { QueueLimitsConfig } from '@atlas/shared-types';

/**
 * Baseline defaults aligned with PROCESS.md Section 4 (Phase 4) and approved Phase 0 limits.
 */
export const DEFAULT_QUEUE_LIMITS: QueueLimitsConfig = {
  maxConcurrentRepoSyncs: 2,
  maxIndexingWorkers: 2,
  maxConcurrentAiJobs: 2,
  maxJobRetries: 3,
  jobTimeoutMs: 900_000,
  maxConcurrentSyncPerWorkspace: 1,
  maxConcurrentIndexPerRepo: 1,
  maxQueueDepthGlobal: 100,
  maxQueueDepthPerWorkspace: 20,
  jobBackoffBaseMs: 5_000,
  jobBackoffMaxMs: 300_000,
  maxFileSizeBytes: 524_288,
  maxFilesPerJob: 2_000,
  maxTotalBytesPerJob: 52_428_800,
  retentionDaysAfterDeselect: 7,
};

const positiveIntFromEnv = (defaultValue: number) =>
  z.coerce.number().int().positive().default(defaultValue);

export const queueLimitsSchema = z
  .object({
    maxConcurrentRepoSyncs: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxConcurrentRepoSyncs),
    maxIndexingWorkers: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxIndexingWorkers),
    maxConcurrentAiJobs: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxConcurrentAiJobs),
    maxJobRetries: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxJobRetries),
    jobTimeoutMs: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.jobTimeoutMs),
    maxConcurrentSyncPerWorkspace: positiveIntFromEnv(
      DEFAULT_QUEUE_LIMITS.maxConcurrentSyncPerWorkspace,
    ),
    maxConcurrentIndexPerRepo: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxConcurrentIndexPerRepo),
    maxQueueDepthGlobal: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxQueueDepthGlobal),
    maxQueueDepthPerWorkspace: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxQueueDepthPerWorkspace),
    jobBackoffBaseMs: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.jobBackoffBaseMs),
    jobBackoffMaxMs: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.jobBackoffMaxMs),
    maxFileSizeBytes: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxFileSizeBytes),
    maxFilesPerJob: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxFilesPerJob),
    maxTotalBytesPerJob: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.maxTotalBytesPerJob),
    retentionDaysAfterDeselect: positiveIntFromEnv(DEFAULT_QUEUE_LIMITS.retentionDaysAfterDeselect),
  })
  .refine((cfg) => cfg.jobBackoffMaxMs >= cfg.jobBackoffBaseMs, {
    message: 'JOB_BACKOFF_MAX_MS must be greater than or equal to JOB_BACKOFF_BASE_MS',
    path: ['jobBackoffMaxMs'],
  });

/**
 * Parses and validates queue and indexing limits from an environment map.
 */
export function parseQueueLimitsFromEnv(
  env: Record<string, string | undefined>,
): QueueLimitsConfig {
  return queueLimitsSchema.parse({
    maxConcurrentRepoSyncs: env.MAX_CONCURRENT_REPO_SYNCS,
    maxIndexingWorkers: env.MAX_INDEXING_WORKERS,
    maxConcurrentAiJobs: env.MAX_CONCURRENT_AI_JOBS,
    maxJobRetries: env.MAX_JOB_RETRIES,
    jobTimeoutMs: env.JOB_TIMEOUT_MS,
    maxConcurrentSyncPerWorkspace: env.MAX_CONCURRENT_SYNC_PER_WORKSPACE,
    maxConcurrentIndexPerRepo: env.MAX_CONCURRENT_INDEX_PER_REPO,
    maxQueueDepthGlobal: env.MAX_QUEUE_DEPTH_GLOBAL,
    maxQueueDepthPerWorkspace: env.MAX_QUEUE_DEPTH_PER_WORKSPACE,
    jobBackoffBaseMs: env.JOB_BACKOFF_BASE_MS,
    jobBackoffMaxMs: env.JOB_BACKOFF_MAX_MS,
    maxFileSizeBytes: env.MAX_FILE_SIZE_BYTES,
    maxFilesPerJob: env.MAX_FILES_PER_JOB,
    maxTotalBytesPerJob: env.MAX_TOTAL_BYTES_PER_JOB,
    retentionDaysAfterDeselect: env.RETENTION_DAYS_AFTER_DESELECT,
  });
}
