import { describe, expect, it, vi } from 'vitest';
import {
  AtlasApiError,
  LocalAgentVirtualLabError,
  WorkspaceValidationError,
  assertLoopbackAgentUrl,
  createVirtualLabAgentClient,
  createWorkspaceClient,
  getApiErrorInfo,
} from './workspace-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('workspace-client', () => {
  it('registers a user via POST /auth/register with credentials included', async () => {
    const session = {
      sessionId: 'sess_reg_1',
      user: {
        id: 'usr_1',
        email: 'ada@atlas.local',
        displayName: 'Ada Lovelace',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
      expiresAt: '2026-12-25T00:00:00.000Z',
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(session, 201));
    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000/',
      fetchImpl: mockFetch,
    });

    const result = await client.register({
      email: 'ada@atlas.local',
      password: 'strong-password-123',
      displayName: 'Ada Lovelace',
    });

    expect(result).toEqual(session);
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/auth/register',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({
          email: 'ada@atlas.local',
          password: 'strong-password-123',
          displayName: 'Ada Lovelace',
        }),
      }),
    );
  });

  it('signs in a user via POST /auth/login', async () => {
    const session = {
      sessionId: 'sess_login_1',
      user: {
        id: 'usr_1',
        email: 'ada@atlas.local',
        displayName: 'Ada Lovelace',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
      expiresAt: '2026-12-25T00:00:00.000Z',
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(session, 200));
    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const result = await client.login({
      email: 'ada@atlas.local',
      password: 'strong-password-123',
    });

    expect(result.sessionId).toBe('sess_login_1');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/auth/login',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
      }),
    );
  });

  it('lists workspaces via GET /workspaces', async () => {
    const workspaces = [
      {
        id: 'ws_1',
        name: 'Core Engineering',
        slug: 'core-engineering',
        role: 'OWNER',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ];

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(workspaces, 200));
    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const result = await client.listWorkspaces();

    expect(result).toEqual(workspaces);
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/workspaces',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
      }),
    );
  });

  it('rejects invalid client payloads before calling fetch', async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.register({
        email: 'not-an-email',
        password: 'short',
        displayName: '',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('normalizes 401/403 API errors and network failures via getApiErrorInfo', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ statusCode: 401, error: 'Unauthorized', message: 'Session expired' }, 401),
      )
      .mockResolvedValueOnce(
        jsonResponse({ statusCode: 403, error: 'Forbidden', message: 'Access denied' }, 403),
      )
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.me()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AtlasApiError);
      expect(getApiErrorInfo(error)).toEqual({
        message: 'Session expired',
        status: 401,
        code: 'Unauthorized',
        isUnauthenticated: true,
        isForbidden: false,
      });
      return true;
    });

    await expect(client.listMembers('ws_other')).rejects.toSatisfy((error: unknown) => {
      expect(getApiErrorInfo(error)).toEqual({
        message: 'Access denied',
        status: 403,
        code: 'Forbidden',
        isUnauthenticated: false,
        isForbidden: true,
      });
      return true;
    });

    await expect(client.listWorkspaces()).rejects.toSatisfy((error: unknown) => {
      expect(getApiErrorInfo(error)).toEqual({
        message: 'Unable to reach ATLAS API. Verify the API server is running and try again.',
        isUnauthenticated: false,
        isForbidden: false,
      });
      return true;
    });
  });

  it('calls all Phase 3 GitHub endpoints with validated payloads and responses', async () => {
    const now = '2026-12-18T00:00:00.000Z';
    const integration = {
      id: 'int_1',
      workspaceId: 'ws_1',
      provider: 'GITHUB' as const,
      providerAccountId: '1001',
      providerLogin: 'octocat',
      status: 'ACTIVE' as const,
      scopes: ['read:user'],
      connectedByUserId: 'usr_1',
      disconnectedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const installation = {
      id: 'inst_db_1',
      workspaceId: 'ws_1',
      integrationId: 'int_1',
      installationId: '998877',
      accountLogin: 'acme',
      accountType: 'Organization',
      targetId: '42',
      permissions: { contents: 'read' },
      status: 'ACTIVE' as const,
      suspendedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const statusPayload = {
      connected: true,
      integration,
      installations: [installation],
      selectedRepositoryCount: 1,
      totalRepositoryCount: 2,
    };
    const repo = {
      id: 'repo_1',
      workspaceId: 'ws_1',
      installationId: 'inst_db_1',
      githubRepoId: '555',
      owner: 'acme',
      name: 'atlas',
      fullName: 'acme/atlas',
      defaultBranch: 'main',
      isPrivate: true,
      selected: true,
      syncPolicyMode: 'manual' as const,
      scheduleCron: null,
      autoSyncOnWebhook: false,
      selectedByUserId: 'usr_1',
      selectedAt: now,
      deselectedAt: null,
      retentionDeleteAfter: null,
      lastKnownCommitSha: 'abc1234',
      lastIndexedCommitSha: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const policy = {
      id: 'pol_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      mode: 'webhook' as const,
      scheduleCron: null,
      autoSyncOnWebhook: true,
      updatedByUserId: 'usr_1',
      createdAt: now,
      updatedAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(statusPayload))
      .mockResolvedValueOnce(
        jsonResponse({
          authorizeUrl: 'https://github.com/login/oauth/authorize?client_id=cid&state=st',
          state: 'st',
          expiresAt: now,
        }),
      )
      .mockResolvedValueOnce(jsonResponse(integration))
      .mockResolvedValueOnce(jsonResponse(installation))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [repo],
          page: 2,
          perPage: 10,
          total: 1,
          totalPages: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ...repo, selected: false }))
      .mockResolvedValueOnce(jsonResponse(policy))
      .mockResolvedValueOnce(
        jsonResponse({
          connected: false,
          integration: { ...integration, status: 'DISCONNECTED', disconnectedAt: now },
          installations: [{ ...installation, status: 'DISCONNECTED' }],
          selectedRepositoryCount: 0,
          totalRepositoryCount: 2,
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const status = await client.getGithubStatus('ws_1');
    expect(status.connected).toBe(true);
    expect(status.installations).toHaveLength(1);

    const oauthStart = await client.startGithubOAuth('ws_1', {
      redirectUri: 'http://localhost:3000/workspaces/ws_1/github',
    });
    expect(oauthStart.state).toBe('st');

    const completed = await client.completeGithubOAuth('ws_1', {
      code: 'gh_code_123',
      state: 'st',
      redirectUri: 'http://localhost:3000/workspaces/ws_1/github',
    });
    expect(completed.providerLogin).toBe('octocat');

    const linked = await client.linkGithubInstallation('ws_1', {
      installationId: '998877',
    });
    expect(linked.accountLogin).toBe('acme');

    const repos = await client.listGithubRepositories('ws_1', {
      page: 2,
      perPage: 10,
      selectedOnly: true,
      refresh: true,
      search: 'atlas',
      installationId: 'inst_db_1',
    });
    expect(repos.items).toHaveLength(1);
    expect(repos.page).toBe(2);

    const updatedSelection = await client.updateGithubRepositorySelection('ws_1', 'repo_1', {
      selected: false,
    });
    expect(updatedSelection.selected).toBe(false);

    const updatedPolicy = await client.updateGithubRepositorySyncPolicy('ws_1', 'repo_1', {
      mode: 'webhook',
      scheduleCron: null,
    });
    expect(updatedPolicy.autoSyncOnWebhook).toBe(true);

    const disconnected = await client.disconnectGithub('ws_1', {
      installationId: 'inst_db_1',
    });
    expect(disconnected.connected).toBe(false);

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
    }));
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/status',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/oauth/start',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/oauth/callback',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/installations',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/repositories?page=2&perPage=10&selectedOnly=true&refresh=true&search=atlas&installationId=inst_db_1',
        credentials: 'include',
      },
      {
        method: 'PATCH',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/repositories/repo_1/selection',
        credentials: 'include',
      },
      {
        method: 'PATCH',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/repositories/repo_1/sync-policy',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/github/disconnect',
        credentials: 'include',
      },
    ]);
  });

  it('rejects invalid GitHub inputs before calling fetch and rejects invalid API responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ connected: 'not-a-boolean' }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.getGithubStatus('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.startGithubOAuth('ws_1', { redirectUri: 'not-a-url' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.completeGithubOAuth('ws_1', { code: '', state: '' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.linkGithubInstallation('ws_1', { installationId: 'abc' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listGithubRepositories('ws_1', { perPage: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.updateGithubRepositorySelection('ws_1', '', { selected: true }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.updateGithubRepositorySyncPolicy('ws_1', 'repo_1', {
        mode: 'auto' as unknown as 'manual',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(client.getGithubStatus('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('calls all Phase 4 sync and job queue endpoints with validated payloads and responses', async () => {
    const now = '2026-12-18T16:00:00.000Z';
    const baseJob = {
      id: 'job_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      syncRunId: 'sync_1',
      jobType: 'REPO_SYNC' as const,
      status: 'QUEUED' as const,
      commitSha: 'abcdef1234567',
      branch: 'main',
      idempotencyKey: 'ws_1:repo_1:abcdef1234567:REPO_SYNC',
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
      logs: [
        {
          timestamp: now,
          level: 'info' as const,
          event: 'queued',
          message: 'Enqueued manual repository sync',
        },
      ],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    const syncRun = {
      id: 'sync_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      installationId: 'inst_1',
      trigger: 'MANUAL' as const,
      targetBranch: 'main',
      baseCommitSha: null,
      targetCommitSha: 'abcdef1234567',
      status: 'QUEUED' as const,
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
    };
    const metrics = {
      workspaceId: 'ws_1',
      queued: 1,
      processing: 2,
      paused: 1,
      completed: 5,
      failed: 1,
      cancelled: 0,
      retried: 2,
      oldestQueuedJobAgeMs: 12000,
      limits: {
        maxConcurrentRepoSyncs: 2,
        maxIndexingWorkers: 2,
        maxConcurrentAiJobs: 2,
        maxJobRetries: 3,
        jobTimeoutMs: 900000,
        maxConcurrentSyncPerWorkspace: 1,
        maxConcurrentIndexPerRepo: 1,
        maxQueueDepthGlobal: 100,
        maxQueueDepthPerWorkspace: 20,
        jobBackoffBaseMs: 5000,
        jobBackoffMaxMs: 300000,
        maxFileSizeBytes: 524288,
        maxFilesPerJob: 2000,
        maxTotalBytesPerJob: 52428800,
        retentionDaysAfterDeselect: 7,
      },
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ job: baseJob, syncRun, deduplicated: false }, 202))
      .mockResolvedValueOnce(jsonResponse({ items: [baseJob], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(metrics))
      .mockResolvedValueOnce(jsonResponse(baseJob))
      .mockResolvedValueOnce(jsonResponse({ ...baseJob, status: 'PAUSED', pauseRequested: true }))
      .mockResolvedValueOnce(
        jsonResponse({
          ...baseJob,
          status: 'QUEUED',
          pauseRequested: false,
          dispatchGeneration: 1,
          bullmqJobId: 'job_1:g1',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ...baseJob, status: 'CANCELLED', cancelRequested: true }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const triggered = await client.triggerRepositorySync('ws_1', 'repo_1', {
      branch: 'main',
      commitSha: 'abcdef1234567',
    });
    expect(triggered.deduplicated).toBe(false);
    expect(triggered.job.id).toBe('job_1');
    expect(triggered.syncRun.targetCommitSha).toBe('abcdef1234567');

    const listed = await client.listJobs('ws_1', {
      status: 'QUEUED',
      repositoryId: 'repo_1',
      limit: 25,
    });
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.logs).toHaveLength(1);

    const queueMetrics = await client.getQueueMetrics('ws_1');
    expect(queueMetrics.queued).toBe(1);
    expect(queueMetrics.oldestQueuedJobAgeMs).toBe(12000);

    const fetched = await client.getJob('ws_1', 'job_1');
    expect(fetched.id).toBe('job_1');

    const paused = await client.pauseJob('ws_1', 'job_1');
    expect(paused.status).toBe('PAUSED');

    const resumed = await client.resumeJob('ws_1', 'job_1');
    expect(resumed.dispatchGeneration).toBe(1);

    const cancelled = await client.cancelJob('ws_1', 'job_1');
    expect(cancelled.status).toBe('CANCELLED');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
    }));
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/repositories/repo_1/sync',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs?status=QUEUED&repositoryId=repo_1&limit=25',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs/metrics',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/pause',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/resume',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/cancel',
        credentials: 'include',
      },
    ]);
  });

  it('rejects invalid Phase 4 job inputs before calling fetch and rejects invalid API responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ workspaceId: 'ws_1', queued: 'bad' }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.triggerRepositorySync('   ', 'repo_1', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.triggerRepositorySync('ws_1', '   ', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.triggerRepositorySync('ws_1', 'repo_1', { commitSha: 'not-a-sha' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.listJobs('ws_1', { status: 'INVALID' as unknown as 'QUEUED' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listJobs('ws_1', { limit: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.getQueueMetrics('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.getJob('ws_1', '')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.pauseJob('ws_1', '   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.resumeJob('   ', 'job_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.cancelJob('ws_1', '')).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(client.getQueueMetrics('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listJobs('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('calls all Phase 5 Code Intelligence endpoints with validated payloads and responses', async () => {
    const now = '2026-12-18T17:15:00.000Z';
    const conversation = {
      id: 'conv_1',
      workspaceId: 'ws_1',
      userId: 'usr_1',
      repositoryId: 'repo_1',
      title: 'How does SessionGuard work?',
      createdAt: now,
      updatedAt: now,
    };
    const citation = {
      repository: 'acme/atlas',
      branch: 'main',
      commitSha: 'abcdef1234567',
      filePath: 'apps/api/src/auth/session.guard.ts',
      startLine: 10,
      endLine: 24,
      excerpt: 'export class SessionGuard implements CanActivate {',
    };
    const assistantMessage = {
      id: 'msg_2',
      conversationId: 'conv_1',
      workspaceId: 'ws_1',
      role: 'assistant' as const,
      content: 'SessionGuard validates cookies on incoming requests.',
      citations: [citation],
      insufficientContext: false,
      staleContextWarning:
        'Repository acme/atlas is indexed at abcdef1, behind latest known commit 1234567.',
      model: 'gpt-4.1-mini',
      indexVersion: 'v1',
      createdAt: now,
    };
    const askPayload = {
      conversation,
      message: assistantMessage,
      answer: assistantMessage.content,
      citations: [citation],
      insufficientContext: false,
      staleContextWarning: assistantMessage.staleContextWarning,
      retrievedChunkCount: 2,
    };
    const searchPayload = {
      query: 'SessionGuard',
      repositoryId: 'repo_1',
      hits: [
        {
          chunkId: 'chunk_1',
          repositoryId: 'repo_1',
          repository: 'acme/atlas',
          branch: 'main',
          commitSha: 'abcdef1234567',
          filePath: 'apps/api/src/auth/session.guard.ts',
          startLine: 10,
          endLine: 24,
          excerpt: 'export class SessionGuard implements CanActivate {',
          score: 0.94,
          symbols: ['SessionGuard'],
          matchSources: ['lexical' as const, 'structural' as const],
        },
      ],
      total: 1,
      staleContextWarning: null,
    };
    const listPayload = {
      items: [conversation],
      total: 1,
    };
    const detailPayload = {
      conversation,
      messages: [
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          workspaceId: 'ws_1',
          role: 'user' as const,
          content: 'How does SessionGuard work?',
          citations: [],
          insufficientContext: false,
          staleContextWarning: null,
          model: null,
          indexVersion: null,
          createdAt: now,
        },
        assistantMessage,
      ],
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(askPayload, 201))
      .mockResolvedValueOnce(jsonResponse(searchPayload))
      .mockResolvedValueOnce(jsonResponse(listPayload))
      .mockResolvedValueOnce(jsonResponse(detailPayload));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const asked = await client.askCodeQuestion('ws_1', {
      question: '  How does SessionGuard work?  ',
      repositoryId: 'repo_1',
      limit: 8,
    });
    expect(asked.answer).toBe(assistantMessage.content);
    expect(asked.citations).toHaveLength(1);
    expect(asked.staleContextWarning).toContain('acme/atlas');

    const searched = await client.searchCode('ws_1', {
      q: '  SessionGuard  ',
      repositoryId: 'repo_1',
      limit: 15,
    });
    expect(searched.total).toBe(1);
    expect(searched.hits[0]?.symbols).toEqual(['SessionGuard']);

    const conversations = await client.listConversations('ws_1');
    expect(conversations.total).toBe(1);
    expect(conversations.items[0]?.id).toBe('conv_1');

    const detail = await client.getConversation('ws_1', 'conv_1');
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]?.citations[0]?.filePath).toBe('apps/api/src/auth/session.guard.ts');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      body: init?.body,
    }));
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/ask',
        credentials: 'include',
        body: JSON.stringify({
          question: 'How does SessionGuard work?',
          repositoryId: 'repo_1',
          limit: 8,
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/search?q=SessionGuard&repositoryId=repo_1&limit=15',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/conversations',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/conversations/conv_1',
        credentials: 'include',
        body: undefined,
      },
    ]);
  });

  it('rejects invalid Phase 5 Code Intelligence inputs before fetch and rejects invalid responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          conversation: { id: '' },
          messages: [],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          query: 'test',
          repositoryId: null,
          hits: [
            {
              chunkId: 'c1',
              repositoryId: 'r1',
              repository: 'acme/atlas',
              branch: 'main',
              commitSha: 'abc1234',
              filePath: 'src/index.ts',
              startLine: 20,
              endLine: 10,
              excerpt: 'bad range',
              score: 0.5,
              symbols: [],
              matchSources: ['lexical'],
            },
          ],
          total: 1,
          staleContextWarning: null,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          conversation: { id: 'conv_1' },
          messages: [],
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.askCodeQuestion('   ', { question: 'Where is auth?' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.askCodeQuestion('ws_1', { question: '   ' })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.askCodeQuestion('ws_1', { question: 'Valid question', limit: 25 }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.searchCode('   ', { q: 'auth' })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.searchCode('ws_1', { q: '   ' })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.searchCode('ws_1', { q: 'auth', limit: 100 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listConversations('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.getConversation('   ', 'conv_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.getConversation('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(
      client.askCodeQuestion('ws_1', { question: 'Where is auth?' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.searchCode('ws_1', { q: 'test' })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listConversations('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.getConversation('ws_1', 'conv_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('calls all Phase 6 Bug Intelligence endpoints with validated payloads and responses', async () => {
    const now = '2026-12-18T18:30:00.000Z';
    const citation = {
      repository: 'acme/atlas',
      branch: 'main',
      commitSha: 'abcdef1234567',
      filePath: 'apps/api/src/auth/session.guard.ts',
      startLine: 10,
      endLine: 22,
      excerpt: 'if (!sessionToken) throw new UnauthorizedException();',
    };
    const evidenceItem = {
      kind: 'stack_frame' as const,
      summary: 'Null dereference at SessionGuard.canActivate',
      excerpt: 'TypeError: Cannot read properties of undefined (reading id)',
      citation,
    };
    const openReport = {
      id: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      createdByUserId: 'usr_1',
      title: 'SessionGuard throws 500 on malformed cookie',
      description: 'Auth middleware fails when cookie header is truncated',
      stackTrace: 'TypeError: Cannot read properties of undefined\n  at session.guard.ts:15',
      logs: '[ERROR] /workspaces failed 500',
      testFailureOutput: 'FAIL session.guard.spec.ts',
      metadata: { source: 'ci' },
      severity: 'high' as const,
      status: 'open' as const,
      baseCommitSha: 'abcdef1234567',
      observedEvidence: [],
      suggestedNextStep: null,
      insufficientContext: false,
      staleContextWarning: null,
      createdAt: now,
      updatedAt: now,
    };
    const analyzingReport = {
      ...openReport,
      status: 'analyzing' as const,
    };
    const analyzedReport = {
      ...openReport,
      status: 'analyzed' as const,
      observedEvidence: [evidenceItem],
      suggestedNextStep: 'Add null guard before reading session.userId in SessionGuard.',
    };
    const aiJob = {
      id: 'job_ai_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      syncRunId: null,
      jobType: 'AI_ANALYSIS' as const,
      status: 'QUEUED' as const,
      commitSha: 'abcdef1234567',
      branch: 'main',
      idempotencyKey: 'ws_1:bug:bug_1:analyze:latest:AI_ANALYSIS',
      dispatchGeneration: 0,
      bullmqJobId: 'job_ai_1:g0',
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
      logs: [
        {
          timestamp: now,
          level: 'info' as const,
          event: 'queued',
          message: 'Enqueued AI bug analysis job',
        },
      ],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    const finding = {
      id: 'find_1',
      bugReportId: 'bug_1',
      workspaceId: 'ws_1',
      rank: 1,
      title: 'Missing null guard on parsed session payload',
      hypothesis: 'SessionStore.findByToken can return null when expired before cookie cleanup.',
      confidence: 0.84,
      supportingEvidence: ['Stack frame points to session.guard.ts:15'],
      contradictingEvidence: ['Other routes check req.auth before access'],
      verificationStep: 'Run vitest session.guard.spec.ts with expired cookie fixture.',
      citations: [citation],
      createdAt: now,
    };
    const patchPreview = {
      id: 'patch_1',
      bugReportId: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      baseCommitSha: 'abcdef1234567',
      targetBranch: 'main',
      title: 'Guard missing session in SessionGuard',
      summary: 'Return UnauthorizedException when session lookup yields null.',
      unifiedDiff:
        '--- a/apps/api/src/auth/session.guard.ts\n+++ b/apps/api/src/auth/session.guard.ts\n@@ -12,3 +12,6 @@\n+if (!session) throw new UnauthorizedException();',
      affectedFiles: ['apps/api/src/auth/session.guard.ts'],
      status: 'preview' as const,
      verificationStatus: 'not_run' as const,
      verificationNotes: 'Tests were not executed automatically in P0.',
      reviewedByUserId: null,
      reviewedAt: null,
      reviewComment: null,
      supersededById: null,
      createdAt: now,
      updatedAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(openReport, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [analyzedReport], total: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          report: analyzedReport,
          findings: [finding],
          patchProposals: [patchPreview],
          latestJob: { ...aiJob, status: 'COMPLETED' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ report: analyzingReport, job: aiJob, deduplicated: false }, 202),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...patchPreview,
          status: 'approved',
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Looks safe for local verification',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...patchPreview,
          status: 'rejected',
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Needs broader token check',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            patch: { ...patchPreview, status: 'stale' },
            job: {
              ...aiJob,
              id: 'job_ai_2',
              idempotencyKey: 'ws_1:bug:bug_1:regenerate:patch_1:AI_ANALYSIS',
            },
            deduplicated: false,
          },
          202,
        ),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const created = await client.createBugReport('ws_1', {
      title: '  SessionGuard throws 500 on malformed cookie  ',
      repositoryId: 'repo_1',
      severity: 'high',
      description: 'Auth middleware fails when cookie header is truncated',
      stackTrace: 'TypeError: Cannot read properties of undefined\n  at session.guard.ts:15',
      logs: '[ERROR] /workspaces failed 500',
      testFailureOutput: 'FAIL session.guard.spec.ts',
    });
    expect(created.id).toBe('bug_1');
    expect(created.status).toBe('open');

    const listed = await client.listBugReports('ws_1', {
      status: 'analyzed',
      severity: 'high',
      repositoryId: 'repo_1',
      limit: 25,
    });
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.id).toBe('bug_1');

    const detail = await client.getBugReport('ws_1', 'bug_1');
    expect(detail.findings).toHaveLength(1);
    expect(detail.patchProposals[0]?.verificationStatus).toBe('not_run');

    const analyzed = await client.analyzeBugReport('ws_1', 'bug_1');
    expect(analyzed.report.status).toBe('analyzing');
    expect(analyzed.job.jobType).toBe('AI_ANALYSIS');
    expect(analyzed.deduplicated).toBe(false);

    const approved = await client.approvePatchProposal('ws_1', 'patch_1', {
      comment: '  Looks safe for local verification  ',
    });
    expect(approved.status).toBe('approved');

    const rejected = await client.rejectPatchProposal('ws_1', 'patch_1', {
      comment: 'Needs broader token check',
    });
    expect(rejected.status).toBe('rejected');

    const regenerated = await client.regeneratePatchProposal('ws_1', 'patch_1');
    expect(regenerated.patch.status).toBe('stale');
    expect(regenerated.job.id).toBe('job_ai_2');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      body: init?.body,
    }));
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports',
        credentials: 'include',
        body: JSON.stringify({
          title: 'SessionGuard throws 500 on malformed cookie',
          repositoryId: 'repo_1',
          severity: 'high',
          description: 'Auth middleware fails when cookie header is truncated',
          stackTrace: 'TypeError: Cannot read properties of undefined\n  at session.guard.ts:15',
          logs: '[ERROR] /workspaces failed 500',
          testFailureOutput: 'FAIL session.guard.spec.ts',
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports?status=analyzed&severity=high&repositoryId=repo_1&limit=25',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports/bug_1',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports/bug_1/analyze',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/patches/patch_1/approve',
        credentials: 'include',
        body: JSON.stringify({ comment: 'Looks safe for local verification' }),
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/patches/patch_1/reject',
        credentials: 'include',
        body: JSON.stringify({ comment: 'Needs broader token check' }),
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/patches/patch_1/regenerate',
        credentials: 'include',
        body: undefined,
      },
    ]);
  });

  it('rejects invalid Phase 6 Bug Intelligence inputs before fetch and rejects invalid responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: '' }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ report: { id: 'bug_1' } }))
      .mockResolvedValueOnce(jsonResponse({ report: { id: 'bug_1' }, deduplicated: false }))
      .mockResolvedValueOnce(jsonResponse({ id: 'patch_1', status: 'invalid' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'patch_1', status: 'invalid' }))
      .mockResolvedValueOnce(jsonResponse({ patch: { id: 'patch_1' } }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.createBugReport('   ', { title: 'Crash', description: 'Null pointer' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createBugReport('ws_1', { title: '   ', description: 'Null pointer' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createBugReport('ws_1', { title: 'Missing signal' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listBugReports('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.listBugReports('ws_1', { status: 'invalid' as unknown as 'open' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listBugReports('ws_1', { limit: 200 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.getBugReport('   ', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.getBugReport('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.analyzeBugReport('   ', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.analyzeBugReport('ws_1', '')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.approvePatchProposal('   ', 'patch_1', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.approvePatchProposal('ws_1', '   ', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.approvePatchProposal('ws_1', 'patch_1', { comment: 'x'.repeat(2001) }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.rejectPatchProposal('ws_1', '', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.rejectPatchProposal('ws_1', 'patch_1', { comment: 'x'.repeat(2001) }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.regeneratePatchProposal('   ', 'patch_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.regeneratePatchProposal('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(
      client.createBugReport('ws_1', { title: 'Crash', description: 'Null pointer' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listBugReports('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.getBugReport('ws_1', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.analyzeBugReport('ws_1', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.approvePatchProposal('ws_1', 'patch_1', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.rejectPatchProposal('ws_1', 'patch_1', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.regeneratePatchProposal('ws_1', 'patch_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    expect(mockFetch).toHaveBeenCalledTimes(7);
  });

  it('calls all Phase 7 Google Drive endpoints with validated payloads and responses', async () => {
    const now = '2026-12-19T10:00:00.000Z';
    const driveIntegration = {
      id: 'drv_int_1',
      workspaceId: 'ws_1',
      provider: 'GOOGLE_DRIVE' as const,
      providerAccountId: 'goog_perm_1',
      providerLogin: 'ada@atlas.local',
      status: 'ACTIVE' as const,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      connectedByUserId: 'usr_1',
      disconnectedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const driveStatus = {
      connected: true,
      integration: driveIntegration,
      selectedItemCount: 1,
      totalItemCount: 2,
    };
    const browseItem = {
      externalFileId: 'gfile_1',
      parentExternalId: 'root',
      name: 'Runbook.md',
      mimeType: 'text/markdown',
      kind: 'FILE' as const,
      webViewLink: 'https://drive.google.com/file/d/gfile_1/view',
      modifiedTime: now,
      md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e',
      sizeBytes: 2048,
      selected: false,
      existingItemId: null,
      syncStatus: null,
    };
    const driveItem = {
      id: 'drv_item_1',
      workspaceId: 'ws_1',
      integrationId: 'drv_int_1',
      externalFileId: 'gfile_1',
      parentExternalId: 'root',
      name: 'Runbook.md',
      mimeType: 'text/markdown',
      kind: 'FILE' as const,
      sourceTag: 'document' as const,
      sourceType: 'GOOGLE_DRIVE_DOCUMENT' as const,
      webViewLink: 'https://drive.google.com/file/d/gfile_1/view',
      modifiedTime: now,
      md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e',
      sizeBytes: 2048,
      selected: true,
      selectedByUserId: 'usr_1',
      selectedAt: now,
      deselectedAt: null,
      syncStatus: 'PENDING' as const,
      contentHash: null,
      extractedTextPreview: null,
      errorMessage: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const driveJob = {
      id: 'job_drv_1',
      workspaceId: 'ws_1',
      repositoryId: null,
      syncRunId: null,
      driveItemId: 'drv_item_1',
      jobType: 'DRIVE_SYNC' as const,
      status: 'QUEUED' as const,
      commitSha: null,
      branch: null,
      idempotencyKey: 'ws_1:drive:drv_item_1:DRIVE_SYNC',
      dispatchGeneration: 0,
      bullmqJobId: 'job_drv_1:g0',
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
      logs: [],
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    const chunk = {
      id: 'chunk_drv_1',
      workspaceId: 'ws_1',
      driveItemId: 'drv_item_1',
      sourceTag: 'document' as const,
      sourceType: 'GOOGLE_DRIVE_DOCUMENT' as const,
      chunkIndex: 0,
      content: 'Redacted runbook section: API_KEY=[REDACTED]',
      contentHash: 'abc123def456',
      byteSize: 44,
      createdAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(driveStatus))
      .mockResolvedValueOnce(
        jsonResponse({
          authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=drv_state',
          state: 'drv_state',
          expiresAt: now,
        }),
      )
      .mockResolvedValueOnce(jsonResponse(driveIntegration))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [browseItem],
          nextPageToken: 'next_tok_2',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [driveItem],
          page: 1,
          perPage: 20,
          total: 1,
          totalPages: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse([driveItem], 201))
      .mockResolvedValueOnce(jsonResponse({ ...driveItem, selected: false, deselectedAt: now }))
      .mockResolvedValueOnce(
        jsonResponse({ item: driveItem, job: driveJob, deduplicated: false }, 202),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          item: { ...driveItem, syncStatus: 'INDEXED', lastSyncedAt: now },
          items: [chunk],
          total: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          connected: false,
          integration: { ...driveIntegration, status: 'DISCONNECTED', disconnectedAt: now },
          selectedItemCount: 0,
          totalItemCount: 1,
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const status = await client.getDriveStatus('ws_1');
    expect(status.connected).toBe(true);
    expect(status.integration?.provider).toBe('GOOGLE_DRIVE');

    const oauthStart = await client.startDriveOAuth('ws_1', {
      redirectUri: 'http://localhost:3000/workspaces/ws_1/drive',
    });
    expect(oauthStart.state).toBe('drv_state');

    const completed = await client.completeDriveOAuth('ws_1', {
      code: 'goog_code_1',
      state: 'drv_state',
      redirectUri: 'http://localhost:3000/workspaces/ws_1/drive',
    });
    expect(completed.providerLogin).toBe('ada@atlas.local');

    const browsed = await client.browseDriveFiles('ws_1', {
      folderId: 'folder_1',
      pageToken: 'tok_1',
      pageSize: 10,
      search: 'Runbook',
    });
    expect(browsed.nextPageToken).toBe('next_tok_2');
    expect(browsed.items[0]?.selected).toBe(false);

    const items = await client.listDriveItems('ws_1', {
      page: 1,
      perPage: 20,
      selectedOnly: true,
      search: 'Runbook',
    });
    expect(items.items[0]?.sourceTag).toBe('document');
    expect(items.items[0]?.sourceType).toBe('GOOGLE_DRIVE_DOCUMENT');

    const selected = await client.selectDriveItems('ws_1', {
      items: [
        {
          externalFileId: 'gfile_1',
          parentExternalId: 'root',
          name: 'Runbook.md',
          mimeType: 'text/markdown',
          kind: 'FILE',
          webViewLink: 'https://drive.google.com/file/d/gfile_1/view',
          modifiedTime: now,
          md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e',
          sizeBytes: 2048,
        },
      ],
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]?.sourceTag).toBe('document');

    const updatedSelection = await client.updateDriveItemSelection('ws_1', 'drv_item_1', {
      selected: false,
    });
    expect(updatedSelection.selected).toBe(false);

    const synced = await client.syncDriveItem('ws_1', 'drv_item_1');
    expect(synced.job.jobType).toBe('DRIVE_SYNC');
    expect(synced.deduplicated).toBe(false);

    const chunks = await client.listDriveItemChunks('ws_1', 'drv_item_1', { limit: 50 });
    expect(chunks.total).toBe(1);
    expect(chunks.items[0]?.sourceTag).toBe('document');
    expect(chunks.items[0]?.content).toContain('[REDACTED]');

    const disconnected = await client.disconnectDrive('ws_1');
    expect(disconnected.connected).toBe(false);
    expect(disconnected.selectedItemCount).toBe(0);

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
    }));
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/status',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/oauth/start',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/oauth/callback',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/browse?folderId=folder_1&pageToken=tok_1&pageSize=10&search=Runbook',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/items?page=1&perPage=20&selectedOnly=true&search=Runbook',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/items/select',
        credentials: 'include',
      },
      {
        method: 'PATCH',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/items/drv_item_1/selection',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/items/drv_item_1/sync',
        credentials: 'include',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/items/drv_item_1/chunks?limit=50',
        credentials: 'include',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/drive/disconnect',
        credentials: 'include',
      },
    ]);
  });

  it('rejects invalid Phase 7 Google Drive inputs before fetch and rejects invalid responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ connected: 'yes' }))
      .mockResolvedValueOnce(jsonResponse({ notAnArray: true }))
      .mockResolvedValueOnce(
        jsonResponse({
          item: { id: 'drv_item_1' },
          items: [{ id: 'c1', sourceTag: 'code' }],
          total: 1,
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.getDriveStatus('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.startDriveOAuth('ws_1', { redirectUri: 'not-a-url' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.completeDriveOAuth('ws_1', { code: '', state: '' })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.browseDriveFiles('ws_1', { pageSize: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listDriveItems('ws_1', { perPage: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.selectDriveItems('ws_1', { items: [] })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.updateDriveItemSelection('ws_1', '   ', { selected: true }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.syncDriveItem('   ', 'drv_item_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.syncDriveItem('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.listDriveItemChunks('ws_1', 'drv_item_1', { limit: 999 }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.disconnectDrive('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(client.getDriveStatus('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.selectDriveItems('ws_1', {
        items: [
          {
            externalFileId: 'gfile_1',
            name: 'Notes.txt',
            mimeType: 'text/plain',
            kind: 'FILE',
          },
        ],
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listDriveItemChunks('ws_1', 'drv_item_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('calls all Phase 8 Antigravity Handoff endpoints with validated payloads and responses', async () => {
    const now = '2026-12-19T12:00:00.000Z';
    const citation = {
      repository: 'acme/atlas',
      branch: 'main',
      commitSha: 'abcdef1234567',
      filePath: 'apps/api/src/auth/session.guard.ts',
      startLine: 10,
      endLine: 22,
      excerpt: 'if (!session) throw new UnauthorizedException();',
    };
    const bundleSummary = {
      id: 'bndl_1',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      repositoryId: 'repo_1',
      bugReportId: 'bug_1',
      createdByUserId: 'usr_1',
      bundleVersion: '1.0',
      taskId: 'ATLAS-HANDOFF-1',
      title: 'Fix SessionGuard null check',
      objective: 'Add defensive null guard for expired session records.',
      branch: 'main',
      baseCommitSha: 'abcdef1234567',
      constraints: [
        'Verify all edits against baseCommitSha before committing.',
        'Do NOT auto-apply changes; return unified diff + verification notes to ATLAS for human review.',
      ],
      status: 'exported' as const,
      createdAt: now,
      updatedAt: now,
    };
    const bundleJson = {
      bundleVersion: '1.0' as const,
      taskId: 'ATLAS-HANDOFF-1',
      workspaceId: 'ws_1',
      project: {
        id: 'proj_1',
        name: 'Atlas API',
        slug: 'atlas-api',
      },
      repository: {
        id: 'repo_1',
        fullName: 'acme/atlas',
        owner: 'acme',
        name: 'atlas',
      },
      branch: 'main',
      commitSha: 'abcdef1234567',
      objective: 'Add defensive null guard for expired session records.',
      bugReport: {
        bugReportId: 'bug_1',
        title: 'SessionGuard throws 500 on malformed cookie',
        severity: 'high' as const,
        status: 'analyzed' as const,
        baseCommitSha: 'abcdef1234567',
        insufficientContext: false,
        staleContextWarning: null,
        observedEvidence: [
          {
            kind: 'stack_frame' as const,
            summary: 'Null dereference in SessionGuard',
            excerpt: 'TypeError at session.guard.ts:15',
            citation,
          },
        ],
        hypotheses: [
          {
            rank: 1,
            title: 'Expired session returns null',
            hypothesis: 'Session lookup returns null without throwing UnauthorizedException.',
            confidence: 0.85,
            supportingEvidence: ['Stack frame points to session.guard.ts:15'],
            contradictingEvidence: [],
            verificationStep: 'Run session.guard.spec.ts',
            citations: [citation],
          },
        ],
        suggestedNextStep: 'Guard null session before reading userId.',
      },
      relevantFileSlices: [
        {
          filePath: 'apps/api/src/auth/session.guard.ts',
          startLine: 10,
          endLine: 22,
          contentHash: 'hash_1',
          excerpt: 'if (!session) throw new UnauthorizedException();',
        },
      ],
      documentReferences: [
        {
          driveItemId: 'drv_item_1',
          title: 'Auth Runbook.md',
          mimeType: 'text/markdown',
          sourceTag: 'document' as const,
          excerpt: 'Verify session expiry handling.',
        },
      ],
      constraints: bundleSummary.constraints,
      exportedAt: now,
    };
    const bundleMarkdown = '# ATLAS Antigravity Context Handoff\n\nTask: ATLAS-HANDOFF-1\n';
    const importReview = {
      id: 'imp_1',
      handoffBundleId: 'bndl_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      importedByUserId: 'usr_1',
      reportedBaseCommitSha: 'abcdef1234567',
      currentRepoCommitSha: 'abcdef1234567',
      isStaleCommit: false,
      summary: 'Added null guard and unit test coverage.',
      reportNotes: 'Verified locally against base commit.',
      unifiedDiff:
        '--- a/apps/api/src/auth/session.guard.ts\n+++ b/apps/api/src/auth/session.guard.ts\n@@ -12,3 +12,6 @@\n+if (!session) throw new UnauthorizedException();',
      affectedFiles: ['apps/api/src/auth/session.guard.ts'],
      status: 'preview' as const,
      verificationStatus: 'not_run' as const,
      importerReportedVerification: 'passed' as const,
      verificationNotes: 'pnpm --filter @atlas/api test passed',
      reviewedByUserId: null,
      reviewedAt: null,
      reviewComment: null,
      createdAt: now,
      updatedAt: now,
    };
    const bundleDetail = {
      bundle: bundleSummary,
      bundleJson,
      bundleMarkdown,
      importReviews: [],
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(bundleDetail, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [bundleSummary], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ...bundleDetail, importReviews: [importReview] }))
      .mockResolvedValueOnce(
        new Response(bundleMarkdown, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(importReview, 201))
      .mockResolvedValueOnce(
        jsonResponse({
          ...importReview,
          status: 'approved',
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Diff matches base SHA and tests pass',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...importReview,
          status: 'rejected',
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Missing edge case test',
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const exported = await client.exportHandoffBundle('ws_1', {
      taskId: '  ATLAS-HANDOFF-1  ',
      projectId: 'proj_1',
      repositoryId: 'repo_1',
      bugReportId: 'bug_1',
      title: '  Fix SessionGuard null check  ',
      objective: 'Add defensive null guard for expired session records.',
      query: 'SessionGuard',
      driveItemIds: ['drv_item_1'],
      maxFileSlices: 8,
    });
    expect(exported.bundle.taskId).toBe('ATLAS-HANDOFF-1');
    expect(exported.bundleJson.documentReferences[0]?.sourceTag).toBe('document');

    const listed = await client.listHandoffBundles('ws_1', {
      repositoryId: 'repo_1',
      status: 'exported',
      limit: 25,
    });
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.id).toBe('bndl_1');

    const detail = await client.getHandoffBundle('ws_1', 'bndl_1');
    expect(detail.importReviews).toHaveLength(1);

    const markdown = await client.downloadHandoffBundleMarkdown('ws_1', 'bndl_1');
    expect(markdown).toContain('ATLAS-HANDOFF-1');

    const imported = await client.importHandoffResult('ws_1', 'bndl_1', {
      baseCommitSha: 'abcdef1234567',
      summary: '  Added null guard and unit test coverage.  ',
      reportNotes: 'Verified locally against base commit.',
      unifiedDiff: importReview.unifiedDiff,
      reportedFiles: ['apps/api/src/auth/session.guard.ts'],
      verificationStatus: 'passed',
      verificationNotes: 'pnpm --filter @atlas/api test passed',
    });
    expect(imported.status).toBe('preview');
    expect(imported.isStaleCommit).toBe(false);

    const approved = await client.approveHandoffImport('ws_1', 'imp_1', {
      comment: '  Diff matches base SHA and tests pass  ',
    });
    expect(approved.status).toBe('approved');

    const rejected = await client.rejectHandoffImport('ws_1', 'imp_1', {
      comment: 'Missing edge case test',
    });
    expect(rejected.status).toBe('rejected');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      accept:
        init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)
          ? (init.headers as Record<string, string>).Accept
          : undefined,
    }));
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles',
        credentials: 'include',
        accept: 'application/json',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles?repositoryId=repo_1&status=exported&limit=25',
        credentials: 'include',
        accept: 'application/json',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles/bndl_1',
        credentials: 'include',
        accept: 'application/json',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles/bndl_1/export?format=markdown',
        credentials: 'include',
        accept: 'text/markdown',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles/bndl_1/import',
        credentials: 'include',
        accept: 'application/json',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/imports/imp_1/approve',
        credentials: 'include',
        accept: 'application/json',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/handoff/imports/imp_1/reject',
        credentials: 'include',
        accept: 'application/json',
      },
    ]);
  });

  it('rejects invalid Phase 8 Handoff inputs before fetch and rejects invalid responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ bundle: { id: '' } }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }))
      .mockResolvedValueOnce(
        new Response('   ', {
          status: 200,
          headers: { 'Content-Type': 'text/markdown' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: 'imp_1', status: 'invalid' }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.exportHandoffBundle('   ', {
        repositoryId: 'repo_1',
        title: 'Task',
        objective: 'Objective',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.exportHandoffBundle('ws_1', {
        repositoryId: 'repo_1',
        title: 'Task',
        objective: 'Objective',
        maxFileSlices: 50,
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listHandoffBundles('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listHandoffBundles('ws_1', { limit: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.getHandoffBundle('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.downloadHandoffBundleMarkdown('   ', 'bndl_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.downloadHandoffBundleMarkdown('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.importHandoffResult('ws_1', 'bndl_1', {
        baseCommitSha: 'not-a-sha',
        summary: 'Fix',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b',
        verificationStatus: 'not_run',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.importHandoffResult('ws_1', 'bndl_1', {
        baseCommitSha: 'abcdef1',
        summary: 'Fix',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b',
        reportedFiles: ['../etc/passwd'],
        verificationStatus: 'not_run',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.importHandoffResult('ws_1', 'bndl_1', {
        baseCommitSha: 'abcdef1',
        summary: 'Fix',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b',
        reportedFiles: ['C:\\Windows\\system32\\drivers\\etc\\hosts'],
        verificationStatus: 'not_run',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.importHandoffResult('ws_1', 'bndl_1', {
        baseCommitSha: 'abcdef1',
        summary: 'Fix',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b',
        reportedFiles: ['.git/config'],
        verificationStatus: 'not_run',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.approveHandoffImport('ws_1', '   ', { comment: 'ok' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.rejectHandoffImport('ws_1', 'imp_1', { comment: 'x'.repeat(2001) }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(
      client.exportHandoffBundle('ws_1', {
        repositoryId: 'repo_1',
        title: 'Task',
        objective: 'Objective',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listHandoffBundles('ws_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.downloadHandoffBundleMarkdown('ws_1', 'bndl_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.importHandoffResult('ws_1', 'bndl_1', {
        baseCommitSha: 'abcdef1',
        summary: 'Fix',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b',
        verificationStatus: 'not_run',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('calls all Phase 9 Local Agent endpoints with validated payloads and responses', async () => {
    const now = '2026-12-19T08:00:00.000Z';
    const expiresAt = '2026-12-19T08:05:00.000Z';
    const tokenExpiresAt = '2026-12-20T08:00:00.000Z';
    const pairing = {
      pairingId: 'pair_1',
      workspaceId: 'ws_1',
      deviceName: 'Win11-Workstation',
      capabilities: ['read' as const, 'file_write' as const, 'run_tests' as const],
      pairingCode: 'atlas_pair_secretcode1234',
      expiresAt,
      createdAt: now,
    };
    const device = {
      id: 'dev_1',
      workspaceId: 'ws_1',
      pairedByUserId: 'usr_1',
      deviceName: 'Win11-Workstation',
      platform: 'windows',
      agentVersion: '0.1.0',
      loopbackPort: 4765,
      status: 'ACTIVE' as const,
      tokenPrefix: 'atlas_dev_12',
      tokenExpiresAt,
      capabilities: ['read' as const, 'file_write' as const, 'run_tests' as const],
      lastSeenAt: now,
      revokedAt: null,
      revokedByUserId: null,
      createdAt: now,
      updatedAt: now,
    };
    const allowlistEntry = {
      id: 'allow_1',
      workspaceId: 'ws_1',
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      localPath: 'D:\\Code\\ATLAS',
      approvedByUserId: 'usr_1',
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const actionRequest = {
      id: 'act_1',
      workspaceId: 'ws_1',
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      allowlistId: 'allow_1',
      approvedRoot: 'D:\\Code\\ATLAS',
      requestedByUserId: 'usr_1',
      actionType: 'FILE_WRITE' as const,
      targetPath: 'apps/api/src/health.ts',
      previewTitle: 'Update health check response',
      previewDetail: 'Write updated status payload to apps/api/src/health.ts',
      previewSha256: 'a'.repeat(64),
      commandArgs: [],
      writeContent: 'export const status = "ok";\n',
      status: 'PENDING_CONSENT' as const,
      consentedByUserId: null,
      consentedAt: null,
      expiresAt,
      executedAt: null,
      executionExitCode: null,
      executionSummary: null,
      createdAt: now,
      updatedAt: now,
    };
    const decidedAction = {
      action: {
        ...actionRequest,
        status: 'APPROVED' as const,
        consentedByUserId: 'usr_1',
        consentedAt: now,
      },
      consentToken: 'atlas_consent_onetime_token',
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(pairing, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [device], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [allowlistEntry], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(allowlistEntry, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse(actionRequest, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [actionRequest], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(decidedAction))
      .mockResolvedValueOnce(
        jsonResponse({ ...device, status: 'REVOKED', revokedAt: now, revokedByUserId: 'usr_1' }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const createdPairing = await client.createLocalAgentPairing('ws_1', {
      deviceName: '  Win11-Workstation  ',
      capabilities: ['read', 'file_write', 'run_tests', 'read'],
    });
    expect(createdPairing.pairingCode).toBe('atlas_pair_secretcode1234');
    expect(createdPairing.capabilities).toEqual(['read', 'file_write', 'run_tests']);

    const devices = await client.listLocalDevices('ws_1');
    expect(devices.total).toBe(1);
    expect(devices.items[0]?.loopbackPort).toBe(4765);

    const allowlist = await client.listLocalAllowlist('ws_1', 'dev_1');
    expect(allowlist.items[0]?.localPath).toBe('D:\\Code\\ATLAS');

    const addedAllowlist = await client.addLocalAllowlistEntry('ws_1', 'dev_1', {
      repositoryId: 'repo_1',
      localPath: 'd:\\Code\\ATLAS\\',
    });
    expect(addedAllowlist.localPath).toBe('D:\\Code\\ATLAS');

    await expect(
      client.removeLocalAllowlistEntry('ws_1', 'dev_1', 'allow_1'),
    ).resolves.toBeUndefined();

    const requested = await client.requestLocalAction('ws_1', {
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      actionType: 'FILE_WRITE',
      targetPath: 'apps/api/src/health.ts',
      previewTitle: '  Update health check response  ',
      previewDetail: 'Write updated status payload to apps/api/src/health.ts',
      writeContent: 'export const status = "ok";\n',
    });
    expect(requested.status).toBe('PENDING_CONSENT');

    const listedActions = await client.listLocalActions('ws_1', {
      deviceId: 'dev_1',
      status: 'PENDING_CONSENT',
      limit: 20,
    });
    expect(listedActions.total).toBe(1);
    expect(listedActions.items[0]?.previewSha256).toHaveLength(64);

    const approved = await client.decideLocalAction('ws_1', 'act_1', {
      decision: 'approve',
      comment: '  Reviewed diff and target path  ',
    });
    expect(approved.action.status).toBe('APPROVED');
    expect(approved.consentToken).toBe('atlas_consent_onetime_token');

    const revoked = await client.revokeLocalDevice('ws_1', 'dev_1');
    expect(revoked.status).toBe('REVOKED');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      body: init?.body,
    }));
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/pairings',
        credentials: 'include',
        body: JSON.stringify({
          deviceName: 'Win11-Workstation',
          capabilities: ['read', 'file_write', 'run_tests'],
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices/dev_1/allowlist',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices/dev_1/allowlist',
        credentials: 'include',
        body: JSON.stringify({
          repositoryId: 'repo_1',
          localPath: 'D:\\Code\\ATLAS',
        }),
      },
      {
        method: 'DELETE',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices/dev_1/allowlist/allow_1',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/actions',
        credentials: 'include',
        body: JSON.stringify({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'apps/api/src/health.ts',
          previewTitle: 'Update health check response',
          previewDetail: 'Write updated status payload to apps/api/src/health.ts',
          commandArgs: [],
          writeContent: 'export const status = "ok";\n',
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/actions?deviceId=dev_1&status=PENDING_CONSENT&limit=20',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/actions/act_1/decide',
        credentials: 'include',
        body: JSON.stringify({
          decision: 'approve',
          comment: 'Reviewed diff and target path',
        }),
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices/dev_1/revoke',
        credentials: 'include',
        body: undefined,
      },
    ]);
  });

  it('rejects invalid Phase 9 Local Agent inputs before fetch and rejects invalid responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ pairingId: '' }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'dev_1', status: 'INVALID' }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: 'a1' }], total: 'bad' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'allow_1', localPath: '' }))
      .mockResolvedValueOnce(
        jsonResponse({ items: [{ id: 'act_1', status: 'UNKNOWN' }], total: 1 }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: 'act_1', status: 'INVALID' }))
      .mockResolvedValueOnce(jsonResponse({ action: { id: '' }, consentToken: null }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.createLocalAgentPairing('   ', { deviceName: 'Laptop', capabilities: ['read'] }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createLocalAgentPairing('ws_1', { deviceName: '   ', capabilities: ['read'] }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createLocalAgentPairing('ws_1', { deviceName: 'Laptop', capabilities: [] }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listLocalDevices('   ')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.revokeLocalDevice('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listLocalAllowlist('ws_1', '')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.addLocalAllowlistEntry('ws_1', 'dev_1', {
        repositoryId: 'repo_1',
        localPath: 'relative/path',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.addLocalAllowlistEntry('ws_1', 'dev_1', {
        repositoryId: 'repo_1',
        localPath: 'C:\\',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.addLocalAllowlistEntry('ws_1', 'dev_1', {
        repositoryId: 'repo_1',
        localPath: 'D:\\Code\\ATLAS\\.git',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.addLocalAllowlistEntry('ws_1', 'dev_1', {
        repositoryId: 'repo_1',
        localPath: '\\\\server\\share\\repo',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.removeLocalAllowlistEntry('ws_1', 'dev_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.listLocalActions('ws_1', {
        status: 'BOGUS' as unknown as 'PENDING_CONSENT',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listLocalActions('ws_1', { limit: 250 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.requestLocalAction('ws_1', {
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'FILE_WRITE',
        targetPath: 'apps/api/src/index.ts',
        previewTitle: 'Missing write content',
        previewDetail: 'Should fail validation',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.requestLocalAction('ws_1', {
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'RUN_TESTS',
        targetPath: '.',
        previewTitle: 'Invalid write content on RUN_TESTS',
        previewDetail: 'Should fail validation',
        writeContent: 'unexpected',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.requestLocalAction('ws_1', {
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'READ_FILE',
        targetPath: '../secrets.txt',
        previewTitle: 'Path traversal',
        previewDetail: 'Should fail validation',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.decideLocalAction('ws_1', '   ', { decision: 'approve' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.decideLocalAction('ws_1', 'act_1', {
        decision: 'execute' as unknown as 'approve',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(
      client.createLocalAgentPairing('ws_1', { deviceName: 'Laptop', capabilities: ['read'] }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listLocalDevices('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.revokeLocalDevice('ws_1', 'dev_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listLocalAllowlist('ws_1', 'dev_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.addLocalAllowlistEntry('ws_1', 'dev_1', {
        repositoryId: 'repo_1',
        localPath: '/home/dev/atlas',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listLocalActions('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.requestLocalAction('ws_1', {
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'GIT_STATUS',
        targetPath: '.',
        previewTitle: 'Check git status',
        previewDetail: 'Run git status inside repo root',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.decideLocalAction('ws_1', 'act_1', { decision: 'deny' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(mockFetch).toHaveBeenCalledTimes(8);
  });

  it('calls all P2 Virtual Lab API endpoints with validated payloads and responses', async () => {
    const now = '2026-12-20T09:00:00.000Z';
    const previewSha256 = 'b'.repeat(64);
    const kaliGuidance = {
      officialLinks: [
        {
          label: 'Official Kali Linux Downloads',
          url: 'https://www.kali.org/get-kali/',
          purpose: 'Obtain official Kali Linux images.',
        },
      ],
      checksumVerificationSteps: ['Verify SHA256SUMS after GPG verification.'],
      gpgSignatureVerificationSteps: ['Verify SHA256SUMS.gpg with archive-key.asc.'],
      securityNotice: 'ATLAS never hardcodes Kali ISO checksums.',
    };
    const plan = {
      id: 'vlp_1',
      workspaceId: 'ws_1',
      createdByUserId: 'usr_1',
      name: 'Kali Isolated Lab',
      vmName: 'kali-lab-01',
      guestOs: 'Debian_64',
      cpuCount: 2,
      memoryMb: 4096,
      diskGb: 40,
      networkMode: 'NAT' as const,
      status: 'DRAFT' as const,
      bridgedWarningAccepted: false,
      bridgedConfirmedByUserId: null,
      bridgedConfirmedAt: null,
      lastHypervisorCheckAt: null,
      notes: 'Default NAT isolation',
      createdAt: now,
      updatedAt: now,
    };
    const bridgedPlan = {
      ...plan,
      networkMode: 'BRIDGED' as const,
      bridgedWarningAccepted: true,
      bridgedConfirmedByUserId: 'usr_1',
      bridgedConfirmedAt: now,
    };
    const snapshot = {
      id: 'vls_1',
      workspaceId: 'ws_1',
      planId: 'vlp_1',
      snapshotName: 'pre-modify-baseline',
      description: 'Clean baseline snapshot',
      createdByUserId: 'usr_1',
      actionRequestId: null,
      createdAt: now,
    };
    const action = {
      id: 'vla_1',
      workspaceId: 'ws_1',
      planId: 'vlp_1',
      deviceId: 'dev_1',
      requestedByUserId: 'usr_1',
      actionType: 'CREATE_VM' as const,
      status: 'PENDING_CONSENT' as const,
      commandArgs: [
        'VBoxManage',
        'createvm',
        '--name',
        'kali-lab-01',
        '--ostype',
        'Debian_64',
        '--register',
      ],
      previewText: 'VBoxManage createvm --name kali-lab-01 --ostype Debian_64 --register',
      previewSha256,
      consentExpiresAt: now,
      decidedByUserId: null,
      decidedAt: null,
      decisionReason: null,
      executedAt: null,
      exitCode: null,
      stdout: null,
      stderr: null,
      errorMessage: null,
      snapshotId: null,
      createdAt: now,
      updatedAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(kaliGuidance))
      .mockResolvedValueOnce(jsonResponse(plan, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [plan], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ plan, snapshots: [snapshot], actions: [action] }))
      .mockResolvedValueOnce(jsonResponse(bridgedPlan))
      .mockResolvedValueOnce(jsonResponse(snapshot, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [snapshot], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(action, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [action], total: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          action: {
            ...action,
            status: 'APPROVED',
            decidedByUserId: 'usr_1',
            decidedAt: now,
          },
          consentToken: 'atlas_vlc_onetime_secret',
        }),
      );

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const guidance = await client.getVirtualLabKaliGuidance('ws_1');
    expect(guidance.officialLinks[0]?.url).toBe('https://www.kali.org/get-kali/');

    const createdPlan = await client.createVirtualLabPlan('ws_1', {
      name: '  Kali Isolated Lab  ',
      vmName: 'kali-lab-01',
    });
    expect(createdPlan.networkMode).toBe('NAT');

    const plans = await client.listVirtualLabPlans('ws_1', { status: 'DRAFT', limit: 10 });
    expect(plans.total).toBe(1);

    const detail = await client.getVirtualLabPlan('ws_1', 'vlp_1');
    expect(detail.snapshots).toHaveLength(1);

    const confirmed = await client.confirmVirtualLabBridged('ws_1', 'vlp_1', {
      confirmBridged: true,
      acknowledgeWarning: true,
    });
    expect(confirmed.networkMode).toBe('BRIDGED');
    expect(confirmed.bridgedWarningAccepted).toBe(true);

    const createdSnap = await client.createVirtualLabSnapshot('ws_1', 'vlp_1', {
      snapshotName: 'pre-modify-baseline',
      description: 'Clean baseline snapshot',
    });
    expect(createdSnap.snapshotName).toBe('pre-modify-baseline');

    const snaps = await client.listVirtualLabSnapshots('ws_1', 'vlp_1');
    expect(snaps.total).toBe(1);

    const createdAction = await client.createVirtualLabAction('ws_1', {
      planId: 'vlp_1',
      deviceId: 'dev_1',
      actionType: 'CREATE_VM',
    });
    expect(createdAction.previewSha256).toBe(previewSha256);

    const actions = await client.listVirtualLabActions('ws_1', {
      planId: 'vlp_1',
      status: 'PENDING_CONSENT',
      limit: 25,
    });
    expect(actions.total).toBe(1);

    const decided = await client.decideVirtualLabAction('ws_1', 'vla_1', {
      decision: 'approve',
      reason: 'Verified VBoxManage createvm command args',
    });
    expect(decided.action.status).toBe('APPROVED');
    expect(decided.consentToken).toBe('atlas_vlc_onetime_secret');

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      body: init?.body,
    }));
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/kali-guidance',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans',
        credentials: 'include',
        body: JSON.stringify({
          name: 'Kali Isolated Lab',
          vmName: 'kali-lab-01',
          guestOs: 'Debian_64',
          cpuCount: 2,
          memoryMb: 4096,
          diskGb: 40,
          networkMode: 'NAT',
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans?status=DRAFT&limit=10',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans/vlp_1',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans/vlp_1/network/confirm-bridged',
        credentials: 'include',
        body: JSON.stringify({
          confirmBridged: true,
          acknowledgeWarning: true,
        }),
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans/vlp_1/snapshots',
        credentials: 'include',
        body: JSON.stringify({
          snapshotName: 'pre-modify-baseline',
          description: 'Clean baseline snapshot',
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans/vlp_1/snapshots',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/actions',
        credentials: 'include',
        body: JSON.stringify({
          planId: 'vlp_1',
          deviceId: 'dev_1',
          actionType: 'CREATE_VM',
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/actions?planId=vlp_1&status=PENDING_CONSENT&limit=25',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/actions/vla_1/decide',
        credentials: 'include',
        body: JSON.stringify({
          decision: 'approve',
          reason: 'Verified VBoxManage createvm command args',
        }),
      },
    ]);
  });

  it('rejects unsafe or invalid Virtual Lab inputs before fetch and validates responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ officialLinks: [] }))
      .mockResolvedValueOnce(jsonResponse({ id: '' }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(
      client.createVirtualLabPlan('ws_1', {
        name: 'Unsafe Bridged',
        vmName: 'kali-vm',
        networkMode: 'BRIDGED' as unknown as 'NAT',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createVirtualLabPlan('ws_1', {
        name: 'Flag Injection',
        vmName: '--nic1',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.confirmVirtualLabBridged('ws_1', 'vlp_1', {
        confirmBridged: false as unknown as true,
        acknowledgeWarning: true,
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createVirtualLabSnapshot('ws_1', 'vlp_1', {
        snapshotName: 'bad;rm -rf',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createVirtualLabAction('ws_1', {
        planId: 'vlp_1',
        deviceId: 'dev_1',
        actionType: 'CREATE_SNAPSHOT',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createVirtualLabAction('ws_1', {
        planId: 'vlp_1',
        deviceId: 'dev_1',
        actionType: 'MODIFY_VM',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(client.getVirtualLabKaliGuidance('ws_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.createVirtualLabPlan('ws_1', { name: 'Valid', vmName: 'kali-vm' }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('enforces loopback-only agent URLs and calls loopback Virtual Lab agent endpoints cleanly', async () => {
    expect(assertLoopbackAgentUrl('http://127.0.0.1:4765/')).toBe('http://127.0.0.1:4765');
    expect(assertLoopbackAgentUrl('http://localhost:4765')).toBe('http://localhost:4765');
    expect(assertLoopbackAgentUrl('http://[::1]:4765')).toBe('http://[::1]:4765');

    for (const badUrl of [
      '',
      'not-a-url',
      'https://127.0.0.1:4765',
      'http://0.0.0.0:4765',
      'http://192.168.1.25:4765',
      'http://evil.example:4765',
      'http://user:pass@127.0.0.1:4765',
      'http://127.0.0.1:4765/prefix',
      'http://127.0.0.1:4765?x=1',
      'http://127.0.0.1:4765#frag',
    ]) {
      expect(() => assertLoopbackAgentUrl(badUrl)).toThrow(LocalAgentVirtualLabError);
    }

    const digest = 'c'.repeat(64);
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          platform: 'win32',
          cpuCores: 8,
          totalMemoryMb: 16384,
          availableMemoryMb: 8192,
          freeDiskGb: 120.5,
          totalDiskGb: 512.0,
          hypervisor: {
            virtualBoxAvailable: false,
            vboxManagePath: null,
            vboxManageVersion: null,
            hyperVAvailable: false,
            hyperVStatus: 'Not installed or service unavailable',
          },
          warnings: [
            'VirtualBox (VBoxManage) is not available on PATH; ATLAS never installs hypervisors or modifies host OS automatically.',
          ],
          checkedAt: '2026-12-20T09:00:00Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          filePath: 'kali-linux-2026.1-installer-amd64.iso',
          sizeBytes: 4294967296,
          actualSha256: digest,
          expectedSha256: digest,
          matches: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          actionId: 'vla_1',
          planId: 'vlp_1',
          vmName: 'kali-lab-01',
          actionType: 'CREATE_VM',
          networkMode: 'NAT',
          exitCode: 0,
          stdout: 'Virtual machine "kali-lab-01" is created and registered.',
          stderr: '',
          previewSha256: digest,
          reportSynced: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'service_unavailable',
            message:
              'VBoxManage not available on this host; ATLAS never installs hypervisors automatically',
          },
          503,
        ),
      );

    const agentClient = createVirtualLabAgentClient({
      agentBaseUrl: 'http://127.0.0.1:4765',
      deviceToken: 'atlas_dev_secret1234',
      fetchImpl: mockFetch,
    });

    const hostResources = await agentClient.checkHostResources({});
    expect(hostResources.cpuCores).toBe(8);
    expect(hostResources.hypervisor.virtualBoxAvailable).toBe(false);

    const verifiedSha = await agentClient.verifySha256({
      filePath: 'kali-linux-2026.1-installer-amd64.iso',
      expectedSha256: digest.toUpperCase(),
    });
    expect(verifiedSha.matches).toBe(true);

    const executed = await agentClient.executeVirtualLabAction({
      actionId: 'vla_1',
      consentToken: 'atlas_vlc_secret',
      planId: 'vlp_1',
      vmName: 'kali-lab-01',
      networkMode: 'NAT',
      actionType: 'CREATE_VM',
      commandArgs: [
        'VBoxManage',
        'createvm',
        '--name',
        'kali-lab-01',
        '--ostype',
        'Debian_64',
        '--register',
      ],
      previewSha256: digest,
    });
    expect(executed.exitCode).toBe(0);
    expect(executed.reportSynced).toBe(true);

    await expect(
      agentClient.executeVirtualLabAction({
        actionId: 'vla_2',
        consentToken: 'atlas_vlc_secret2',
        planId: 'vlp_1',
        vmName: 'kali-lab-01',
        networkMode: 'NAT',
        actionType: 'START_VM',
        commandArgs: ['VBoxManage', 'startvm', 'kali-lab-01', '--type', 'headless'],
        previewSha256: digest,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LocalAgentVirtualLabError);
      const err = error as LocalAgentVirtualLabError;
      expect(err.status).toBe(503);
      expect(err.message).toContain('VBoxManage not available');
      return true;
    });

    const firstInit = mockFetch.mock.calls[0]?.[1];
    expect((firstInit?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer atlas_dev_secret1234',
    );
  });

  it('calls all Phase 10b collaboration endpoints with validated payloads and responses', async () => {
    const now = '2026-12-21T01:00:00.000Z';
    const presenceResponse = {
      items: [
        {
          userId: 'usr_1',
          displayName: 'Ada Lovelace',
          email: 'ada@atlas.local',
          role: 'OWNER' as const,
          status: 'online' as const,
          activeTargetType: 'bug_report' as const,
          activeTargetId: 'bug_1',
          lastSeenAt: now,
        },
      ],
      total: 1,
    };
    const commentItem = {
      id: 'cmt_1',
      workspaceId: 'ws_1',
      targetType: 'bug_report' as const,
      bugReportId: 'bug_1',
      patchProposalId: null,
      parentCommentId: null,
      author: {
        userId: 'usr_1',
        displayName: 'Ada Lovelace',
        email: 'ada@atlas.local',
      },
      body: 'Investigating @bob on SessionGuard',
      mentionedUserIds: ['usr_2'],
      createdAt: now,
      updatedAt: now,
    };
    const commentsResponse = {
      items: [commentItem],
      total: 1,
    };
    const notificationsResponse = {
      items: [
        {
          id: 'notif_1',
          workspaceId: 'ws_1',
          recipientUserId: 'usr_2',
          actorUserId: 'usr_1',
          type: 'comment_mention' as const,
          title: 'Ada Lovelace mentioned you',
          body: 'Investigating @bob on SessionGuard',
          resourceType: 'bug_report' as const,
          resourceId: 'bug_1',
          commentId: 'cmt_1',
          readAt: null,
          createdAt: now,
        },
      ],
      total: 1,
      unreadCount: 1,
    };
    const markReadResponse = {
      updatedCount: 1,
      unreadCount: 0,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(presenceResponse))
      .mockResolvedValueOnce(jsonResponse(commentsResponse))
      .mockResolvedValueOnce(jsonResponse(commentItem, 201))
      .mockResolvedValueOnce(jsonResponse(notificationsResponse))
      .mockResolvedValueOnce(jsonResponse(markReadResponse));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const presence = await client.getWorkspacePresence('ws_1');
    expect(presence.total).toBe(1);
    expect(presence.items[0]?.userId).toBe('usr_1');

    const comments = await client.listCollaborationComments('ws_1', {
      targetType: 'bug_report',
      targetId: 'bug_1',
      limit: 25,
    });
    expect(comments.items).toHaveLength(1);
    expect(comments.items[0]?.id).toBe('cmt_1');

    const createdComment = await client.createCollaborationComment('ws_1', {
      targetType: 'bug_report',
      targetId: 'bug_1',
      body: '  Investigating @bob on SessionGuard  ',
      mentionedUserIds: ['usr_2'],
    });
    expect(createdComment.id).toBe('cmt_1');
    expect(createdComment.mentionedUserIds).toEqual(['usr_2']);

    const notifications = await client.listNotifications('ws_1', {
      unreadOnly: true,
      limit: 20,
    });
    expect(notifications.unreadCount).toBe(1);
    expect(notifications.items[0]?.id).toBe('notif_1');

    const marked = await client.markNotificationsRead('ws_1', {
      notificationIds: ['notif_1'],
    });
    expect(marked.updatedCount).toBe(1);
    expect(marked.unreadCount).toBe(0);

    const calls = mockFetch.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      credentials: init?.credentials,
      body: init?.body,
    }));
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/collaboration/presence',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/collaboration/comments?targetType=bug_report&targetId=bug_1&limit=25',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/collaboration/comments',
        credentials: 'include',
        body: JSON.stringify({
          targetType: 'bug_report',
          targetId: 'bug_1',
          body: 'Investigating @bob on SessionGuard',
          mentionedUserIds: ['usr_2'],
        }),
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/collaboration/notifications?unreadOnly=true&limit=20',
        credentials: 'include',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/workspaces/ws_1/collaboration/notifications/read',
        credentials: 'include',
        body: JSON.stringify({
          notificationIds: ['notif_1'],
        }),
      },
    ]);
  });

  it('rejects invalid collaboration inputs before calling fetch and validates collaboration responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [{ userId: '' }], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ id: '' }))
      .mockResolvedValueOnce(jsonResponse({ items: [], total: 'bad', unreadCount: 0 }))
      .mockResolvedValueOnce(jsonResponse({ updatedCount: -1, unreadCount: 0 }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.getWorkspacePresence('   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.listCollaborationComments('ws_1', {
        targetType: 'invalid' as unknown as 'bug_report',
        targetId: 'bug_1',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.listCollaborationComments('ws_1', {
        targetType: 'bug_report',
        targetId: '   ',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createCollaborationComment('ws_1', {
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: '   ',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createCollaborationComment('ws_1', {
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'bad\0null',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listNotifications('ws_1', { limit: 500 })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.markNotificationsRead('ws_1', {})).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.markNotificationsRead('ws_1', { markAll: false })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );

    expect(mockFetch).not.toHaveBeenCalled();

    await expect(client.getWorkspacePresence('ws_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(
      client.listCollaborationComments('ws_1', {
        targetType: 'bug_report',
        targetId: 'bug_1',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(
      client.createCollaborationComment('ws_1', {
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'Valid comment body',
      }),
    ).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.listNotifications('ws_1')).rejects.toBeInstanceOf(WorkspaceValidationError);
    await expect(client.markNotificationsRead('ws_1', { markAll: true })).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('calls listBugReportTraces and validates stageTraces on BugReportDetail', async () => {
    const now = '2026-12-21T03:00:00.000Z';
    const trace1 = {
      id: 'trace_1',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      indexingJobId: 'job_ai_1',
      runId: 'run_1',
      stageOrder: 1,
      stageName: 'planner' as const,
      status: 'completed' as const,
      model: 'gpt-4.1-mini',
      promptTokens: 120,
      completionTokens: 80,
      durationMs: 240,
      inputSummary: { title: 'SessionGuard throws 500' },
      outputSummary: { focusAreas: ['SessionGuard'] },
      validationWarnings: [],
      createdAt: now,
    };
    const trace2 = {
      id: 'trace_2',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      indexingJobId: 'job_ai_1',
      runId: 'run_1',
      stageOrder: 4,
      stageName: 'reviewer' as const,
      status: 'downgraded' as const,
      model: null,
      promptTokens: null,
      completionTokens: null,
      durationMs: 12,
      inputSummary: { candidateHypothesisCount: 1 },
      outputSummary: { downgradedHypothesisRanks: [1] },
      validationWarnings: ['Hypothesis #1 had zero valid citations and was downgraded.'],
      createdAt: now,
    };

    const detailWithTraces = {
      report: {
        id: 'bug_1',
        workspaceId: 'ws_1',
        repositoryId: 'repo_1',
        createdByUserId: 'usr_1',
        title: 'SessionGuard throws 500',
        description: 'Fails on empty cookie',
        stackTrace: null,
        logs: null,
        testFailureOutput: null,
        metadata: null,
        severity: 'high' as const,
        status: 'analyzed' as const,
        baseCommitSha: 'abcdef1234567',
        observedEvidence: [],
        suggestedNextStep: 'Verify cookie parser',
        insufficientContext: false,
        staleContextWarning: null,
        createdAt: now,
        updatedAt: now,
      },
      findings: [],
      patchProposals: [],
      latestJob: null,
      stageTraces: [trace1, trace2],
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [trace1, trace2], total: 2 }))
      .mockResolvedValueOnce(jsonResponse(detailWithTraces))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: '' }], total: 1 }));

    const client = createWorkspaceClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const traces = await client.listBugReportTraces('ws_1', 'bug_1');
    expect(traces.total).toBe(2);
    expect(traces.items[0]?.stageName).toBe('planner');
    expect(traces.items[1]?.status).toBe('downgraded');

    const detail = await client.getBugReport('ws_1', 'bug_1');
    expect(detail.stageTraces).toHaveLength(2);
    expect(detail.stageTraces?.[1]?.validationWarnings).toHaveLength(1);

    await expect(client.listBugReportTraces('   ', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );
    await expect(client.listBugReportTraces('ws_1', '   ')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );

    await expect(client.listBugReportTraces('ws_1', 'bug_1')).rejects.toBeInstanceOf(
      WorkspaceValidationError,
    );

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports/bug_1/traces',
    );
    expect(mockFetch.mock.calls[0]?.[1]?.credentials).toBe('include');
  });
});
