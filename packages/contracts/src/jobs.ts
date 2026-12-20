import { z } from 'zod';
import type {
  IndexingJobLogEntry,
  IndexingJobSummary,
  JobStatus,
  JobType,
  QueueLimitsConfig,
  QueueMetricsSummary,
  SourceType,
  SyncRunSummary,
  SyncTrigger,
  TriggerRepoSyncResponse,
} from '@atlas/shared-types';

/**
 * Canonical BullMQ queue names for ATLAS asynchronous pipelines.
 */
export const ATLAS_QUEUE_NAMES = {
  REPO_SYNC: 'atlas-repo-sync',
  CODE_INDEX: 'atlas-code-index',
  AI_ANALYSIS: 'atlas-ai-analysis',
  DRIVE_SYNC: 'atlas-drive-sync',
} as const;

export type AtlasQueueName = (typeof ATLAS_QUEUE_NAMES)[keyof typeof ATLAS_QUEUE_NAMES];

const optionalQueryString = (max: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(max).optional(),
  );

const queryIntWithDefault = (min: number, max: number | undefined, defaultValue: number) => {
  const base =
    max !== undefined
      ? z.coerce.number().int().min(min).max(max)
      : z.coerce.number().int().min(min);
  return z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    base.default(defaultValue),
  );
};

export const jobStatusSchema: z.ZodType<JobStatus> = z.enum([
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'PAUSED',
]);

export const jobTypeSchema: z.ZodType<JobType> = z.enum([
  'REPO_SYNC',
  'CODE_INDEX',
  'AI_ANALYSIS',
  'DRIVE_SYNC',
]);

export const syncTriggerSchema: z.ZodType<SyncTrigger> = z.enum(['MANUAL', 'WEBHOOK', 'SCHEDULED']);

export const sourceTypeSchema: z.ZodType<SourceType> = z.enum(['GITHUB_CODE']);

/**
 * BullMQ payload for REPO_SYNC jobs. Carries identifiers and commit targets only.
 */
export const repoSyncJobPayloadSchema = z
  .object({
    indexingJobId: z.string().min(1),
    syncRunId: z.string().min(1),
    workspaceId: z.string().min(1),
    repositoryId: z.string().min(1),
    installationId: z.string().min(1),
    trigger: syncTriggerSchema,
    branch: z.string().min(1),
    baseCommitSha: z.string().min(1).nullable(),
    targetCommitSha: z.string().min(1),
  })
  .strict();

/**
 * Metadata-only changed-file manifest entry for CODE_INDEX BullMQ payloads.
 * Strictly forbids embedding raw source code in Redis/BullMQ.
 */
export const changedFileManifestEntrySchema = z
  .object({
    action: z.enum(['upsert', 'rename', 'delete']),
    filePath: z.string().min(1),
    previousPath: z.string().min(1).optional(),
    blobSha: z.string().min(1).optional(),
    contentHash: z.string().min(1).optional(),
    byteSize: z.number().int().nonnegative().optional(),
    lineCount: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * BullMQ payload for CODE_INDEX jobs. Carries metadata-only changedFiles manifest (never raw source code).
 */
export const codeIndexJobPayloadSchema = z
  .object({
    indexingJobId: z.string().min(1),
    syncRunId: z.string().min(1),
    workspaceId: z.string().min(1),
    repositoryId: z.string().min(1),
    installationId: z.string().min(1),
    branch: z.string().min(1),
    baseCommitSha: z.string().min(1).nullable(),
    targetCommitSha: z.string().min(1),
    isFullFallback: z.boolean(),
    changedFiles: z.array(changedFileManifestEntrySchema),
  })
  .strict();

/**
 * BullMQ payload for AI_ANALYSIS jobs consumed by the Phase 6 worker.
 */
export const aiAnalysisJobPayloadSchema = z
  .object({
    indexingJobId: z.string().min(1),
    workspaceId: z.string().min(1),
    bugReportId: z.string().min(1),
    mode: z.enum(['analyze', 'regenerate']),
    targetPatchId: z.string().min(1).optional(),
    actorUserId: z.string().min(1),
  })
  .strict();

/**
 * BullMQ payload for DRIVE_SYNC jobs. Carries identifiers only (never OAuth tokens or document text).
 */
export const driveSyncJobPayloadSchema = z
  .object({
    indexingJobId: z.string().min(1),
    workspaceId: z.string().min(1),
    driveItemId: z.string().min(1),
    actorUserId: z.string().min(1),
  })
  .strict();

/**
 * API request body schema for triggering a manual repository sync.
 */
export const triggerRepoSyncSchema = z.object({
  branch: z.string().trim().min(1).max(255).optional(),
  commitSha: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{7,64}$/, { message: 'commitSha must be a valid git commit SHA' })
    .optional(),
});

/**
 * API query schema for listing workspace indexing jobs.
 */
export const listJobsQuerySchema = z.object({
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    jobStatusSchema.optional(),
  ),
  repositoryId: optionalQueryString(128),
  limit: queryIntWithDefault(1, 100, 50),
});

