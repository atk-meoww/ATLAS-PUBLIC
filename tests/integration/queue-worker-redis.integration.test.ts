import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ATLAS_QUEUE_NAMES, ATLAS_SOCKET_EVENTS } from '@atlas/contracts';
import type { PrismaClient } from '@atlas/database';
import { createLogger } from '@atlas/logger';
import { AuditService, PrismaAuditLogRepository } from '../../apps/api/src/audit/audit.service';
import { RedisPresenceStore } from '../../apps/api/src/collaboration/presence.store';
import { RealtimeEventsService } from '../../apps/api/src/collaboration/realtime-events.service';
import { loadApiEnv } from '../../apps/api/src/config/env.schema';
import { HttpGithubClient } from '../../apps/api/src/github/github-client.service';
import { PrismaJobsRepository } from '../../apps/api/src/jobs/jobs.repository';
import { JobsService } from '../../apps/api/src/jobs/jobs.service';
import { BullMqQueueDispatcher } from '../../apps/api/src/jobs/queue-dispatcher';
import {
  BugAnalysisRunner,
  PrismaWorkerBugAnalysisStore,
} from '../../apps/worker/src/bug-intelligence/bug-analysis-runner';
import { loadWorkerEnv } from '../../apps/worker/src/config/env.schema';
import { RedisWorkerRealtimePublisher } from '../../apps/worker/src/realtime/realtime-publisher';
import { BullMqWorkerRunner } from '../../apps/worker/src/workers/bullmq-runner';
import {
  createBullMqQueue,
  createIntegrationPrisma,
  createRedisClient,
  createRunId,
  pollUntil,
  requireIntegrationEnv,
  withTimeout,
  type RedisClientLike,
} from './helpers/runtime';

