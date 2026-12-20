import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ATLAS_SOCKET_EVENTS } from '@atlas/contracts';
import type { PrismaClient } from '@atlas/database';
import type { AtlasLogger } from '@atlas/logger';
import type {
  AuthSessionInfo,
  BugReportSummary,
  CollaborationCommentSummary,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@atlas/shared-types';
import { API_ENV_TOKEN, API_LOGGER_TOKEN, AppModule } from '../../apps/api/src/app.module';
import { AtlasSocketIoAdapter } from '../../apps/api/src/collaboration/socket-io.adapter';
import { AllExceptionsFilter } from '../../apps/api/src/common/filters/all-exceptions.filter';
import { parseAllowedCorsOrigins, type ApiEnvConfig } from '../../apps/api/src/config/env.schema';
import {
  connectSocketClient,
  createIntegrationPrisma,
  createRunId,
  emitWithAck,
  getNestFactory,
  requireIntegrationEnv,
  waitForConnect,
  waitForDisconnect,
  waitForEvent,
  type NestApplicationLike,
  type SocketClientLike,
} from './helpers/runtime';

describe('Real NestJS AppModule HTTP + Socket.IO Tenant Isolation & RBAC Integration', () => {
  const runId = createRunId('api');
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  const openSockets: SocketClientLike[] = [];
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
    const { databaseUrl, redisUrl } = requireIntegrationEnv();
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
    setTempEnv('REDIS_URL', redisUrl);

    const NestFactory = getNestFactory();
    app = await NestFactory.create(AppModule, { logger: false });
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
    app.useWebSocketAdapter(
      new AtlasSocketIoAdapter(
        app as unknown as ConstructorParameters<typeof AtlasSocketIoAdapter>[0],
        env,
        logger,
      ),
    );
    app.useGlobalFilters(new AllExceptionsFilter(logger));

    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    for (const socket of openSockets) {
      socket.disconnect();
    }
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

  function connectSocket(cookie: string, origin = 'http://localhost:3000'): SocketClientLike {
    const socket = connectSocketClient(`${baseUrl}/collaboration`, {
      transports: ['websocket', 'polling'],
      autoConnect: true,
      reconnection: false,
      extraHeaders: {
        Cookie: cookie,
        Origin: origin,
      },
    });
    openSockets.push(socket);
    return socket;
  }

  it('enforces HTTP tenant isolation, VIEWER RBAC, Socket.IO room isolation, and logout eviction against real SQLite + Redis', async () => {
    const userA = await registerUser(`user-a-${runId}@example.com`, 'User A');
    const userB = await registerUser(`user-b-${runId}@example.com`, 'User B');

    const wsA = await createWorkspace(userA.cookie, `Tenant A ${runId}`);
    const wsB = await createWorkspace(userB.cookie, `Tenant B ${runId}`);

    const bugRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        title: `Integration Bug ${runId}`,
        description: 'Stack trace observed in tenant A',
        severity: 'high',
      }),
    });
    expect(bugRes.status).toBe(201);
    const bugA = (await bugRes.json()) as BugReportSummary;

    const isolationChecks = await Promise.all([
      fetch(`${baseUrl}/workspaces/${wsA.id}`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
        headers: { cookie: userB.cookie },
      }),
      fetch(
        `${baseUrl}/workspaces/${wsA.id}/collaboration/comments?targetType=bug_report&targetId=${bugA.id}`,
        {
          headers: { cookie: userB.cookie },
        },
      ),
    ]);

    for (const response of isolationChecks) {
      expect(response.status).toBe(403);
    }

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

    const viewerProjectsGet = await fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, {
      headers: { cookie: userB.cookie },
    });
    expect(viewerProjectsGet.status).toBe(200);

    const viewerBugsGet = await fetch(`${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`, {
      headers: { cookie: userB.cookie },
    });
    expect(viewerBugsGet.status).toBe(200);

    const viewerProjectCreate = await fetch(`${baseUrl}/workspaces/${wsA.id}/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userB.cookie },
      body: JSON.stringify({ name: 'Forbidden Viewer Project' }),
    });
    expect(viewerProjectCreate.status).toBe(403);

    const viewerBugCreate = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/bug-intelligence/reports`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({
          title: 'Forbidden Viewer Bug',
          description: 'Viewer should not mutate',
        }),
      },
    );
    expect(viewerBugCreate.status).toBe(403);

    const viewerCommentCreate = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/collaboration/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: userB.cookie },
        body: JSON.stringify({
          targetType: 'bug_report',
          targetId: bugA.id,
          body: 'Forbidden viewer comment',
        }),
      },
    );
    expect(viewerCommentCreate.status).toBe(403);

    const removeMemberRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/members/${memberB.id}`, {
      method: 'DELETE',
      headers: { cookie: userA.cookie },
    });
    expect(removeMemberRes.status).toBe(204);

    const sockA = connectSocket(userA.cookie);
    const sockB = connectSocket(userB.cookie);
    await Promise.all([waitForConnect(sockA), waitForConnect(sockB)]);

    const joinAAck = await emitWithAck<{ ok: boolean; workspaceId?: string }>(
      sockA,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: wsA.id },
    );
    expect(joinAAck).toEqual({ ok: true, workspaceId: wsA.id });

    const joinBAck = await emitWithAck<{ ok: boolean; workspaceId?: string }>(
      sockB,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: wsB.id },
    );
    expect(joinBAck).toEqual({ ok: true, workspaceId: wsB.id });

    const crossJoinAck = await emitWithAck<{ ok: boolean; code?: string }>(
      sockB,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: wsA.id },
    );
    expect(crossJoinAck.ok).toBe(false);
    expect(crossJoinAck.code).toBe('FORBIDDEN');

    const leakedToB: CollaborationCommentSummary[] = [];
    sockB.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, (raw: unknown) => {
      const comment = raw as CollaborationCommentSummary;
      if (comment?.workspaceId === wsA.id) {
        leakedToB.push(comment);
      }
    });

    const commentReceivedPromise = waitForEvent<CollaborationCommentSummary>(
      sockA,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
      (comment) => comment.workspaceId === wsA.id,
    );

    const createCommentRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userA.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bugA.id,
        body: 'Scoped real-DB comment in workspace A',
      }),
    });
    expect(createCommentRes.status).toBe(201);
    const createdComment = (await createCommentRes.json()) as CollaborationCommentSummary;

    const receivedComment = await commentReceivedPromise;
    expect(receivedComment.id).toBe(createdComment.id);
    expect(receivedComment.workspaceId).toBe(wsA.id);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(leakedToB).toEqual([]);

    const logoutErrorPromise = waitForEvent<{ code: string; message: string }>(
      sockA,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
      (err) => err.code === 'UNAUTHORIZED',
    );
    const disconnectPromise = waitForDisconnect(sockA);

    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { cookie: userA.cookie },
    });
    expect(logoutRes.status).toBe(204);

    const [logoutError] = await Promise.all([logoutErrorPromise, disconnectPromise]);
    expect(logoutError.code).toBe('UNAUTHORIZED');
    expect(sockA.connected).toBe(false);

    const meAfterLogout = await fetch(`${baseUrl}/auth/me`, {
      headers: { cookie: userA.cookie },
    });
    expect(meAfterLogout.status).toBe(401);
  });
});