export const jobLogEntrySchema: z.ZodType<IndexingJobLogEntry> = z.object({
  timestamp: z.string().min(1),
  level: z.enum(['info', 'warn', 'error']),
  event: z.string().min(1),
  message: z.string(),
});

export const indexingJobSummarySchema: z.ZodType<IndexingJobSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().nullable(),
  syncRunId: z.string().nullable(),
  driveItemId: z.string().nullable().optional(),
  jobType: jobTypeSchema,
  status: jobStatusSchema,
  commitSha: z.string().nullable(),
  branch: z.string().nullable(),
  idempotencyKey: z.string().min(1),
  dispatchGeneration: z.number().int().min(0),
  bullmqJobId: z.string().nullable(),
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  pauseRequested: z.boolean(),
  cancelRequested: z.boolean(),
  leaseOwner: z.string().nullable(),
  leaseExpiresAt: z.string().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  isPermanentFailure: z.boolean(),
  logs: z.array(jobLogEntrySchema),
  queuedAt: z.string().min(1),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string().min(1),
});

export const syncRunSummarySchema: z.ZodType<SyncRunSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().min(1),
  installationId: z.string().min(1),
  trigger: syncTriggerSchema,
  targetBranch: z.string().min(1),
  baseCommitSha: z.string().nullable(),
  targetCommitSha: z.string().min(1),
  status: jobStatusSchema,
  isFullFallback: z.boolean(),
  filesProcessed: z.number().int().min(0),
  filesSkipped: z.number().int().min(0),
  bytesProcessed: z.number().int().min(0),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const triggerRepoSyncResponseSchema: z.ZodType<TriggerRepoSyncResponse> = z.object({
  job: indexingJobSummarySchema,
  syncRun: syncRunSummarySchema,
  deduplicated: z.boolean(),
});

export const queueLimitsResponseSchema: z.ZodType<QueueLimitsConfig> = z.object({
  maxConcurrentRepoSyncs: z.number().int().positive(),
  maxIndexingWorkers: z.number().int().positive(),
  maxConcurrentAiJobs: z.number().int().positive(),
  maxJobRetries: z.number().int().positive(),
  jobTimeoutMs: z.number().int().positive(),
  maxConcurrentSyncPerWorkspace: z.number().int().positive(),
  maxConcurrentIndexPerRepo: z.number().int().positive(),
  maxQueueDepthGlobal: z.number().int().positive(),
  maxQueueDepthPerWorkspace: z.number().int().positive(),
  jobBackoffBaseMs: z.number().int().positive(),
  jobBackoffMaxMs: z.number().int().positive(),
  maxFileSizeBytes: z.number().int().positive(),
  maxFilesPerJob: z.number().int().positive(),
  maxTotalBytesPerJob: z.number().int().positive(),
  retentionDaysAfterDeselect: z.number().int().positive(),
});

export const queueMetricsSchema: z.ZodType<QueueMetricsSummary> = z.object({
  workspaceId: z.string().min(1),
  queued: z.number().int().min(0),
  processing: z.number().int().min(0),
  paused: z.number().int().min(0),
  completed: z.number().int().min(0),
  failed: z.number().int().min(0),
  cancelled: z.number().int().min(0),
  retried: z.number().int().min(0),
  oldestQueuedJobAgeMs: z.number().int().min(0).nullable(),
  limits: queueLimitsResponseSchema,
});

export const listJobsResponseSchema = z.object({
  items: z.array(indexingJobSummarySchema),
  total: z.number().int().min(0),
});

export type RepoSyncJobPayload = z.infer<typeof repoSyncJobPayloadSchema>;
export type ChangedFileManifestEntry = z.infer<typeof changedFileManifestEntrySchema>;
export type CodeIndexJobPayload = z.infer<typeof codeIndexJobPayloadSchema>;
export type AiAnalysisJobPayload = z.infer<typeof aiAnalysisJobPayloadSchema>;
export type DriveSyncJobPayload = z.infer<typeof driveSyncJobPayloadSchema>;
export type TriggerRepoSyncInput = z.input<typeof triggerRepoSyncSchema>;
export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;
export type ListJobsResponse = z.infer<typeof listJobsResponseSchema>;