describe('BullMQ + Worker + Redis Pub/Sub + Presence Integration', () => {
  const runId = createRunId('qwr');
  const logger = createLogger({ service: 'atlas-integration-qwr', level: 'silent' });
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  let prisma: PrismaClient;
  let redis: RedisClientLike;
  let databaseUrl: string;
  let redisUrl: string;

  beforeAll(async () => {
    const env = requireIntegrationEnv();
    databaseUrl = env.databaseUrl;
    redisUrl = env.redisUrl;
    prisma = createIntegrationPrisma(databaseUrl);
    await prisma.$connect();
    redis = createRedisClient(redisUrl);
    await redis.ping();
  });

  afterAll(async () => {
    try {
      if (createdWorkspaceIds.length > 0) {
        await withTimeout(
          prisma.workspace.deleteMany({
            where: { id: { in: createdWorkspaceIds } },
          }),
          10_000,
          'prisma.workspace.deleteMany',
        );
      }
      if (createdUserIds.length > 0) {
        await withTimeout(
          prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          }),
          10_000,
          'prisma.user.deleteMany',
        );
      }
    } finally {
      const aiQueue = createBullMqQueue(ATLAS_QUEUE_NAMES.AI_ANALYSIS, redisUrl);
      try {
        await withTimeout(aiQueue.obliterate({ force: true }), 8_000, 'aiQueue.obliterate');
      } catch {
      } finally {
        await withTimeout(aiQueue.close(), 5_000, 'aiQueue.close').catch(() => {
          void aiQueue.disconnect();
        });
      }

      try {
        await withTimeout(redis.quit(), 5_000, 'redis.quit');
      } catch {
        redis.disconnect();
      }
      await withTimeout(prisma.$disconnect(), 5_000, 'prisma.$disconnect').catch(() => undefined);
    }
  });

  async function createTestFixture(suffix: string) {
    const user = await prisma.user.create({
      data: {
        email: `qwr-${suffix}-${runId}@example.com`,
        passwordHash: 'scrypt$16384$8$1$00$00',
        displayName: `QWR User ${suffix}`,
      },
    });
    createdUserIds.push(user.id);

    const workspace = await prisma.workspace.create({
      data: {
        name: `QWR Workspace ${suffix} ${runId}`,
        slug: `${runId}-${suffix}`,
      },
    });
    createdWorkspaceIds.push(workspace.id);

    await prisma.workspaceMember.create({
      data: {
        workspaceId: workspace.id,
        userId: user.id,
        role: 'OWNER',
      },
    });

    const bugReport = await prisma.bugReport.create({
      data: {
        workspaceId: workspace.id,
        createdByUserId: user.id,
        title: `Null pointer in ${suffix}`,
        description: 'Observed TypeError when handling empty payload',
        stackTrace:
          'TypeError: Cannot read properties of undefined\n    at handler (src/app.ts:12:5)',
        severity: 'HIGH',
        status: 'OPEN',
      },
    });

    return { user, workspace, bugReport };
  }

  function createApiJobsService(envOverrides: Record<string, string | undefined> = {}) {
    const apiEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      ...envOverrides,
    });
    const jobsRepo = new PrismaJobsRepository(prisma);
    const dispatcher = new BullMqQueueDispatcher(apiEnv, logger);
    const auditService = new AuditService(new PrismaAuditLogRepository(prisma), logger);
    const githubClient = new HttpGithubClient(apiEnv);
    const jobsService = new JobsService(
      jobsRepo,
      dispatcher,
      githubClient,
      auditService,
      apiEnv,
      logger,
    );
    return { jobsRepo, dispatcher, jobsService };
  }

  it('enqueues an AI_ANALYSIS job via BullMQ and completes NEEDS_MORE_CONTEXT with persisted stage traces', async () => {
    const { user, workspace, bugReport } = await createTestFixture('complete');
    const { dispatcher, jobsService } = createApiJobsService();

    const workerEnv = loadWorkerEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
    });
    const runner = new BullMqWorkerRunner({
      env: workerEnv,
      prisma,
      logger,
    });

    try {
      const enqueued = await jobsService.enqueueAiAnalysisJob({
        workspaceId: workspace.id,
        bugReportId: bugReport.id,
        mode: 'analyze',
        actorUserId: user.id,
      });

      expect(enqueued.deduplicated).toBe(false);
      expect(enqueued.job.status).toBe('QUEUED');

      const completedJob = await pollUntil(
        async () => {
          const row = await prisma.indexingJob.findUnique({
            where: { id: enqueued.job.id },
          });
          return row?.status === 'COMPLETED' ? row : null;
        },
        { timeoutMs: 20_000, description: 'AI_ANALYSIS job completion' },
      );

      expect(completedJob.status).toBe('COMPLETED');
      expect(completedJob.attempts).toBe(1);
      expect(completedJob.errorCode).toBeNull();

      const updatedBug = await prisma.bugReport.findUnique({
        where: { id: bugReport.id },
      });
      expect(updatedBug?.status).toBe('NEEDS_MORE_CONTEXT');
      expect(updatedBug?.insufficientContext).toBe(true);

      const traces = await prisma.bugAnalysisStageTrace.findMany({
        where: { indexingJobId: enqueued.job.id },
        orderBy: { stageOrder: 'asc' },
      });
      expect(traces).toHaveLength(4);
      expect(traces.map((trace) => trace.stageName)).toEqual([
        'PLANNER',
        'RETRIEVER',
        'ANALYST',
        'REVIEWER',
      ]);
      expect(traces.map((trace) => trace.status)).toEqual([
        'COMPLETED',
        'COMPLETED',
        'SKIPPED',
        'SKIPPED',
      ]);
    } finally {
      await runner.close();
      await dispatcher.onModuleDestroy();
    }
  });

  it('retries transient worker failures with BullMQ DelayedError backoff and completes on attempt 2', async () => {
    const { user, workspace, bugReport } = await createTestFixture('retry');
    const retryOverrides = {
      MAX_JOB_RETRIES: '2',
      JOB_BACKOFF_BASE_MS: '150',
      JOB_BACKOFF_MAX_MS: '1000',
    };
    const { dispatcher, jobsService } = createApiJobsService(retryOverrides);

    const workerEnv = loadWorkerEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      ...retryOverrides,
    });

    const bugAnalysisRunner = new BugAnalysisRunner({
      store: new PrismaWorkerBugAnalysisStore(prisma),
      limits: workerEnv.queueLimits,
      multiAgent: workerEnv.multiAgent,
      logger,
    });

    let callCount = 0;
    const runner = new BullMqWorkerRunner({
      env: workerEnv,
      prisma,
      logger,
      aiAnalysisHandler: async (payload, abortSignal, context) => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error('Simulated transient error');
        }
        return bugAnalysisRunner.processAiAnalysis(payload, {
          abortSignal,
          leaseOwner: context?.leaseOwner,
        });
      },
    });

    try {
      const enqueued = await jobsService.enqueueAiAnalysisJob({
        workspaceId: workspace.id,
        bugReportId: bugReport.id,
        mode: 'analyze',
        actorUserId: user.id,
      });

      const completedJob = await pollUntil(
        async () => {
          const row = await prisma.indexingJob.findUnique({
            where: { id: enqueued.job.id },
          });
          return row?.status === 'COMPLETED' ? row : null;
        },
        { timeoutMs: 20_000, description: 'retried AI_ANALYSIS job completion' },
      );

      expect(callCount).toBe(2);
      expect(completedJob.attempts).toBe(2);
      expect(completedJob.status).toBe('COMPLETED');

      const updatedBug = await prisma.bugReport.findUnique({
        where: { id: bugReport.id },
      });
      expect(updatedBug?.status).toBe('NEEDS_MORE_CONTEXT');
    } finally {
      await runner.close();
      await dispatcher.onModuleDestroy();
    }
  });

  it('deduplicates concurrent enqueues cleanly via indexing_jobs_active_idempotency_key', async () => {
    const { user, workspace } = await createTestFixture('dedup');
    const jobsRepo = new PrismaJobsRepository(prisma);

    const integration = await prisma.integration.create({
      data: {
        workspaceId: workspace.id,
        provider: 'GITHUB',
        providerAccountId: `dedup-acct-${runId}`,
        providerLogin: `dedup-org-${runId}`,
        status: 'ACTIVE',
        keyVersion: 'v1',
        connectedByUserId: user.id,
      },
    });
    const installation = await prisma.githubInstallation.create({
      data: {
        workspaceId: workspace.id,
        integrationId: integration.id,
        installationId: `dedup-inst-${runId}`,
        accountLogin: `dedup-org-${runId}`,
        accountType: 'Organization',
        targetId: `dedup-tgt-${runId}`,
        permissions: { contents: 'read' },
        status: 'ACTIVE',
      },
    });
    const repo = await prisma.githubRepository.create({
      data: {
        workspaceId: workspace.id,
        installationId: installation.id,
        githubRepoId: `dedup-repo-${runId}`,
        owner: `dedup-org-${runId}`,
        name: 'dedup-app',
        fullName: `dedup-org-${runId}/dedup-app`,
        defaultBranch: 'main',
        selected: true,
        selectedByUserId: user.id,
      },
    });

    const idempotencyKey = `${workspace.id}:${repo.id}:deadbeef1234:REPO_SYNC`;
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        jobsRepo.createOrReuseRepoSyncJob({
          workspaceId: workspace.id,
          repositoryId: repo.id,
          installationRecordId: installation.id,
          trigger: 'MANUAL',
          branch: 'main',
          baseCommitSha: null,
          targetCommitSha: 'deadbeef1234',
          idempotencyKey,
          maxAttempts: 3,
          initialLog: {
            timestamp: new Date().toISOString(),
            level: 'info',
            event: 'job_queued',
            message: 'Concurrent enqueue deduplication test',
          },
        }),
      ),
    );
    const firstRejection = settled.find(
      (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
    );
    if (firstRejection) {
      throw firstRejection.reason;
    }
    const results = settled.map(
      (entry) =>
        (
          entry as PromiseFulfilledResult<
            Awaited<ReturnType<typeof jobsRepo.createOrReuseRepoSyncJob>>
          >
        ).value,
    );

    const uniqueJobIds = new Set(results.map((result) => result.job.id));
    const uniqueSyncRunIds = new Set(results.map((result) => result.syncRun.id));
    expect(uniqueJobIds.size).toBe(1);
    expect(uniqueSyncRunIds.size).toBe(1);
    expect(results.filter((result) => !result.deduplicated)).toHaveLength(1);
    expect(results.filter((result) => result.deduplicated)).toHaveLength(7);

    const dbCount = await prisma.indexingJob.count({
      where: { workspaceId: workspace.id, idempotencyKey },
    });
    expect(dbCount).toBe(1);
  });

  it('delivers Redis Pub/Sub atlas:realtime:events from worker publisher to API subscriber', async () => {
    const wsA = `ws_pub_a_${runId}`;
    const wsB = `ws_pub_b_${runId}`;
    const bugId = `bug_pub_${runId}`;
    const jobId = `job_pub_${runId}`;

    const apiEnv = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REDIS_URL: redisUrl,
    });
    const realtimeService = new RealtimeEventsService(apiEnv, undefined, logger);

    interface StubSocket {
      id: string;
      data: { sessionExpiresAt: number };
      events: Array<{ event: string; payload: unknown }>;
      disconnectCalls: boolean[];
      emit: (event: string, payload: unknown) => boolean;
      disconnect: (close?: boolean) => void;
    }

    const rooms = new Map<string, Set<string>>();
    const sockets = new Map<string, StubSocket>();

    const registerStubSocket = (
      id: string,
      joinedRooms: string[],
      sessionExpiresAt: number,
    ): StubSocket => {
      const socket: StubSocket = {
        id,
        data: { sessionExpiresAt },
        events: [],
        disconnectCalls: [],
        emit(event: string, payload: unknown) {
          socket.events.push({ event, payload });
          return true;
        },
        disconnect(close?: boolean) {
          socket.disconnectCalls.push(Boolean(close));
          sockets.delete(id);
          for (const members of rooms.values()) {
            members.delete(id);
          }
        },
      };
      sockets.set(id, socket);
      for (const room of joinedRooms) {
        let members = rooms.get(room);
        if (!members) {
          members = new Set<string>();
          rooms.set(room, members);
        }
        members.add(id);
      }
      return socket;
    };

    const sockA = registerStubSocket(
      'sock_a',
      [`workspace:${wsA}`, `bug:${wsA}:${bugId}`],
      Date.now() + 60_000,
    );
    const sockB = registerStubSocket('sock_b', [`workspace:${wsB}`], Date.now() + 60_000);
    const sockExpired = registerStubSocket(
      'sock_expired',
      [`workspace:${wsA}`],
      Date.now() - 1_000,
    );

    const stubNamespace = {
      adapter: { rooms },
      sockets,
    };

    realtimeService.setServer(
      stubNamespace as unknown as Parameters<RealtimeEventsService['setServer']>[0],
    );
    await realtimeService.onModuleInit();

    const publisher = new RedisWorkerRealtimePublisher({ redisUrl, logger });

    try {
      const nowIso = new Date().toISOString();
      await publisher.publishJobStatus({
        workspaceId: wsA,
        jobId,
        jobType: 'AI_ANALYSIS',
        status: 'COMPLETED',
        repositoryId: null,
        bugReportId: bugId,
        attempts: 1,
        maxAttempts: 3,
        errorCode: null,
        errorMessage: null,
        updatedAt: nowIso,
      });

      await publisher.publishBugStatus({
        workspaceId: wsA,
        bugReportId: bugId,
        status: 'needs_more_context',
        severity: 'high',
        insufficientContext: true,
        updatedAt: nowIso,
      });

      await pollUntil(
        async () =>
          sockA.events.some((entry) => entry.event === ATLAS_SOCKET_EVENTS.JOB_STATUS) &&
          sockA.events.some((entry) => entry.event === ATLAS_SOCKET_EVENTS.BUG_STATUS),
        { timeoutMs: 10_000, description: 'Redis Pub/Sub delivery to RealtimeEventsService' },
      );

      const jobEvents = sockA.events.filter(
        (entry) => entry.event === ATLAS_SOCKET_EVENTS.JOB_STATUS,
      );
      const bugEvents = sockA.events.filter(
        (entry) => entry.event === ATLAS_SOCKET_EVENTS.BUG_STATUS,
      );

      expect(jobEvents).toHaveLength(1);
      expect(jobEvents[0]?.payload).toMatchObject({ workspaceId: wsA, jobId });
      expect(bugEvents).toHaveLength(1);
      expect(bugEvents[0]?.payload).toMatchObject({ workspaceId: wsA, bugReportId: bugId });

      expect(sockB.events).toEqual([]);

      expect(sockExpired.disconnectCalls).toEqual([true]);
      expect(sockExpired.events).toEqual([
        {
          event: ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
          payload: { code: 'SESSION_EXPIRED', message: 'Session expired' },
        },
      ]);
    } finally {
      await publisher.close();
      await realtimeService.onModuleDestroy();
    }
  });

  it('expires RedisPresenceStore entries after TTL and prunes stale member refs', async () => {
    const wsId = `ws_presence_${runId}`;
    const userId = `user_presence_${runId}`;
    const store = new RedisPresenceStore(redisUrl, 2, logger);

    try {
      await store.upsert({
        workspaceId: wsId,
        userId,
        socketId: `sock_${runId}`,
        displayName: 'Presence Tester',
        email: 'presence@example.com',
        role: 'DEVELOPER',
      });

      const activeUsers = await store.getOnlineUsers(wsId);
      expect(activeUsers).toHaveLength(1);
      expect(activeUsers[0]?.userId).toBe(userId);
      expect(activeUsers[0]?.status).toBe('online');

      await new Promise((resolve) => setTimeout(resolve, 2_500));

      const expiredUsers = await store.getOnlineUsers(wsId);
      expect(expiredUsers).toEqual([]);

      const remainingMembers = await redis.scard(`atlas:presence:ws:${wsId}:members`);
      expect(remainingMembers).toBe(0);
    } finally {
      await store.close();
    }
  });
});
