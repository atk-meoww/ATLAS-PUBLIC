import { describe, expect, it, vi } from 'vitest';
import { AtlasApiError, createAtlasApiClient } from './index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@atlas/api-client', () => {
  it('sends credentials: include, strips trailing slash, and encodes IDs', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        id: 'proj_1',
        workspaceId: 'ws/1',
        name: 'Core',
        slug: 'core',
        description: null,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      }),
    );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000///',
      fetchImpl: mockFetch,
    });

    const project = await client.getProject('ws/1', 'proj 1');

    expect(project.id).toBe('proj_1');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/workspaces/ws%2F1/projects/proj%201',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      }),
    );
  });

  it('calls auth endpoints and handles 204 logout response', async () => {
    const session = {
      sessionId: 'sess_1',
      user: {
        id: 'usr_1',
        email: 'dev@atlas.local',
        displayName: 'Atlas Dev',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
      expiresAt: '2026-12-25T00:00:00.000Z',
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(session, 201))
      .mockResolvedValueOnce(jsonResponse(session, 200))
      .mockResolvedValueOnce(jsonResponse(session, 200))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const registered = await client.register({
      email: 'dev@atlas.local',
      password: 'password123',
      displayName: 'Atlas Dev',
    });
    expect(registered.user.email).toBe('dev@atlas.local');

    const loggedIn = await client.login({
      email: 'dev@atlas.local',
      password: 'password123',
    });
    expect(loggedIn.sessionId).toBe('sess_1');

    const current = await client.me();
    expect(current.user.id).toBe('usr_1');

    await expect(client.logout()).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenNthCalledWith(
      4,
      'http://127.0.0.1:4000/auth/logout',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });

  it('covers workspace, member, project, and audit log endpoints', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse([]));
    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await client.listWorkspaces();
    await client.createWorkspace({ name: 'Platform' });
    await client.getWorkspace('ws_1');
    await client.updateWorkspace('ws_1', { name: 'Platform Core' });
    await client.listMembers('ws_1');
    await client.addMember('ws_1', { email: 'm@atlas.local', role: 'DEVELOPER' });
    await client.updateMemberRole('ws_1', 'mem_1', { role: 'ADMIN' });
    await client.removeMember('ws_1', 'mem_1');
    await client.listProjects('ws_1');
    await client.createProject('ws_1', { name: 'API', description: 'Backend' });
    await client.deleteProject('ws_1', 'proj_1');
    await client.listAuditLogs('ws_1', { limit: 25 });

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'GET http://127.0.0.1:4000/workspaces',
      'POST http://127.0.0.1:4000/workspaces',
      'GET http://127.0.0.1:4000/workspaces/ws_1',
      'PATCH http://127.0.0.1:4000/workspaces/ws_1',
      'GET http://127.0.0.1:4000/workspaces/ws_1/members',
      'POST http://127.0.0.1:4000/workspaces/ws_1/members',
      'PATCH http://127.0.0.1:4000/workspaces/ws_1/members/mem_1',
      'DELETE http://127.0.0.1:4000/workspaces/ws_1/members/mem_1',
      'GET http://127.0.0.1:4000/workspaces/ws_1/projects',
      'POST http://127.0.0.1:4000/workspaces/ws_1/projects',
      'DELETE http://127.0.0.1:4000/workspaces/ws_1/projects/proj_1',
      'GET http://127.0.0.1:4000/workspaces/ws_1/audit-logs?limit=25',
    ]);
  });

  it('throws AtlasApiError with status, code, and message on non-2xx responses', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          statusCode: 403,
          error: 'ForbiddenException',
          message: 'Workspace access denied',
        },
        403,
      ),
    );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    await expect(client.getWorkspace('ws_other')).rejects.toMatchObject({
      name: 'AtlasApiError',
      status: 403,
      code: 'ForbiddenException',
      message: 'Workspace access denied',
    } satisfies Partial<AtlasApiError>);
  });

  it('covers GitHub integration, installation, repository, and disconnect endpoints', async () => {
    const now = '2026-12-18T00:00:00.000Z';
    const statusPayload = {
      connected: true,
      integration: {
        id: 'int_1',
        workspaceId: 'ws_1',
        provider: 'GITHUB',
        providerAccountId: '1001',
        providerLogin: 'octocat',
        status: 'ACTIVE',
        scopes: ['read:user'],
        connectedByUserId: 'usr_1',
        disconnectedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      installations: [],
      selectedRepositoryCount: 1,
      totalRepositoryCount: 2,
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
      .mockResolvedValueOnce(jsonResponse(statusPayload.integration))
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'inst_db_1',
          workspaceId: 'ws_1',
          integrationId: 'int_1',
          installationId: '998877',
          accountLogin: 'acme',
          accountType: 'Organization',
          targetId: '42',
          permissions: { contents: 'read' },
          status: 'ACTIVE',
          suspendedAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [],
          page: 2,
          perPage: 10,
          total: 0,
          totalPages: 0,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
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
          syncPolicyMode: 'manual',
          scheduleCron: null,
          autoSyncOnWebhook: false,
          selectedByUserId: 'usr_1',
          selectedAt: now,
          deselectedAt: null,
          retentionDeleteAfter: null,
          lastKnownCommitSha: null,
          lastIndexedCommitSha: null,
          lastSyncedAt: null,
          createdAt: now,
          updatedAt: now,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'pol_1',
          workspaceId: 'ws_1',
          repositoryId: 'repo_1',
          mode: 'webhook',
          scheduleCron: null,
          autoSyncOnWebhook: true,
          updatedByUserId: 'usr_1',
          createdAt: now,
          updatedAt: now,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...statusPayload,
          connected: false,
        }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const status = await client.getGithubStatus('ws_1');
    expect(status.connected).toBe(true);

    const start = await client.startGithubOAuth('ws_1', {
      redirectUri: 'http://localhost:3000/workspaces/ws_1/github',
    });
    expect(start.state).toBe('st');

    const integration = await client.completeGithubOAuth('ws_1', {
      code: 'gh_code',
      state: 'st',
    });
    expect(integration.providerLogin).toBe('octocat');

    const installation = await client.linkGithubInstallation('ws_1', {
      installationId: '998877',
    });
    expect(installation.installationId).toBe('998877');

    const repos = await client.listGithubRepositories('ws_1', {
      page: 2,
      perPage: 10,
      selectedOnly: true,
      refresh: false,
      search: 'atlas',
      installationId: 'inst_db_1',
    });
    expect(repos.page).toBe(2);

    const selected = await client.updateGithubRepositorySelection('ws_1', 'repo_1', {
      selected: true,
    });
    expect(selected.selected).toBe(true);

    const policy = await client.updateGithubRepositorySyncPolicy('ws_1', 'repo_1', {
      mode: 'webhook',
      scheduleCron: null,
    });
    expect(policy.autoSyncOnWebhook).toBe(true);

    const disconnected = await client.disconnectGithub('ws_1', { installationId: 'inst_db_1' });
    expect(disconnected.connected).toBe(false);

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'GET http://127.0.0.1:4000/workspaces/ws_1/github/status',
      'POST http://127.0.0.1:4000/workspaces/ws_1/github/oauth/start',
      'POST http://127.0.0.1:4000/workspaces/ws_1/github/oauth/callback',
      'POST http://127.0.0.1:4000/workspaces/ws_1/github/installations',
      'GET http://127.0.0.1:4000/workspaces/ws_1/github/repositories?page=2&perPage=10&selectedOnly=true&refresh=false&search=atlas&installationId=inst_db_1',
      'PATCH http://127.0.0.1:4000/workspaces/ws_1/github/repositories/repo_1/selection',
      'PATCH http://127.0.0.1:4000/workspaces/ws_1/github/repositories/repo_1/sync-policy',
      'POST http://127.0.0.1:4000/workspaces/ws_1/github/disconnect',
    ]);
  });

  it('covers repository sync trigger, job listing, metrics, and pause/resume/cancel endpoints', async () => {
    const now = '2026-12-18T16:00:00.000Z';
    const baseJob = {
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
      logs: [],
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
    };

    const metrics = {
      workspaceId: 'ws_1',
      queued: 1,
      processing: 0,
      paused: 0,
      completed: 3,
      failed: 0,
      cancelled: 0,
      retried: 1,
      oldestQueuedJobAgeMs: 500,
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
          dispatchGeneration: 1,
          bullmqJobId: 'job_1:g1',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ...baseJob, status: 'CANCELLED', cancelRequested: true }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const triggered = await client.triggerRepositorySync('ws/1', 'repo 1', { branch: 'main' });
    expect(triggered.deduplicated).toBe(false);
    expect(triggered.job.id).toBe('job_1');

    const listed = await client.listJobs('ws_1', {
      status: 'QUEUED',
      repositoryId: 'repo_1',
      limit: 20,
    });
    expect(listed.total).toBe(1);

    const queueMetrics = await client.getQueueMetrics('ws_1');
    expect(queueMetrics.queued).toBe(1);

    const fetched = await client.getJob('ws_1', 'job 1');
    expect(fetched.id).toBe('job_1');

    const paused = await client.pauseJob('ws_1', 'job_1');
    expect(paused.status).toBe('PAUSED');

    const resumed = await client.resumeJob('ws_1', 'job_1');
    expect(resumed.dispatchGeneration).toBe(1);

    const cancelled = await client.cancelJob('ws_1', 'job_1');
    expect(cancelled.status).toBe('CANCELLED');

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/repositories/repo%201/sync',
      'GET http://127.0.0.1:4000/workspaces/ws_1/jobs?status=QUEUED&repositoryId=repo_1&limit=20',
      'GET http://127.0.0.1:4000/workspaces/ws_1/jobs/metrics',
      'GET http://127.0.0.1:4000/workspaces/ws_1/jobs/job%201',
      'POST http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/pause',
      'POST http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/resume',
      'POST http://127.0.0.1:4000/workspaces/ws_1/jobs/job_1/cancel',
    ]);
  });

  it('covers Code Intelligence ask, search, and conversation endpoints', async () => {
    const now = '2026-12-18T17:00:00.000Z';
    const conversation = {
      id: 'conv_1',
      workspaceId: 'ws_1',
      userId: 'usr_1',
      repositoryId: 'repo_1',
      title: 'How does auth guard work?',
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

    const message = {
      id: 'msg_1',
      conversationId: 'conv_1',
      workspaceId: 'ws_1',
      role: 'assistant' as const,
      content: 'SessionGuard validates the session cookie on protected routes.',
      citations: [citation],
      insufficientContext: false,
      staleContextWarning: null,
      model: 'gpt-4.1-mini',
      indexVersion: 'v1',
      createdAt: now,
    };

    const askPayload = {
      conversation,
      message,
      answer: message.content,
      citations: [citation],
      insufficientContext: false,
      staleContextWarning: null,
      retrievedChunkCount: 3,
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
          score: 0.92,
          symbols: ['SessionGuard'],
          matchSources: ['lexical' as const, 'structural' as const],
        },
      ],
      total: 1,
      staleContextWarning: null,
    };

    const listConversationsPayload = {
      items: [conversation],
      total: 1,
    };

    const conversationDetailPayload = {
      conversation,
      messages: [message],
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(askPayload, 201))
      .mockResolvedValueOnce(jsonResponse(searchPayload))
      .mockResolvedValueOnce(jsonResponse(searchPayload))
      .mockResolvedValueOnce(jsonResponse(listConversationsPayload))
      .mockResolvedValueOnce(jsonResponse(conversationDetailPayload));

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const asked = await client.askCodeQuestion('ws/1', {
      question: 'How does auth guard work?',
      repositoryId: 'repo_1',
      limit: 5,
    });
    expect(asked.answer).toBe(message.content);
    expect(asked.citations).toHaveLength(1);

    const searchedFiltered = await client.searchCode('ws_1', {
      q: 'SessionGuard',
      repositoryId: 'repo_1',
      limit: 15,
    });
    expect(searchedFiltered.total).toBe(1);

    const searchedMinimal = await client.searchCode('ws_1', {
      q: 'SessionGuard',
    });
    expect(searchedMinimal.hits[0]?.chunkId).toBe('chunk_1');

    const conversations = await client.listConversations('ws_1');
    expect(conversations.items[0]?.id).toBe('conv_1');

    const detail = await client.getConversation('ws/1', 'conv 1');
    expect(detail.messages).toHaveLength(1);

    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4000/workspaces/ws%2F1/code-intelligence/ask',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          question: 'How does auth guard work?',
          repositoryId: 'repo_1',
          limit: 5,
        }),
      }),
    );

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/code-intelligence/ask',
      'GET http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/search?q=SessionGuard&repositoryId=repo_1&limit=15',
      'GET http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/search?q=SessionGuard',
      'GET http://127.0.0.1:4000/workspaces/ws_1/code-intelligence/conversations',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/code-intelligence/conversations/conv%201',
    ]);
  });

  it('covers Bug Intelligence reports, async analyze (202), and patch review endpoints', async () => {
    const now = '2026-12-18T18:00:00.000Z';
    const baseReport = {
      id: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      createdByUserId: 'usr_1',
      title: 'Null pointer in session guard',
      description: 'Throws TypeError when cookie header is malformed',
      stackTrace: 'TypeError: Cannot read properties of undefined\n    at SessionGuard.canActivate',
      logs: null,
      testFailureOutput: null,
      metadata: null,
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
      logs: [],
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
      title: 'Missing null guard on parsed cookie payload',
      hypothesis: 'SessionGuard accesses cookie.token before checking undefined.',
      confidence: 0.88,
      supportingEvidence: ['Stack frame points to SessionGuard.canActivate'],
      contradictingEvidence: [],
      verificationStep: 'Run unit test with malformed cookie header.',
      citations: [
        {
          repository: 'acme/atlas',
          branch: 'main',
          commitSha: 'abcdef1234567',
          filePath: 'apps/api/src/auth/session.guard.ts',
          startLine: 15,
          endLine: 25,
          excerpt: 'const token = cookies.atlas_session;',
        },
      ],
      createdAt: now,
    };

    const patchPreview = {
      id: 'patch_1',
      bugReportId: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      baseCommitSha: 'abcdef1234567',
      targetBranch: 'main',
      title: 'Guard against missing cookies object',
      summary: 'Return false cleanly when cookies object is undefined.',
      unifiedDiff:
        '--- a/apps/api/src/auth/session.guard.ts\n+++ b/apps/api/src/auth/session.guard.ts\n@@ -15,1 +15,2 @@\n+if (!cookies) return false;\n const token = cookies.atlas_session;',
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

    const detailPayload = {
      report: { ...baseReport, status: 'analyzed' as const },
      findings: [finding],
      patchProposals: [patchPreview],
      latestJob: { ...aiJob, status: 'COMPLETED' as const },
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(baseReport, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [baseReport], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [baseReport], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(detailPayload))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            report: { ...baseReport, status: 'analyzing' as const },
            job: aiJob,
            deduplicated: false,
          },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...patchPreview,
          status: 'approved' as const,
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'LGTM',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...patchPreview,
          status: 'rejected' as const,
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Handle empty string too',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            patch: { ...patchPreview, status: 'stale' as const },
            job: {
              ...aiJob,
              id: 'job_ai_2',
              idempotencyKey: 'ws_1:bug:bug_1:regenerate:patch_1:AI_ANALYSIS',
              bullmqJobId: 'job_ai_2:g0',
            },
            deduplicated: false,
          },
          202,
        ),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const created = await client.createBugReport('ws/1', {
      title: 'Null pointer in session guard',
      repositoryId: 'repo_1',
      severity: 'high',
      description: 'Throws TypeError when cookie header is malformed',
    });
    expect(created.id).toBe('bug_1');

    const listedFiltered = await client.listBugReports('ws_1', {
      status: 'open',
      severity: 'high',
      repositoryId: 'repo_1',
      limit: 25,
    });
    expect(listedFiltered.total).toBe(1);

    const listedAll = await client.listBugReports('ws_1');
    expect(listedAll.items).toHaveLength(1);

    const detail = await client.getBugReport('ws/1', 'bug 1');
    expect(detail.findings).toHaveLength(1);
    expect(detail.patchProposals).toHaveLength(1);

    const analyzed = await client.analyzeBugReport('ws/1', 'bug 1');
    expect(analyzed.report.status).toBe('analyzing');
    expect(analyzed.job.jobType).toBe('AI_ANALYSIS');
    expect(analyzed.deduplicated).toBe(false);

    const approved = await client.approvePatchProposal('ws/1', 'patch 1', { comment: 'LGTM' });
    expect(approved.status).toBe('approved');
    expect(approved.reviewComment).toBe('LGTM');

    const rejected = await client.rejectPatchProposal('ws_1', 'patch_1', {
      comment: 'Handle empty string too',
    });
    expect(rejected.status).toBe('rejected');

    const regenerated = await client.regeneratePatchProposal('ws/1', 'patch 1');
    expect(regenerated.patch.status).toBe('stale');
    expect(regenerated.job.id).toBe('job_ai_2');
    expect(regenerated.deduplicated).toBe(false);

    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/reports',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Null pointer in session guard',
          repositoryId: 'repo_1',
          severity: 'high',
          description: 'Throws TypeError when cookie header is malformed',
        }),
      }),
    );

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/reports',
      'GET http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports?status=open&severity=high&repositoryId=repo_1&limit=25',
      'GET http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/reports',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/reports/bug%201',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/reports/bug%201/analyze',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/patches/patch%201/approve',
      'POST http://127.0.0.1:4000/workspaces/ws_1/bug-intelligence/patches/patch_1/reject',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/patches/patch%201/regenerate',
    ]);
  });

  it('covers Google Drive OAuth, browse, selection, sync, chunks, and disconnect endpoints', async () => {
    const now = '2026-12-19T00:00:00.000Z';
    const integration = {
      id: 'int_drv_1',
      workspaceId: 'ws_1',
      provider: 'GOOGLE_DRIVE' as const,
      providerAccountId: 'perm_123',
      providerLogin: 'docs@atlas.local',
      status: 'ACTIVE' as const,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      connectedByUserId: 'usr_1',
      disconnectedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const statusPayload = {
      connected: true,
      integration,
      selectedItemCount: 1,
      totalItemCount: 2,
    };
    const driveItem = {
      id: 'drv_1',
      workspaceId: 'ws_1',
      integrationId: integration.id,
      externalFileId: 'ext_1',
      parentExternalId: null,
      name: 'Runbook.md',
      mimeType: 'text/markdown',
      kind: 'FILE' as const,
      sourceTag: 'document' as const,
      sourceType: 'GOOGLE_DRIVE_DOCUMENT' as const,
      webViewLink: 'https://drive.google.com/file/d/ext_1/view',
      modifiedTime: now,
      md5Checksum: 'md5_1',
      sizeBytes: 512,
      selected: true,
      selectedByUserId: 'usr_1',
      selectedAt: now,
      deselectedAt: null,
      syncStatus: 'INDEXED' as const,
      contentHash: 'sha256_1',
      extractedTextPreview: 'Step 1: Verify logs',
      errorMessage: null,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const driveJob = {
      id: 'job_drv_1',
      workspaceId: 'ws_1',
      repositoryId: null,
      syncRunId: null,
      driveItemId: driveItem.id,
      jobType: 'DRIVE_SYNC' as const,
      status: 'QUEUED' as const,
      commitSha: null,
      branch: null,
      idempotencyKey: 'ws_1:drive:drv_1:DRIVE_SYNC',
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
      id: 'chk_1',
      workspaceId: 'ws_1',
      driveItemId: driveItem.id,
      sourceTag: 'document' as const,
      sourceType: 'GOOGLE_DRIVE_DOCUMENT' as const,
      chunkIndex: 0,
      content: 'Step 1: Verify logs',
      contentHash: 'sha256_c1',
      byteSize: 19,
      createdAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(statusPayload))
      .mockResolvedValueOnce(
        jsonResponse({
          authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=cid&state=st',
          state: 'st',
          expiresAt: now,
        }),
      )
      .mockResolvedValueOnce(jsonResponse(integration))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              externalFileId: 'ext_1',
              parentExternalId: null,
              name: 'Runbook.md',
              mimeType: 'text/markdown',
              kind: 'FILE',
              webViewLink: 'https://drive.google.com/file/d/ext_1/view',
              modifiedTime: now,
              md5Checksum: 'md5_1',
              sizeBytes: 512,
              selected: true,
              existingItemId: driveItem.id,
              syncStatus: 'INDEXED',
            },
          ],
          nextPageToken: 'tok_2',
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
      .mockResolvedValueOnce(jsonResponse([driveItem]))
      .mockResolvedValueOnce(jsonResponse({ ...driveItem, selected: false }))
      .mockResolvedValueOnce(
        jsonResponse({ item: driveItem, job: driveJob, deduplicated: false }, 202),
      )
      .mockResolvedValueOnce(jsonResponse({ item: driveItem, items: [chunk], total: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({ ...statusPayload, connected: false, selectedItemCount: 0 }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const status = await client.getDriveStatus('ws/1');
    expect(status.connected).toBe(true);

    const start = await client.startDriveOAuth('ws_1', {
      redirectUri: 'http://localhost:3000/workspaces/ws_1/drive',
    });
    expect(start.state).toBe('st');

    const completed = await client.completeDriveOAuth('ws_1', {
      code: '4/0code',
      state: 'st',
    });
    expect(completed.provider).toBe('GOOGLE_DRIVE');

    const browsed = await client.browseDriveFiles('ws_1', {
      folderId: 'fld_1',
      pageToken: 'tok_1',
      pageSize: 25,
      search: 'Runbook',
    });
    expect(browsed.nextPageToken).toBe('tok_2');

    const items = await client.listDriveItems('ws_1', {
      page: 1,
      perPage: 20,
      selectedOnly: true,
      search: 'Runbook',
    });
    expect(items.total).toBe(1);

    const selected = await client.selectDriveItems('ws_1', {
      items: [
        {
          externalFileId: 'ext_1',
          name: 'Runbook.md',
          mimeType: 'text/markdown',
          kind: 'FILE',
        },
      ],
    });
    expect(selected[0]?.sourceTag).toBe('document');

    const deselected = await client.updateDriveItemSelection('ws/1', 'drv 1', {
      selected: false,
    });
    expect(deselected.selected).toBe(false);

    const synced = await client.syncDriveItem('ws/1', 'drv 1');
    expect(synced.job.jobType).toBe('DRIVE_SYNC');

    const chunks = await client.listDriveItemChunks('ws/1', 'drv 1', { limit: 25 });
    expect(chunks.items[0]?.sourceTag).toBe('document');

    const disconnected = await client.disconnectDrive('ws/1');
    expect(disconnected.connected).toBe(false);

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/drive/status',
      'POST http://127.0.0.1:4000/workspaces/ws_1/drive/oauth/start',
      'POST http://127.0.0.1:4000/workspaces/ws_1/drive/oauth/callback',
      'GET http://127.0.0.1:4000/workspaces/ws_1/drive/browse?folderId=fld_1&pageToken=tok_1&pageSize=25&search=Runbook',
      'GET http://127.0.0.1:4000/workspaces/ws_1/drive/items?page=1&perPage=20&selectedOnly=true&search=Runbook',
      'POST http://127.0.0.1:4000/workspaces/ws_1/drive/items/select',
      'PATCH http://127.0.0.1:4000/workspaces/ws%2F1/drive/items/drv%201/selection',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/drive/items/drv%201/sync',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/drive/items/drv%201/chunks?limit=25',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/drive/disconnect',
    ]);
  });

  it('covers Antigravity Handoff export, list, detail, raw markdown download, import, and approve/reject endpoints', async () => {
    const now = '2026-12-19T01:00:00.000Z';
    const bundleSummary = {
      id: 'bnd_1',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      repositoryId: 'repo_1',
      bugReportId: 'bug_1',
      createdByUserId: 'usr_1',
      bundleVersion: '1.0',
      taskId: 'task_1',
      title: 'Fix cookie null dereference',
      objective: 'Guard null cookies object in SessionGuard',
      branch: 'main',
      baseCommitSha: 'abcdef1234567',
      constraints: ['Verify all edits against baseCommitSha before committing.'],
      status: 'exported' as const,
      createdAt: now,
      updatedAt: now,
    };
    const bundleJson = {
      bundleVersion: '1.0' as const,
      taskId: 'task_1',
      workspaceId: 'ws_1',
      project: { id: 'proj_1', name: 'Core', slug: 'core' },
      repository: { id: 'repo_1', fullName: 'acme/atlas', owner: 'acme', name: 'atlas' },
      branch: 'main',
      commitSha: 'abcdef1234567',
      objective: 'Guard null cookies object in SessionGuard',
      bugReport: null,
      relevantFileSlices: [],
      documentReferences: [],
      constraints: bundleSummary.constraints,
      exportedAt: now,
    };
    const bundleMarkdown = '# Antigravity Context Handoff Bundle\n\nTask: `task_1`';
    const bundleDetail = {
      bundle: bundleSummary,
      bundleJson,
      bundleMarkdown,
      importReviews: [],
    };
    const importReview = {
      id: 'hir_1',
      handoffBundleId: 'bnd_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      importedByUserId: 'usr_1',
      reportedBaseCommitSha: 'abcdef1234567',
      currentRepoCommitSha: 'abcdef1234567',
      isStaleCommit: false,
      summary: 'Added null guard for cookies',
      reportNotes: 'Local vitest passed',
      unifiedDiff:
        '--- a/apps/api/src/auth/session.guard.ts\n+++ b/apps/api/src/auth/session.guard.ts\n@@ -15,1 +15,2 @@\n+if (!cookies) return false;\n const token = cookies.atlas_session;',
      affectedFiles: ['apps/api/src/auth/session.guard.ts'],
      status: 'preview' as const,
      verificationStatus: 'not_run' as const,
      importerReportedVerification: 'passed' as const,
      verificationNotes: 'vitest passed',
      reviewedByUserId: null,
      reviewedAt: null,
      reviewComment: null,
      createdAt: now,
      updatedAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(bundleDetail, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [bundleSummary], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(bundleDetail))
      .mockResolvedValueOnce(
        new Response(bundleMarkdown, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            statusCode: 404,
            error: 'NotFoundException',
            message: 'Handoff bundle not found',
          },
          404,
        ),
      )
      .mockResolvedValueOnce(jsonResponse(importReview, 201))
      .mockResolvedValueOnce(
        jsonResponse({
          ...importReview,
          status: 'approved' as const,
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'LGTM',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...importReview,
          status: 'rejected' as const,
          reviewedByUserId: 'usr_1',
          reviewedAt: now,
          reviewComment: 'Needs rebase',
        }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const exported = await client.exportHandoffBundle('ws/1', {
      repositoryId: 'repo_1',
      title: 'Fix cookie null dereference',
      objective: 'Guard null cookies object in SessionGuard',
    });
    expect(exported.bundle.id).toBe('bnd_1');

    const listed = await client.listHandoffBundles('ws_1', {
      repositoryId: 'repo_1',
      status: 'exported',
      limit: 10,
    });
    expect(listed.total).toBe(1);

    const detail = await client.getHandoffBundle('ws/1', 'bnd 1');
    expect(detail.bundleJson.bundleVersion).toBe('1.0');

    const markdown = await client.downloadHandoffBundleMarkdown('ws/1', 'bnd 1');
    expect(markdown).toBe(bundleMarkdown);
    expect(typeof markdown).toBe('string');

    await expect(client.downloadHandoffBundleMarkdown('ws_1', 'missing')).rejects.toMatchObject({
      name: 'AtlasApiError',
      status: 404,
      code: 'NotFoundException',
      message: 'Handoff bundle not found',
    } satisfies Partial<AtlasApiError>);

    const imported = await client.importHandoffResult('ws/1', 'bnd 1', {
      baseCommitSha: 'abcdef1234567',
      summary: 'Added null guard for cookies',
      unifiedDiff: importReview.unifiedDiff,
      reportedFiles: ['apps/api/src/auth/session.guard.ts'],
      verificationStatus: 'passed',
    });
    expect(imported.status).toBe('preview');
    expect(imported.verificationStatus).toBe('not_run');
    expect(imported.importerReportedVerification).toBe('passed');

    const approved = await client.approveHandoffImport('ws/1', 'hir 1', { comment: 'LGTM' });
    expect(approved.status).toBe('approved');

    const rejected = await client.rejectHandoffImport('ws_1', 'hir_1', {
      comment: 'Needs rebase',
    });
    expect(rejected.status).toBe('rejected');

    expect(mockFetch).toHaveBeenNthCalledWith(
      4,
      'http://127.0.0.1:4000/workspaces/ws%2F1/handoff/bundles/bnd%201/export?format=markdown',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'text/markdown' },
      }),
    );

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/handoff/bundles',
      'GET http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles?repositoryId=repo_1&status=exported&limit=10',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/handoff/bundles/bnd%201',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/handoff/bundles/bnd%201/export?format=markdown',
      'GET http://127.0.0.1:4000/workspaces/ws_1/handoff/bundles/missing/export?format=markdown',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/handoff/bundles/bnd%201/import',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/handoff/imports/hir%201/approve',
      'POST http://127.0.0.1:4000/workspaces/ws_1/handoff/imports/hir_1/reject',
    ]);
  });

  it('covers Local Agent pairing, devices, revoke, allowlists, and action consent endpoints', async () => {
    const now = '2026-12-19T02:00:00.000Z';
    const pairing = {
      pairingId: 'pair_1',
      workspaceId: 'ws_1',
      deviceName: 'Win11-Dev',
      capabilities: ['read', 'file_write'] as const,
      pairingCode: 'atlas_pair_secret_1234',
      expiresAt: now,
      createdAt: now,
    };
    const device = {
      id: 'dev_1',
      workspaceId: 'ws_1',
      pairedByUserId: 'usr_1',
      deviceName: 'Win11-Dev',
      platform: 'windows',
      agentVersion: '0.1.0',
      loopbackPort: 4765,
      status: 'ACTIVE' as const,
      tokenPrefix: 'atlas_dev_1234',
      tokenExpiresAt: now,
      capabilities: ['read', 'file_write'] as const,
      lastSeenAt: now,
      revokedAt: null,
      revokedByUserId: null,
      createdAt: now,
      updatedAt: now,
    };
    const allowlistEntry = {
      id: 'alw_1',
      workspaceId: 'ws_1',
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      localPath: 'D:\\Code\\ATLAS',
      approvedByUserId: 'usr_1',
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const action = {
      id: 'act_1',
      workspaceId: 'ws_1',
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      allowlistId: 'alw_1',
      approvedRoot: 'D:\\Code\\ATLAS',
      requestedByUserId: 'usr_1',
      actionType: 'FILE_WRITE' as const,
      targetPath: 'src/index.ts',
      previewTitle: 'Update export',
      previewDetail: 'Add Local Agent export',
      previewSha256: 'a'.repeat(64),
      commandArgs: [],
      writeContent: 'export const ok = true;\n',
      status: 'PENDING_CONSENT' as const,
      consentedByUserId: null,
      consentedAt: null,
      expiresAt: now,
      executedAt: null,
      executionExitCode: null,
      executionSummary: null,
      createdAt: now,
      updatedAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(pairing, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [device], total: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          ...device,
          status: 'REVOKED' as const,
          revokedAt: now,
          revokedByUserId: 'usr_1',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [allowlistEntry], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(allowlistEntry, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ items: [action], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [action], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(action, 201))
      .mockResolvedValueOnce(
        jsonResponse({
          action: {
            ...action,
            status: 'APPROVED' as const,
            consentedByUserId: 'usr_1',
            consentedAt: now,
          },
          consentToken: 'atlas_consent_once_1234',
        }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const createdPairing = await client.createLocalAgentPairing('ws/1', {
      deviceName: 'Win11-Dev',
      capabilities: ['read', 'file_write'],
    });
    expect(createdPairing.pairingCode).toBe('atlas_pair_secret_1234');

    const devices = await client.listLocalDevices('ws_1');
    expect(devices.total).toBe(1);

    const revoked = await client.revokeLocalDevice('ws/1', 'dev 1');
    expect(revoked.status).toBe('REVOKED');

    const allowlists = await client.listLocalAllowlist('ws/1', 'dev 1');
    expect(allowlists.items[0]?.localPath).toBe('D:\\Code\\ATLAS');

    const addedAllowlist = await client.addLocalAllowlistEntry('ws/1', 'dev 1', {
      repositoryId: 'repo_1',
      localPath: 'D:\\Code\\ATLAS',
    });
    expect(addedAllowlist.id).toBe('alw_1');

    await expect(
      client.removeLocalAllowlistEntry('ws/1', 'dev 1', 'alw 1'),
    ).resolves.toBeUndefined();

    const filteredActions = await client.listLocalActions('ws_1', {
      deviceId: 'dev_1',
      status: 'PENDING_CONSENT',
      limit: 15,
    });
    expect(filteredActions.total).toBe(1);

    const allActions = await client.listLocalActions('ws_1');
    expect(allActions.items).toHaveLength(1);

    const requested = await client.requestLocalAction('ws/1', {
      deviceId: 'dev_1',
      repositoryId: 'repo_1',
      actionType: 'FILE_WRITE',
      targetPath: 'src/index.ts',
      previewTitle: 'Update export',
      previewDetail: 'Add Local Agent export',
      writeContent: 'export const ok = true;\n',
    });
    expect(requested.status).toBe('PENDING_CONSENT');
    expect(requested.allowlistId).toBe('alw_1');
    expect(requested.approvedRoot).toBe('D:\\Code\\ATLAS');

    const decided = await client.decideLocalAction('ws/1', 'act 1', {
      decision: 'approve',
      comment: 'Verified diff preview',
    });
    expect(decided.action.status).toBe('APPROVED');
    expect(decided.consentToken).toBe('atlas_consent_once_1234');

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/pairings',
      'GET http://127.0.0.1:4000/workspaces/ws_1/local-agent/devices',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/devices/dev%201/revoke',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/devices/dev%201/allowlist',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/devices/dev%201/allowlist',
      'DELETE http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/devices/dev%201/allowlist/alw%201',
      'GET http://127.0.0.1:4000/workspaces/ws_1/local-agent/actions?deviceId=dev_1&status=PENDING_CONSENT&limit=15',
      'GET http://127.0.0.1:4000/workspaces/ws_1/local-agent/actions',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/actions',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/local-agent/actions/act%201/decide',
    ]);
  });

  it('covers Virtual Lab guidance, VM plans, bridged confirmation, snapshots, and action consent endpoints', async () => {
    const now = '2026-12-20T00:00:00.000Z';
    const guidance = {
      officialLinks: [
        {
          label: 'Official Kali Downloads',
          url: 'https://www.kali.org/get-kali/',
          purpose: 'Official Kali installer and VM images',
        },
      ],
      checksumVerificationSteps: ['Download SHA256SUMS from official Kali mirror'],
      gpgSignatureVerificationSteps: ['Verify SHA256SUMS.gpg with archive-key.asc'],
      securityNotice: 'Verify checksums locally; never trust hardcoded checksums.',
    };
    const plan = {
      id: 'plan_1',
      workspaceId: 'ws_1',
      createdByUserId: 'usr_1',
      name: 'Kali Lab',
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
      notes: null,
      createdAt: now,
      updatedAt: now,
    };
    const snapshot = {
      id: 'snap_1',
      workspaceId: 'ws_1',
      planId: 'plan_1',
      snapshotName: 'baseline-01',
      description: 'Clean baseline',
      createdByUserId: 'usr_1',
      actionRequestId: null,
      createdAt: now,
    };
    const action = {
      id: 'vact_1',
      workspaceId: 'ws_1',
      planId: 'plan_1',
      deviceId: 'dev_1',
      requestedByUserId: 'usr_1',
      actionType: 'CREATE_VM' as const,
      status: 'PENDING_CONSENT' as const,
      commandArgs: ['createvm', '--name', 'kali-lab-01', '--ostype', 'Debian_64', '--register'],
      previewText: 'VBoxManage createvm --name kali-lab-01 --ostype Debian_64 --register',
      previewSha256: 'd'.repeat(64),
      consentExpiresAt: null,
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
      .mockResolvedValueOnce(jsonResponse(guidance))
      .mockResolvedValueOnce(jsonResponse({ items: [plan], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(plan, 201))
      .mockResolvedValueOnce(jsonResponse({ plan, snapshots: [snapshot], actions: [action] }))
      .mockResolvedValueOnce(
        jsonResponse({
          ...plan,
          networkMode: 'BRIDGED' as const,
          bridgedWarningAccepted: true,
          bridgedConfirmedByUserId: 'usr_1',
          bridgedConfirmedAt: now,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [snapshot], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(snapshot, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [action], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(action, 201))
      .mockResolvedValueOnce(
        jsonResponse({
          action: {
            ...action,
            status: 'APPROVED' as const,
            decidedByUserId: 'usr_1',
            decidedAt: now,
          },
          consentToken: 'atlas_vl_con_once_1234',
        }),
      );

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const fetchedGuidance = await client.getVirtualLabKaliGuidance('ws/1');
    expect(fetchedGuidance.officialLinks[0]?.url).toBe('https://www.kali.org/get-kali/');

    const listedPlans = await client.listVirtualLabPlans('ws_1', { status: 'DRAFT', limit: 10 });
    expect(listedPlans.total).toBe(1);

    const createdPlan = await client.createVirtualLabPlan('ws/1', {
      name: 'Kali Lab',
      vmName: 'kali-lab-01',
    });
    expect(createdPlan.networkMode).toBe('NAT');

    const detail = await client.getVirtualLabPlan('ws/1', 'plan 1');
    expect(detail.snapshots).toHaveLength(1);

    const bridgedPlan = await client.confirmVirtualLabBridged('ws/1', 'plan 1', {
      confirmBridged: true,
      acknowledgeWarning: true,
    });
    expect(bridgedPlan.networkMode).toBe('BRIDGED');
    expect(bridgedPlan.bridgedWarningAccepted).toBe(true);

    const snapshots = await client.listVirtualLabSnapshots('ws/1', 'plan 1');
    expect(snapshots.total).toBe(1);

    const createdSnapshot = await client.createVirtualLabSnapshot('ws/1', 'plan 1', {
      snapshotName: 'baseline-01',
      description: 'Clean baseline',
    });
    expect(createdSnapshot.snapshotName).toBe('baseline-01');

    const actions = await client.listVirtualLabActions('ws_1', {
      planId: 'plan_1',
      deviceId: 'dev_1',
      status: 'PENDING_CONSENT',
      limit: 20,
    });
    expect(actions.total).toBe(1);

    const createdAction = await client.createVirtualLabAction('ws/1', {
      planId: 'plan_1',
      deviceId: 'dev_1',
      actionType: 'CREATE_VM',
    });
    expect(createdAction.status).toBe('PENDING_CONSENT');

    const decidedAction = await client.decideVirtualLabAction('ws/1', 'vact 1', {
      decision: 'approve',
      reason: 'Verified preview',
    });
    expect(decidedAction.action.status).toBe('APPROVED');
    expect(decidedAction.consentToken).toBe('atlas_vl_con_once_1234');

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/kali-guidance',
      'GET http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/plans?status=DRAFT&limit=10',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/plans',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/plans/plan%201',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/plans/plan%201/network/confirm-bridged',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/plans/plan%201/snapshots',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/plans/plan%201/snapshots',
      'GET http://127.0.0.1:4000/workspaces/ws_1/virtual-lab/actions?planId=plan_1&deviceId=dev_1&status=PENDING_CONSENT&limit=20',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/actions',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/virtual-lab/actions/vact%201/decide',
    ]);
  });

  it('covers workspace collaboration presence, comments, and notifications endpoints', async () => {
    const now = '2026-12-21T00:00:00.000Z';
    const presenceEntry = {
      userId: 'usr_1',
      displayName: 'Alice Dev',
      email: 'alice@atlas.local',
      role: 'DEVELOPER' as const,
      status: 'online' as const,
      activeTargetType: 'bug_report' as const,
      activeTargetId: 'bug_1',
      lastSeenAt: now,
    };
    const comment = {
      id: 'cmt_1',
      workspaceId: 'ws_1',
      targetType: 'bug_report' as const,
      bugReportId: 'bug_1',
      patchProposalId: null,
      parentCommentId: null,
      author: {
        userId: 'usr_1',
        displayName: 'Alice Dev',
        email: 'alice@atlas.local',
      },
      body: 'Checking @bob on session guard',
      mentionedUserIds: ['usr_2'],
      createdAt: now,
      updatedAt: now,
    };
    const notification = {
      id: 'notif_1',
      workspaceId: 'ws_1',
      recipientUserId: 'usr_2',
      actorUserId: 'usr_1',
      type: 'comment_mention' as const,
      title: 'Alice Dev mentioned you',
      body: 'Checking @bob on session guard',
      resourceType: 'bug_report' as const,
      resourceId: 'bug_1',
      commentId: 'cmt_1',
      readAt: null,
      createdAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [presenceEntry], total: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [comment], total: 1 }))
      .mockResolvedValueOnce(jsonResponse(comment, 201))
      .mockResolvedValueOnce(jsonResponse({ items: [notification], total: 1, unreadCount: 1 }))
      .mockResolvedValueOnce(jsonResponse({ items: [notification], total: 1, unreadCount: 1 }))
      .mockResolvedValueOnce(jsonResponse({ updatedCount: 1, unreadCount: 0 }));

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const presence = await client.getWorkspacePresence('ws/1');
    expect(presence.items[0]?.userId).toBe('usr_1');

    const comments = await client.listCollaborationComments('ws/1', {
      targetType: 'bug_report',
      targetId: 'bug_1',
      limit: 25,
    });
    expect(comments.items).toHaveLength(1);

    const createdComment = await client.createCollaborationComment('ws/1', {
      targetType: 'bug_report',
      targetId: 'bug_1',
      body: 'Checking @bob on session guard',
      mentionedUserIds: ['usr_2'],
    });
    expect(createdComment.id).toBe('cmt_1');

    const unreadNotifications = await client.listNotifications('ws_1', {
      unreadOnly: true,
      limit: 20,
    });
    expect(unreadNotifications.unreadCount).toBe(1);

    const allNotifications = await client.listNotifications('ws_1');
    expect(allNotifications.total).toBe(1);

    const markedRead = await client.markNotificationsRead('ws/1', {
      notificationIds: ['notif_1'],
    });
    expect(markedRead.updatedCount).toBe(1);

    const calledUrls = mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(calledUrls).toEqual([
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/collaboration/presence',
      'GET http://127.0.0.1:4000/workspaces/ws%2F1/collaboration/comments?targetType=bug_report&targetId=bug_1&limit=25',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/collaboration/comments',
      'GET http://127.0.0.1:4000/workspaces/ws_1/collaboration/notifications?unreadOnly=true&limit=20',
      'GET http://127.0.0.1:4000/workspaces/ws_1/collaboration/notifications',
      'POST http://127.0.0.1:4000/workspaces/ws%2F1/collaboration/notifications/read',
    ]);
  });

  it('covers Bug Intelligence multi-agent stage traces endpoint', async () => {
    const now = '2026-12-21T01:00:00.000Z';
    const trace = {
      id: 'trace_1',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      indexingJobId: 'job_ai_1',
      runId: 'run_1',
      stageOrder: 1,
      stageName: 'planner' as const,
      status: 'completed' as const,
      model: 'gpt-4o-mini',
      promptTokens: 120,
      completionTokens: 45,
      durationMs: 280,
      inputSummary: { title: 'Crash' },
      outputSummary: { focusAreas: ['SessionGuard'] },
      validationWarnings: [],
      createdAt: now,
    };

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [trace], total: 1 }));

    const client = createAtlasApiClient({
      baseUrl: 'http://127.0.0.1:4000',
      fetchImpl: mockFetch,
    });

    const traces = await client.listBugReportTraces('ws/1', 'bug 1');
    expect(traces.total).toBe(1);
    expect(traces.items[0]?.stageName).toBe('planner');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/workspaces/ws%2F1/bug-intelligence/reports/bug%201/traces',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
      }),
    );
  });
});
