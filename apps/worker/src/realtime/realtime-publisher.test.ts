import { PassThrough } from 'node:stream';
import { type AiChatProvider } from '@atlas/ai-sdk';
import {
  DEFAULT_QUEUE_LIMITS,
  realtimeBugStatusEventSchema,
  realtimeJobStatusEventSchema,
} from '@atlas/contracts';
import { createLogger } from '@atlas/logger';
import type { JobType } from '@atlas/shared-types';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  BugAnalysisRunner,
  type BugAnalysisContextState,
  type WorkerBugAnalysisStore,
} from '../bug-intelligence/bug-analysis-runner';
import { JobCancelledError, JobPausedError, JobValidationError } from '../indexing/backoff';
import {
  RedisSlotLockManager,
  WorkerJobCoordinator,
  type BullMqJobLike,
  type RedisSlotClient,
  type WorkerLeaseStore,
} from '../workers/bullmq-runner';
import {
  ATLAS_REALTIME_CHANNEL,
  NoopWorkerRealtimePublisher,
  RedisWorkerRealtimePublisher,
  type RedisPublishClient,
  type WorkerRealtimePublisherPort,
} from './realtime-publisher';

/**
 * Clearly labeled in-memory test double for RedisSlotClient (tests only).
 */
class InMemoryRedisSlotClient implements RedisSlotClient {
  private readonly store = new Map<string, string>();

