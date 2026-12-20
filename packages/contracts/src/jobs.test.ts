import { describe, expect, it } from 'vitest';
import {
  ATLAS_QUEUE_NAMES,
  DEFAULT_QUEUE_LIMITS,
  aiAnalysisJobPayloadSchema,
  codeIndexJobPayloadSchema,
  driveSyncJobPayloadSchema,
  indexingJobSummarySchema,
  jobLogEntrySchema,
  jobStatusSchema,
  jobTypeSchema,
  listJobsQuerySchema,
  listJobsResponseSchema,
  queueMetricsSchema,
  repoSyncJobPayloadSchema,
  sourceTypeSchema,
  syncRunSummarySchema,
  syncTriggerSchema,
  triggerRepoSyncResponseSchema,
  triggerRepoSyncSchema,
} from './index';

describe('jobs contracts', () => {
  it('defines canonical ATLAS BullMQ queue names', () => {
    expect(ATLAS_QUEUE_NAMES).toEqual({
      REPO_SYNC: 'atlas-repo-sync',
      CODE_INDEX: 'atlas-code-index',
      AI_ANALYSIS: 'atlas-ai-analysis',
      DRIVE_SYNC: 'atlas-drive-sync',
    });
  });

  it('validates job enum schemas', () => {
    expect(jobStatusSchema.parse('QUEUED')).toBe('QUEUED');
    expect(jobStatusSchema.parse('PAUSED')).toBe('PAUSED');
    expect(() => jobStatusSchema.parse('UNKNOWN')).toThrow();

    expect(jobTypeSchema.parse('REPO_SYNC')).toBe('REPO_SYNC');
    expect(jobTypeSchema.parse('CODE_INDEX')).toBe('CODE_INDEX');
    expect(jobTypeSchema.parse('AI_ANALYSIS')).toBe('AI_ANALYSIS');
    expect(jobTypeSchema.parse('DRIVE_SYNC')).toBe('DRIVE_SYNC');

    expect(syncTriggerSchema.parse('MANUAL')).toBe('MANUAL');
    expect(syncTriggerSchema.parse('WEBHOOK')).toBe('WEBHOOK');
    expect(sourceTypeSchema.parse('GITHUB_CODE')).toBe('GITHUB_CODE');
  });

  it('validates repoSyncJobPayloadSchema', () => {
    const valid = repoSyncJobPayloadSchema.parse({
      indexingJobId: 'job_1',
      syncRunId: 'sync_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      installationId: 'inst_1',
      trigger: 'MANUAL',
      branch: 'main',
      baseCommitSha: null,
      targetCommitSha: 'abcdef1234567',
    });

    expect(valid.trigger).toBe('MANUAL');
    expect(() =>
      repoSyncJobPayloadSchema.parse({
        ...valid,
        extraSecret: 'leaked',
      }),
    ).toThrow();
  });

  it('validates metadata-only codeIndexJobPayloadSchema and rejects raw source code', () => {
    const payload = codeIndexJobPayloadSchema.parse({
      indexingJobId: 'job_2',
      syncRunId: 'sync_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      installationId: 'inst_1',
      branch: 'main',
      baseCommitSha: '1111111',
      targetCommitSha: '2222222',
      isFullFallback: false,
      changedFiles: [
        {
          action: 'upsert',
          filePath: 'src/index.ts',
          blobSha: 'blob_1',
          contentHash: 'sha256_abc',
          byteSize: 120,
          lineCount: 10,
        },
        {
          action: 'rename',
          filePath: 'src/new.ts',
          previousPath: 'src/old.ts',
          blobSha: 'blob_2',
        },
        {
          action: 'delete',
          filePath: 'src/removed.ts',
        },
      ],
    });

    expect(payload.changedFiles).toHaveLength(3);

    expect(() =>
      codeIndexJobPayloadSchema.parse({
        ...payload,
        changedFiles: [
          {
            action: 'upsert',
            filePath: 'src/secret.ts',
            content: 'const rawSourceCode = "should never enter redis";',
          },
        ],
      }),
    ).toThrow();
  });

  it('validates aiAnalysisJobPayloadSchema', () => {
    expect(
      aiAnalysisJobPayloadSchema.parse({
        indexingJobId: 'job_ai_1',
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        mode: 'analyze',
        actorUserId: 'usr_1',
      }).mode,
    ).toBe('analyze');

    expect(
      aiAnalysisJobPayloadSchema.parse({
        indexingJobId: 'job_ai_2',
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        mode: 'regenerate',
        targetPatchId: 'patch_1',
        actorUserId: 'usr_1',
      }).targetPatchId,
    ).toBe('patch_1');

    expect(() =>
      aiAnalysisJobPayloadSchema.parse({
        indexingJobId: 'job_ai_3',
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        mode: 'invalid',
        actorUserId: 'usr_1',
      }),
    ).toThrow();
  });

  it('validates metadata-only driveSyncJobPayloadSchema and rejects secrets', () => {
    const valid = driveSyncJobPayloadSchema.parse({
      indexingJobId: 'job_drv_1',
      workspaceId: 'ws_1',
      driveItemId: 'drv_1',
      actorUserId: 'usr_1',
    });
    expect(valid.driveItemId).toBe('drv_1');

    expect(() =>
      driveSyncJobPayloadSchema.parse({
        ...valid,
        accessToken: 'ya29.secret-should-never-enter-redis',
      }),
    ).toThrow();
  });

  it('validates triggerRepoSyncSchema and listJobsQuerySchema', () => {
    expect(triggerRepoSyncSchema.parse({})).toEqual({});
    expect(
      triggerRepoSyncSchema.parse({
        branch: '  main  ',
        commitSha: '  abcdef1234567890  ',
      }),
    ).toEqual({
      branch: 'main',
      commitSha: 'abcdef1234567890',
    });
    expect(() => triggerRepoSyncSchema.parse({ commitSha: 'not-a-sha!' })).toThrow();

    expect(listJobsQuerySchema.parse({})).toEqual({
      limit: 50,
    });
    expect(
      listJobsQuerySchema.parse({
        status: 'PROCESSING',
        repositoryId: '  repo_1  ',
        limit: '25',
      }),
    ).toEqual({
      status: 'PROCESSING',
      repositoryId: 'repo_1',
      limit: 25,
    });
    expect(
      listJobsQuerySchema.parse({
        status: '',
        repositoryId: '   ',
        limit: '',
      }),
    ).toEqual({
      limit: 50,
    });
    expect(() => listJobsQuerySchema.parse({ limit: 101 })).toThrow();
  });

  it('validates job, sync run, list response, and queue metrics schemas', () => {
    const now = '2026-12-18T16:00:00.000Z';

    const logEntry = jobLogEntrySchema.parse({
      timestamp: now,
      level: 'info',
      event: 'full_index_fallback',
      message: 'Baseline commit missing; falling back to repository tree listing.',
    });

    const job = indexingJobSummarySchema.parse({
      id: 'job_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      syncRunId: 'sync_1',
      jobType: 'REPO_SYNC',
      status: 'QUEUED',
      commitSha: 'abcdef1',
      branch: 'main',
      idempotencyKey: 'ws_1:repo_1:abcdef1:REPO_SYNC',
      dispatchGeneration: 0,
      bullmqJobId: 'job_1:g0',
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
      logs: [logEntry],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    });

    const syncRun = syncRunSummarySchema.parse({
      id: 'sync_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      installationId: 'inst_1',
      trigger: 'MANUAL',
      targetBranch: 'main',
      baseCommitSha: null,
      targetCommitSha: 'abcdef1',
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
    });

    expect(
      triggerRepoSyncResponseSchema.parse({
        job,
        syncRun,
        deduplicated: false,
      }).deduplicated,
    ).toBe(false);

    expect(
      listJobsResponseSchema.parse({
        items: [job],
        total: 1,
      }).items,
    ).toHaveLength(1);

    expect(
      queueMetricsSchema.parse({
        workspaceId: 'ws_1',
        queued: 1,
        processing: 0,
        paused: 0,
        completed: 2,
        failed: 0,
        cancelled: 0,
        retried: 1,
        oldestQueuedJobAgeMs: 1200,
        limits: DEFAULT_QUEUE_LIMITS,
      }).oldestQueuedJobAgeMs,
    ).toBe(1200);
  });
});
