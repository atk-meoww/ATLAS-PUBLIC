import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@atlas/database';
import type { AtlasLogger } from '@atlas/logger';
import type {
  AuthSessionInfo,
  BugReportSummary,
  CollaborationCommentSummary,
  HandoffBundleDetail,
  ProjectSummary,
  VirtualLabVmPlanSummary,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@atlas/shared-types';
import { API_ENV_TOKEN, API_LOGGER_TOKEN, AppModule } from '../../apps/api/src/app.module';
import { AllExceptionsFilter } from '../../apps/api/src/common/filters/all-exceptions.filter';
import { parseAllowedCorsOrigins, type ApiEnvConfig } from '../../apps/api/src/config/env.schema';
import {
  createIntegrationPrisma,
  createRunId,
  getNestFactory,
  requireDatabaseIntegrationEnv,
  type NestApplicationLike,
} from './helpers/runtime';

describe('Real NestJS AppModule SQLite Offline HTTP Tenant Isolation & RBAC Integration', () => {
  const runId = createRunId('sqlite-http');
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  const previousEnv = new Map<string, string | undefined>();

  let prisma: PrismaClient;
  let app: NestApplicationLike;
  let baseUrl: string;

  function setTempEnv(key: string, value: string): void {
    if (!previousEnv.has(key)) {
      previousEnv.set(key, process.env[key]);
    }
    process.env[key] = value;
  }

  beforeAll(async () => {
    const { databaseUrl } = requireDatabaseIntegrationEnv();
    prisma = createIntegrationPrisma(databaseUrl);
    await prisma.$connect();

    setTempEnv('NODE_ENV', 'test');
    setTempEnv('LOG_LEVEL', 'silent');
    setTempEnv('CORS_ORIGIN', 'http://localhost:3000,http://127.0.0.1:3000');
    setTempEnv('SESSION_COOKIE_SECURE', 'false');
    setTempEnv('SESSION_SECRET', process.env.SESSION_SECRET || randomBytes(32).toString('hex'));
    setTempEnv(
      'TOKEN_ENCRYPTION_KEY',
      process.env.TOKEN_ENCRYPTION_KEY || randomBytes(32).toString('hex'),
    );
    setTempEnv('DATABASE_URL', databaseUrl);

    const savedRedisUrl = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      const NestFactory = getNestFactory();
      app = await NestFactory.create(AppModule, { logger: false });
    } finally {
      if (savedRedisUrl === undefined) {
        delete process.env.REDIS_URL;
      } else {
        process.env.REDIS_URL = savedRedisUrl;
      }
    }

    const env = app.get<ApiEnvConfig>(API_ENV_TOKEN);
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    const allowedOrigins = new Set(parseAllowedCorsOrigins(env.corsOrigin));

    app.enableCors({
      origin: (
        requestOrigin: string | undefined,
        callback: (error: Error | null, allow?: boolean) => void,
      ) => {
        if (!requestOrigin) {
          callback(null, true);
          return;
        }
        const normalized = requestOrigin.trim().replace(/\/+$/, '');
        callback(null, allowedOrigins.has(normalized));
      },
      credentials: true,
    });
    app.useGlobalFilters(new AllExceptionsFilter(logger));

    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }

    if (createdWorkspaceIds.length > 0) {
      await prisma.workspace.deleteMany({
        where: { id: { in: createdWorkspaceIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await prisma.$disconnect();

    for (const [key, value] of previousEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  async function registerUser(email: string, displayName: string) {
    const res = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        displayName,
        password: 'StrongPassword123!',
      }),
    });
    expect(res.status).toBe(201);
    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    const cookie = setCookie!.split(';')[0]!;
    const session = (await res.json()) as AuthSessionInfo;
    createdUserIds.push(session.user.id);
    return { cookie, session };
  }

  async function createWorkspace(cookie: string, name: string) {
    const res = await fetch(`${baseUrl}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    const workspace = (await res.json()) as WorkspaceSummary;
    createdWorkspaceIds.push(workspace.id);
    return workspace;
  }

  it('enforces cross-workspace HTTP isolation and VIEWER RBAC across all ATLAS modules on SQLite', async () => {
    const userA = await registerUser(`sqlite-a-${runId}@example.com`, 'SQLite User A');
    const userB = await registerUser(`sqlite-b-${runId}@example.com`, 'SQLite User B');

    const wsA = await createWorkspace(userA.cookie, `SQLite Tenant A ${runId}`);
    const wsB = await createWorkspace(userB.cookie, `SQLite Tenant B ${runId}`);

    const integrationA = await prisma.integration.create({
      data: {
        workspaceId: wsA.id,
        provider: 'GITHUB',
        providerAccountId: `sqlite-acct-${runId}`,
        providerLogin: `sqlite-org-${runId}`,
        status: 'ACTIVE',
        keyVersion: 'v1',
        connectedByUserId: userA.session.user.id,
      },
    });
    const installationA = await prisma.githubInstallation.create({
      data: {
        workspaceId: wsA.id,
        integrationId: integrationA.id,
        installationId: `sqlite-inst-${runId}`,
        accountLogin: `sqlite-org-${runId}`,
        accountType: 'Organization',
        targetId: `sqlite-tgt-${runId}`,
        permissions: { contents: 'read' },
        status: 'ACTIVE',
      },
    });
    const repoA = await prisma.githubRepository.create({
      data: {
        workspaceId: wsA.id,
        installationId: installationA.id,
        githubRepoId: `sqlite-repo-${runId}`,
        owner: `sqlite-org-${runId}`,
        name: 'tenant-a-repo',
        fullName: `sqlite-org-${runId}/tenant-a-repo`,
        defaultBranch: 'main',
        selected: true,
        selectedByUserId: userA.session.user.id,
        lastKnownCommitSha: '1234567890abcdef',
        lastIndexedCommitSha: '1234567890abcdef',
      },
    });

    const projectRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({ name: `Project A ${runId}`, description: 'Tenant A project' }),
    });
    expect(projectRes.status).toBe(201);
    const projectA = (await projectRes.json()) as ProjectSummary;

    const bugRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        title: `SQLite Bug ${runId}`,
        repositoryId: repoA.id,
        description: 'Stack trace in tenant A',
        severity: 'high',
      }),
    });
    expect(bugRes.status).toBe(201);
    const bugA = (await bugRes.json()) as BugReportSummary;

    const handoffRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/handoff/bundles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        projectId: projectA.id,
        repositoryId: repoA.id,
        bugReportId: bugA.id,
        title: `Handoff A ${runId}`,
        objective: 'Investigate tenant A bug safely',
      }),
    });
    expect(handoffRes.status).toBe(201);
    const handoffA = (await handoffRes.json()) as HandoffBundleDetail;

    const pairingRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({ deviceName: `DevBox-${runId}`, capabilities: ['read'] }),
    });
    expect(pairingRes.status).toBe(201);

    const vmPlanRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        name: `Kali Lab ${runId}`,
        vmName: `atlas-lab-${runId}`,
        guestOs: 'Debian_64',
        networkMode: 'NAT',
      }),
    });
    expect(vmPlanRes.status).toBe(201);
    const vmPlanA = (await vmPlanRes.json()) as VirtualLabVmPlanSummary;

    const commentRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bugA.id,
        body: 'SQLite tenant A comment',
      }),
    });
    expect(commentRes.status).toBe(201);
    const commentA = (await commentRes.json()) as CollaborationCommentSummary;
    expect(commentA.workspaceId).toBe(wsA.id);

    const crossTenantRequests: Array<Promise<Response>> = [
      fetch(`${baseUrl}/workspaces/${wsA.id}`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/audit-logs`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/projects/${projectA.id}`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/github/status`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/github/repositories`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports/${bugA.id}`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/drive/status`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/drive/items`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/handoff/bundles`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/handoff/bundles/${handoffA.bundle.id}`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/actions`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans/${vmPlanA.id}`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/actions`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/presence`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(
        `${baseUrl}/workspaces/${wsA.id}/collaboration/comments?targetType=bug_report&targetId=${bugA.id}`,
        { headers: { cookie: userB.cookie } },
      ),
      fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/notifications`, {
        headers: { cookie: userB.cookie },
      }),
    ];

    const crossTenantResponses = await Promise.all(crossTenantRequests);
    for (const response of crossTenantResponses) {
      expect(response.status).toBe(403);
    }

    const wsBProjectsRes = await fetch(`${baseUrl}/workspaces/${wsB.id}/projects`, {
      headers: { cookie: userB.cookie },
    });
    expect(wsBProjectsRes.status).toBe(200);
    const wsBProjects = (await wsBProjectsRes.json()) as
      { items?: ProjectSummary[] } | ProjectSummary[];
    const wsBProjectList = Array.isArray(wsBProjects) ? wsBProjects : (wsBProjects.items ?? []);
    expect(wsBProjectList.some((item) => item.id === projectA.id)).toBe(false);

    const wsBReposRes = await fetch(`${baseUrl}/workspaces/${wsB.id}/github/repositories`, {
      headers: { cookie: userB.cookie },
    });
    expect(wsBReposRes.status).toBe(200);
    const wsBReposBody = (await wsBReposRes.json()) as { items: Array<{ id: string }> };
    expect(wsBReposBody.items).toEqual([]);

    const wsBHandoffRes = await fetch(`${baseUrl}/workspaces/${wsB.id}/handoff/bundles`, {
      headers: { cookie: userB.cookie },
    });
    expect(wsBHandoffRes.status).toBe(200);
    const wsBHandoffBody = (await wsBHandoffRes.json()) as { items: Array<{ id: string }> };
    expect(wsBHandoffBody.items).toEqual([]);

    const addMemberRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        email: userB.session.user.email,
        role: 'VIEWER',
      }),
    });
    expect(addMemberRes.status).toBe(201);
    const memberB = (await addMemberRes.json()) as WorkspaceMemberSummary;

    const viewerAllowedGets = await Promise.all([
      fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/github/repositories`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/drive/items`, { headers: { cookie: userB.cookie } }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/handoff/bundles`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/devices`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/presence`, {
        headers: { cookie: userB.cookie },
      }),
    ]);
    for (const response of viewerAllowedGets) {
      expect(response.status).toBe(200);
    }

    const viewerForbiddenPosts = await Promise.all([
      fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({ name: 'Viewer Forbidden Project' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({ title: 'Viewer Bug', description: 'Forbidden' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/handoff/bundles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({
          repositoryId: repoA.id,
          title: 'Viewer Handoff',
          objective: 'Forbidden',
        }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/local-agent/pairings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({ deviceName: 'ViewerBox', capabilities: ['read'] }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/virtual-lab/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({ name: 'Viewer Lab', vmName: 'viewer-lab' }),
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({
          targetType: 'bug_report',
          targetId: bugA.id,
          body: 'Viewer Forbidden Comment',
        }),
      }),
    ]);
    for (const response of viewerForbiddenPosts) {
      expect(response.status).toBe(403);
    }

    const removeMemberRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/members/${memberB.id}`, {
      method: 'DELETE',
      headers: { cookie: userA.cookie },
    });
    expect(removeMemberRes.status).toBe(204);
  });
});