  async set(
    key: string,
    value: string,
    _expiryMode: 'PX',
    _time: number,
    _setMode: 'NX',
  ): Promise<'OK' | null> {
    if (this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return 'OK';
  }

  async eval(script: string, _numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    const key = String(args[0] ?? '');
    const token = String(args[1] ?? '');
    if (script.includes('DEL')) {
      if (this.store.get(key) === token) {
        this.store.delete(key);
        return 1;
      }
      return 0;
    }
    if (script.includes('PEXPIRE')) {
      return this.store.get(key) === token ? 1 : 0;
    }
    return 0;
  }
}

describe('WorkerRealtimePublisher (P2-M11 Wave 2)', () => {
  it('publishes valid redacted job:status and bug:status JSON envelopes to atlas:realtime:events', async () => {
    const published: Array<{ channel: string; message: string }> = [];
    const fakeRedis: RedisPublishClient = {
      publish: vi.fn(async (channel: string, message: string) => {
        published.push({ channel, message });
        return 1;
      }),
    };

    const publisher = new RedisWorkerRealtimePublisher({
      redisClient: fakeRedis,
      logger: createLogger({ service: 'worker-realtime-test', level: 'silent' }),
    });

    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.signature_payload_abc';
    const rawError = [
      'Upstream call failed:',
      'sk_live_' + '9876543210abcdef123456',
      'OPENAI_API_KEY=sk-' + 'proj-secret1234567890abcdef',
      `Authorization: Bearer ${jwt}`,
      'https://atlas:super_secret_pw@db.internal.example:8443/atlas',
    ].join(' ');

    await publisher.publishJobStatus({
      workspaceId: 'ws_1',
      jobId: 'job_1',
      jobType: 'AI_ANALYSIS',
      status: 'FAILED',
      repositoryId: null,
      bugReportId: 'bug_1',
      attempts: 2,
      maxAttempts: 4,
      errorCode: 'AI_PROVIDER_ERROR',
      errorMessage: rawError,
      updatedAt: '2026-12-19T05:00:00.000Z',
    });

    await publisher.publishBugStatus({
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      status: 'analyzed',
      severity: 'high',
      insufficientContext: false,
      updatedAt: '2026-12-19T05:01:00.000Z',
    });

    expect(published).toHaveLength(2);
    expect(published[0]!.channel).toBe(ATLAS_REALTIME_CHANNEL);
    expect(published[1]!.channel).toBe(ATLAS_REALTIME_CHANNEL);

    const jobEnvelope = JSON.parse(published[0]!.message) as {
      type: string;
      payload: unknown;
    };
    expect(jobEnvelope.type).toBe('job:status');
    const parsedJob = realtimeJobStatusEventSchema.parse(jobEnvelope.payload);
    expect(parsedJob.errorMessage).not.toContain('sk_live_' + '9876543210abcdef123456');
    expect(parsedJob.errorMessage).not.toContain('sk-' + 'proj-secret1234567890abcdef');
    expect(parsedJob.errorMessage).not.toContain(jwt);
    expect(parsedJob.errorMessage).not.toContain('super_secret_pw');
    expect(parsedJob.errorMessage).toContain('[REDACTED]');

    const bugEnvelope = JSON.parse(published[1]!.message) as {
      type: string;
      payload: unknown;
    };
    expect(bugEnvelope.type).toBe('bug:status');
    const parsedBug = realtimeBugStatusEventSchema.parse(bugEnvelope.payload);
    expect(parsedBug).toEqual({
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      status: 'analyzed',
      severity: 'high',
      insufficientContext: false,
      updatedAt: '2026-12-19T05:01:00.000Z',
    });

    await publisher.close();
  });

  it('never throws when Redis publish fails and logs a redacted warning', async () => {
    const logChunks: string[] = [];
    const destination = new PassThrough();
    destination.on('data', (chunk: Buffer) => {
      logChunks.push(chunk.toString('utf8'));
    });

    const logger = createLogger({
      service: 'worker-realtime-test',
      level: 'warn',
      destination,
    });

    const failingRedis: RedisPublishClient = {
      publish: vi.fn(async () => {
        throw new Error('Redis connection refused redis://user:top_secret_redis_pw@127.0.0.1:6379');
      }),
    };

    const publisher = new RedisWorkerRealtimePublisher({
      redisClient: failingRedis,
      logger,
    });

    await expect(
      publisher.publishJobStatus({
        workspaceId: 'ws_1',
        jobId: 'job_1',
        jobType: 'REPO_SYNC',
        status: 'PROCESSING',
        repositoryId: 'repo_1',
        bugReportId: null,
        attempts: 1,
        maxAttempts: 4,
        errorCode: null,
        errorMessage: null,
        updatedAt: '2026-12-19T05:00:00.000Z',
      }),
    ).resolves.toBeUndefined();

    await expect(
      publisher.publishBugStatus({
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        status: 'needs_more_context',
        severity: 'medium',
        insufficientContext: true,
        updatedAt: '2026-12-19T05:00:00.000Z',
      }),
    ).resolves.toBeUndefined();

    const combinedLogs = logChunks.join('');
    expect(combinedLogs).toContain('Failed to publish worker realtime event to Redis');
    expect(combinedLogs).not.toContain('top_secret_redis_pw');
    expect(combinedLogs).toContain('[REDACTED]');
  });

  it('NoopWorkerRealtimePublisher resolves without side effects', async () => {
    const noop = new NoopWorkerRealtimePublisher();
    await expect(
      noop.publishJobStatus({
        workspaceId: 'ws_1',
        jobId: 'job_1',
        jobType: 'CODE_INDEX',
        status: 'COMPLETED',
        repositoryId: 'repo_1',
        bugReportId: null,
        attempts: 1,
        maxAttempts: 4,
        errorCode: null,
        errorMessage: null,
        updatedAt: '2026-12-19T05:00:00.000Z',
      }),
    ).resolves.toBeUndefined();
    await expect(
      noop.publishBugStatus({
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        status: 'analyzed',
        severity: 'low',
        insufficientContext: false,
        updatedAt: '2026-12-19T05:00:00.000Z',
      }),
    ).resolves.toBeUndefined();
    await expect(noop.close()).resolves.toBeUndefined();
  });
});

describe('WorkerJobCoordinator realtime job:status lifecycle emissions', () => {
  function createCoordinatorHarness(realtimePublisher: WorkerRealtimePublisherPort) {
    const logger = createLogger({ service: 'worker-coord-test', level: 'silent' });
    const slotLocks = new RedisSlotLockManager(new InMemoryRedisSlotClient());
    let nowMs = 1_766_120_000_000;
    let acquireResult: Awaited<ReturnType<WorkerLeaseStore['acquireJobAttempt']>> = {
      allowed: true,
      attempts: 1,
      maxAttempts: 4,
    };

    const leaseStore: WorkerLeaseStore = {
      acquireJobAttempt: vi.fn(async () => acquireResult),
      renewJobLease: vi.fn(async () => {}),
      markJobScheduledRetry: vi.fn(async () => {}),
      markJobCancelled: vi.fn(async () => {}),
      markJobPaused: vi.fn(async () => {}),
      markJobPermanentFailure: vi.fn(async () => {}),
      markAiAnalysisFailed: vi.fn(async () => {}),
      listExpiredProcessingJobs: vi.fn(async () => []),
      reclaimJobForRetry: vi.fn(async () => false),
    };

    const coordinator = new WorkerJobCoordinator({
      leaseStore,
      slotLocks,
      limits: DEFAULT_QUEUE_LIMITS,
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 15_000,
      logger,
      realtimePublisher,
      nowFn: () => nowMs,
      randomFn: () => 0.5,
    });

    return {
      coordinator,
      setAcquireResult: (next: typeof acquireResult) => {
        acquireResult = next;
      },
      advanceTime: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it.each<JobType>(['REPO_SYNC', 'CODE_INDEX', 'DRIVE_SYNC', 'AI_ANALYSIS'])(
    'emits PROCESSING and COMPLETED job:status events for %s',
    async (jobType) => {
      const published: Array<Record<string, unknown>> = [];
      const publisher: WorkerRealtimePublisherPort = {
        publishJobStatus: vi.fn(async (event) => {
          published.push(realtimeJobStatusEventSchema.parse(event));
        }),
        publishBugStatus: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };

      const { coordinator } = createCoordinatorHarness(publisher);
      const bullmqJob: BullMqJobLike = {
        id: `job-${jobType}__g0`,
        data: {},
        moveToDelayed: vi.fn(async () => {}),
      };

      await coordinator.executeWithLeaseAndSlot(
        bullmqJob,
        'tok-1',
        {
          indexingJobId: `job-${jobType}`,
          workspaceId: 'ws_1',
          jobType,
          repositoryId: jobType === 'REPO_SYNC' || jobType === 'CODE_INDEX' ? 'repo_1' : null,
          bugReportId: jobType === 'AI_ANALYSIS' ? 'bug_1' : null,
          slotPrefix: `atlas:slot:${jobType}:ws_1`,
          maxSlots: 2,
        },
        async () => 'done',
      );

      expect(published).toHaveLength(2);
      expect(published[0]).toMatchObject({
        workspaceId: 'ws_1',
        jobId: `job-${jobType}`,
        jobType,
        status: 'PROCESSING',
        attempts: 1,
        maxAttempts: 4,
      });
      expect(published[1]).toMatchObject({
        workspaceId: 'ws_1',
        jobId: `job-${jobType}`,
        jobType,
        status: 'COMPLETED',
        attempts: 1,
        maxAttempts: 4,
      });
    },
  );

  it('emits QUEUED (retry), PAUSED, CANCELLED, and FAILED job:status events without failing when publisher errors', async () => {
    const events: Array<{ status: string; errorCode: string | null; errorMessage: string | null }> =
      [];
    const publisher: WorkerRealtimePublisherPort = {
      publishJobStatus: vi.fn(async (event) => {
        events.push({
          status: event.status,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
        });
      }),
      publishBugStatus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    const { coordinator, setAcquireResult } = createCoordinatorHarness(publisher);
    const makeJob = (id: string): BullMqJobLike => ({
      id: `${id}__g0`,
      data: {},
      moveToDelayed: vi.fn(async () => {}),
    });

    await expect(
      coordinator.executeWithLeaseAndSlot(
        makeJob('job-retry'),
        'tok-r',
        {
          indexingJobId: 'job-retry',
          workspaceId: 'ws_1',
          jobType: 'REPO_SYNC',
          repositoryId: 'repo_1',
          slotPrefix: 'atlas:slot:retry',
          maxSlots: 1,
        },
        async () => {
          throw new Error('ECONNRESET transient socket failure');
        },
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    await coordinator.executeWithLeaseAndSlot(
      makeJob('job-pause'),
      'tok-p',
      {
        indexingJobId: 'job-pause',
        workspaceId: 'ws_1',
        jobType: 'CODE_INDEX',
        repositoryId: 'repo_1',
        slotPrefix: 'atlas:slot:pause',
        maxSlots: 1,
      },
      async () => {
        throw new JobPausedError('Paused by operator');
      },
    );

    await coordinator.executeWithLeaseAndSlot(
      makeJob('job-cancel'),
      'tok-c',
      {
        indexingJobId: 'job-cancel',
        workspaceId: 'ws_1',
        jobType: 'DRIVE_SYNC',
        repositoryId: null,
        slotPrefix: 'atlas:slot:cancel',
        maxSlots: 1,
      },
      async () => {
        throw new JobCancelledError('Cancelled by user');
      },
    );

    await expect(
      coordinator.executeWithLeaseAndSlot(
        makeJob('job-fail'),
        'tok-f',
        {
          indexingJobId: 'job-fail',
          workspaceId: 'ws_1',
          jobType: 'AI_ANALYSIS',
          bugReportId: 'bug_1',
          slotPrefix: 'atlas:slot:fail',
          maxSlots: 1,
        },
        async () => {
          throw new JobValidationError('Invalid payload for analysis');
        },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    setAcquireResult({ allowed: false, reason: 'cancelled', attempts: 0, maxAttempts: 4 });
    await coordinator.executeWithLeaseAndSlot(
      makeJob('job-precancel'),
      'tok-pc',
      {
        indexingJobId: 'job-precancel',
        workspaceId: 'ws_1',
        jobType: 'AI_ANALYSIS',
        bugReportId: 'bug_1',
        slotPrefix: 'atlas:slot:precancel',
        maxSlots: 1,
      },
      async () => 'never-runs',
    );

    expect(events.map((e) => e.status)).toEqual([
      'PROCESSING',
      'QUEUED',
      'PROCESSING',
      'PAUSED',
      'PROCESSING',
      'CANCELLED',
      'PROCESSING',
      'FAILED',
      'CANCELLED',
    ]);
    expect(events[1]!.errorCode).toBe('TRANSIENT_ERROR');
    expect(events[7]!.errorCode).toBe('JOB_VALIDATION_ERROR');

    const throwingPublisher: WorkerRealtimePublisherPort = {
      publishJobStatus: vi.fn(async () => {
        throw new Error('Redis unreachable');
      }),
      publishBugStatus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const resilientHarness = createCoordinatorHarness(throwingPublisher);
    await expect(
      resilientHarness.coordinator.executeWithLeaseAndSlot(
        makeJob('job-resilient'),
        'tok-res',
        {
          indexingJobId: 'job-resilient',
          workspaceId: 'ws_1',
          jobType: 'REPO_SYNC',
          repositoryId: 'repo_1',
          slotPrefix: 'atlas:slot:resilient',
          maxSlots: 1,
        },
        async () => 'ok-despite-redis-outage',
      ),
    ).resolves.toBe('ok-despite-redis-outage');
  });
});

describe('BugAnalysisRunner realtime bug:status emissions', () => {
  function createMinimalBugStore(hasChunks: boolean): WorkerBugAnalysisStore {
    const context: BugAnalysisContextState = {
      job: {
        id: 'job_ai_1',
        workspaceId: 'ws_1',
        status: 'PROCESSING',
        cancelRequested: false,
        pauseRequested: false,
        leaseOwner: 'worker-1',
        bugReportId: 'bug_1',
      },
      bugReport: {
        id: 'bug_1',
        workspaceId: 'ws_1',
        repositoryId: 'repo_1',
        title: 'Null pointer in verifyToken',
        description: 'verifyToken crashes on empty string',
        stackTrace: 'Error: crash\n    at verifyToken (src/auth/token.ts:10:3)',
        logs: null,
        testFailureOutput: null,
        metadata: null,
        severity: 'high',
        status: 'ANALYZING',
        baseCommitSha: null,
      },
      targetRepository: {
        id: 'repo_1',
        workspaceId: 'ws_1',
        fullName: 'acme/api',
        defaultBranch: 'main',
        selected: true,
        installationStatus: 'ACTIVE',
        integrationStatus: 'ACTIVE',
        lastKnownCommitSha: 'sha-1',
        lastIndexedCommitSha: 'sha-1',
      },
      targetPatch: null,
    };

    return {
      getAnalysisContext: async () => context,
      listAuthorizedRepositories: async () => [
        {
          id: 'repo_1',
          workspaceId: 'ws_1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          lastKnownCommitSha: 'sha-1',
          lastIndexedCommitSha: 'sha-1',
        },
      ],
      listAuthorizedCodeChunks: async () =>
        hasChunks
          ? [
              {
                id: 'chunk_1',
                workspaceId: 'ws_1',
                repositoryId: 'repo_1',
                codeFileId: 'cf_1',
                repositoryFullName: 'acme/api',
                branch: 'main',
                commitSha: 'sha-1',
                filePath: 'src/auth/token.ts',
                chunkIndex: 0,
                startLine: 1,
                endLine: 20,
                content: 'export function verifyToken(token: string) { return token.trim(); }',
                symbols: ['verifyToken'],
                imports: [],
                references: [],
                indexVersion: 'v1',
                embeddingModel: null,
                embeddingDimension: null,
              },
            ]
          : [],
      searchSemanticChunks: async () => [],
      findStructuralExpansionChunks: async () => [],
      markJobCancelled: async () => {},
      markJobPaused: async () => {},
      commitBugAnalysis: async () => ({ patchProposalId: null }),
    };
  }

  it('emits bug:status needs_more_context when zero chunks exist and analyzed when commit succeeds', async () => {
    const publishedBugEvents: Array<Record<string, unknown>> = [];
    const publisher: WorkerRealtimePublisherPort = {
      publishJobStatus: vi.fn(async () => {}),
      publishBugStatus: vi.fn(async (event) => {
        publishedBugEvents.push(realtimeBugStatusEventSchema.parse(event));
      }),
      close: vi.fn(async () => {}),
    };

    const runnerNoChunks = new BugAnalysisRunner({
      store: createMinimalBugStore(false),
      limits: DEFAULT_QUEUE_LIMITS,
      realtimePublisher: publisher,
      nowFn: () => new Date('2026-12-19T05:05:00.000Z'),
    });

    await runnerNoChunks.processAiAnalysis({
      indexingJobId: 'job_ai_1',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      mode: 'analyze',
      actorUserId: 'user_1',
    });

    const chatProvider: AiChatProvider = {
      provider: 'openai-compatible',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        data: {
          severity: 'high' as const,
          observedEvidence: [
            {
              kind: 'code_excerpt' as const,
              summary: 'verifyToken trims token',
              excerpt: 'export function verifyToken(token: string) { return token.trim(); }',
              citation: {
                repository: 'acme/api',
                branch: 'main',
                commitSha: 'sha-1',
                filePath: 'src/auth/token.ts',
                startLine: 1,
                endLine: 20,
              },
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Missing empty string guard',
              hypothesis: 'verifyToken does not reject empty string tokens',
              confidence: 0.9,
              supportingEvidence: ['src/auth/token.ts:1-20'],
              contradictingEvidence: [],
              verificationStep: 'Add unit test for empty token',
              citations: [
                {
                  repository: 'acme/api',
                  branch: 'main',
                  commitSha: 'sha-1',
                  filePath: 'src/auth/token.ts',
                  startLine: 1,
                  endLine: 20,
                },
              ],
            },
          ],
          suggestedNextStep: 'Guard empty token before trim',
          insufficientContext: false,
        },
        model: 'gpt-4o-mini',
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        rawText: '{}',
      })),
    };

    const runnerAnalyzed = new BugAnalysisRunner({
      store: createMinimalBugStore(true),
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
      realtimePublisher: publisher,
      nowFn: () => new Date('2026-12-19T05:06:00.000Z'),
    });

    await runnerAnalyzed.processAiAnalysis({
      indexingJobId: 'job_ai_1',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      mode: 'analyze',
      actorUserId: 'user_1',
    });

    expect(publishedBugEvents).toEqual([
      {
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        status: 'needs_more_context',
        severity: 'high',
        insufficientContext: true,
        updatedAt: '2026-12-19T05:05:00.000Z',
      },
      {
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        status: 'analyzed',
        severity: 'high',
        insufficientContext: false,
        updatedAt: '2026-12-19T05:06:00.000Z',
      },
    ]);
  });
});
