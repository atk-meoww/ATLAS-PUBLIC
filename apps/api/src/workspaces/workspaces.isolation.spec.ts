import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ConflictException,
  Inject,
  Module,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AUDIT_LOG_REPOSITORY,
  AuditService,
  type AuditLogRepository,
  type CreateAuditLogInput,
} from '../audit/audit.service';
import { AuthController } from '../auth/auth.controller';
import {
  AUTH_REPOSITORY,
  type AuthRepository,
  type AuthSessionRecord,
  type AuthUserRecord,
  type CreateSessionInput,
  type CreateUserInput,
  type SessionWithUserRecord,
} from '../auth/auth.repository';
import { AuthService } from '../auth/auth.service';
import { PasswordService } from '../auth/password.service';
import { SessionGuard } from '../auth/session.guard';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import { loadApiEnv, type ApiEnvConfig } from '../config/env.schema';
import { RbacGuard } from './rbac.guard';
import { WorkspacesController } from './workspaces.controller';
import {
  PrismaWorkspacesRepository,
  WORKSPACES_REPOSITORY,
  type AddWorkspaceMemberRecordInput,
  type CreateProjectRecordInput,
  type CreateWorkspaceRecordInput,
  type UpdateWorkspaceRecordInput,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from './workspaces.repository';
import { WorkspacesService } from './workspaces.service';

interface StoredWorkspace {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredMember {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: Date;
}

interface StoredProject {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Shared in-memory test double backing auth, workspaces, projects, and audit logs
 * so HTTP integration & tenant-isolation tests run without live SQLite.
 */
class InMemoryAtlasStore implements AuthRepository, WorkspacesRepository, AuditLogRepository {
  private seq = 0;
  readonly users = new Map<string, AuthUserRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly workspaces = new Map<string, StoredWorkspace>();
  readonly members = new Map<string, StoredMember>();
  readonly projects = new Map<string, StoredProject>();
  readonly auditLogs: AuditLogEntry[] = [];

  private nextId(prefix: string): string {
    return `${prefix}_${++this.seq}`;
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    for (const user of this.users.values()) {
      if (user.email === email) {
        return user;
      }
    }
    return null;
  }

  async findUserById(id: string): Promise<AuthUserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async createUser(input: CreateUserInput): Promise<AuthUserRecord> {
    if (await this.findUserByEmail(input.email)) {
      throw new ConflictException('An account with this email already exists');
    }
    const now = new Date();
    const user: AuthUserRecord = {
      id: this.nextId('usr'),
      email: input.email,
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, user);
    return user;
  }

  async createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    const session: AuthSessionRecord = {
      id: this.nextId('ses'),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      userAgent: input.userAgent ?? null,
      ipAddress: input.ipAddress ?? null,
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionWithUserRecord | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) {
        const user = this.users.get(session.userId);
        return user ? { session, user } : null;
      }
    }
    return null;
  }

  async findSessionById(sessionId: string): Promise<SessionWithUserRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    const user = this.users.get(session.userId);
    return user ? { session, user } : null;
  }

  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && session.revokedAt === null) {
      session.revokedAt = revokedAt;
    }
  }

  async createWorkspace(input: CreateWorkspaceRecordInput): Promise<WorkspaceSummary> {
    for (const existing of this.workspaces.values()) {
      if (existing.slug === input.slug) {
        throw new ConflictException('Workspace slug already exists');
      }
    }

    const now = new Date();
    const workspace: StoredWorkspace = {
      id: this.nextId('ws'),
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(workspace.id, workspace);

    const member: StoredMember = {
      id: this.nextId('mem'),
      workspaceId: workspace.id,
      userId: input.ownerUserId,
      role: 'OWNER',
      createdAt: now,
    };
    this.members.set(member.id, member);

    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      role: 'OWNER',
      createdAt: workspace.createdAt.toISOString(),
      updatedAt: workspace.updatedAt.toISOString(),
    };
  }

  async listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    const results: WorkspaceSummary[] = [];
    for (const member of this.members.values()) {
      if (member.userId === userId) {
        const workspace = this.workspaces.get(member.workspaceId);
        if (workspace) {
          results.push({
            id: workspace.id,
            name: workspace.name,
            slug: workspace.slug,
            role: member.role,
            createdAt: workspace.createdAt.toISOString(),
            updatedAt: workspace.updatedAt.toISOString(),
          });
        }
      }
    }
    return results.reverse();
  }

  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMembershipRecord | null> {
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId && member.userId === userId) {
        return { ...member };
      }
    }
    return null;
  }

  async getWorkspaceForMember(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceSummary | null> {
    const membership = await this.findMembership(workspaceId, userId);
    if (!membership) {
      return null;
    }
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      return null;
    }
    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      role: membership.role,
      createdAt: workspace.createdAt.toISOString(),
      updatedAt: workspace.updatedAt.toISOString(),
    };
  }

  async updateWorkspace(
    workspaceId: string,
    callerRole: WorkspaceRole,
    input: UpdateWorkspaceRecordInput,
  ): Promise<WorkspaceSummary | null> {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      return null;
    }
    if (input.slug !== undefined) {
      for (const existing of this.workspaces.values()) {
        if (existing.id !== workspaceId && existing.slug === input.slug) {
          throw new ConflictException('Workspace slug already exists');
        }
      }
      workspace.slug = input.slug;
    }
    if (input.name !== undefined) {
      workspace.name = input.name;
    }
    workspace.updatedAt = new Date();
    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      role: callerRole,
      createdAt: workspace.createdAt.toISOString(),
      updatedAt: workspace.updatedAt.toISOString(),
    };
  }

  private toMemberSummary(member: StoredMember): WorkspaceMemberSummary {
    const user = this.users.get(member.userId)!;
    return {
      id: member.id,
      workspaceId: member.workspaceId,
      userId: member.userId,
      email: user.email,
      displayName: user.displayName,
      role: member.role,
      createdAt: member.createdAt.toISOString(),
    };
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    const result: WorkspaceMemberSummary[] = [];
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId) {
        result.push(this.toMemberSummary(member));
      }
    }
    return result;
  }

  async findMemberById(
    workspaceId: string,
    memberId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    const member = this.members.get(memberId);
    if (!member || member.workspaceId !== workspaceId) {
      return null;
    }
    return this.toMemberSummary(member);
  }

  async findMemberByUserId(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId && member.userId === userId) {
        return this.toMemberSummary(member);
      }
    }
    return null;
  }

  async addMember(input: AddWorkspaceMemberRecordInput): Promise<WorkspaceMemberSummary> {
    if (await this.findMemberByUserId(input.workspaceId, input.userId)) {
      throw new ConflictException('User is already a member of this workspace');
    }
    const member: StoredMember = {
      id: this.nextId('mem'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      createdAt: new Date(),
    };
    this.members.set(member.id, member);
    return this.toMemberSummary(member);
  }

  async countOwners(workspaceId: string): Promise<number> {
    let count = 0;
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId && member.role === 'OWNER') {
        count += 1;
      }
    }
    return count;
  }

  async updateMemberRole(
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberSummary | null> {
    const member = this.members.get(memberId);
    if (!member || member.workspaceId !== workspaceId) {
      return null;
    }
    member.role = role;
    return this.toMemberSummary(member);
  }

  async removeMember(workspaceId: string, memberId: string): Promise<boolean> {
    const member = this.members.get(memberId);
    if (!member || member.workspaceId !== workspaceId) {
      return false;
    }
    return this.members.delete(memberId);
  }

  async listProjects(workspaceId: string): Promise<ProjectSummary[]> {
    const result: ProjectSummary[] = [];
    for (const project of this.projects.values()) {
      if (project.workspaceId === workspaceId) {
        result.push({
          id: project.id,
          workspaceId: project.workspaceId,
          name: project.name,
          slug: project.slug,
          description: project.description,
          createdAt: project.createdAt.toISOString(),
          updatedAt: project.updatedAt.toISOString(),
        });
      }
    }
    return result.reverse();
  }

  async createProject(input: CreateProjectRecordInput): Promise<ProjectSummary> {
    for (const existing of this.projects.values()) {
      if (existing.workspaceId === input.workspaceId && existing.slug === input.slug) {
        throw new ConflictException('Project slug already exists in this workspace');
      }
    }
    const now = new Date();
    const project: StoredProject = {
      id: this.nextId('prj'),
      workspaceId: input.workspaceId,
      name: input.name,
      slug: input.slug,
      description: input.description,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(project.id, project);
    return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      slug: project.slug,
      description: project.description,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    };
  }

  async findProjectById(workspaceId: string, projectId: string): Promise<ProjectSummary | null> {
    const project = this.projects.get(projectId);
    if (!project || project.workspaceId !== workspaceId) {
      return null;
    }
    return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      slug: project.slug,
      description: project.description,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    };
  }

  async deleteProject(workspaceId: string, projectId: string): Promise<boolean> {
    const project = this.projects.get(projectId);
    if (!project || project.workspaceId !== workspaceId) {
      return false;
    }
    return this.projects.delete(projectId);
  }

  async create(input: CreateAuditLogInput): Promise<AuditLogEntry> {
    const entry: AuditLogEntry = {
      id: this.nextId('aud'),
      workspaceId: input.workspaceId ?? null,
      actorUserId: input.actorUserId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      metadata: input.metadata ?? null,
      createdAt: new Date().toISOString(),
    };
    this.auditLogs.push(entry);
    return entry;
  }

  async listByWorkspace(workspaceId: string, limit: number): Promise<AuditLogEntry[]> {
    return this.auditLogs
      .filter((entry) => entry.workspaceId === workspaceId)
      .slice(-limit)
      .reverse();
  }
}

const sharedStore = new InMemoryAtlasStore();

@Module({
  controllers: [AuthController, WorkspacesController],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig => loadApiEnv({ NODE_ENV: 'test', LOG_LEVEL: 'silent' }),
    },
    {
      provide: API_LOGGER_TOKEN,
      useFactory: (): AtlasLogger =>
        createLogger({ service: 'api-isolation-test', level: 'silent' }),
    },
    {
      provide: AUDIT_LOG_REPOSITORY,
      useValue: sharedStore,
    },
    {
      provide: AuditService,
      inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
      useFactory: (repo: AuditLogRepository, logger: AtlasLogger) => new AuditService(repo, logger),
    },
    PasswordService,
    {
      provide: AUTH_REPOSITORY,
      useValue: sharedStore,
    },
    AuthService,
    SessionGuard,
    {
      provide: WORKSPACES_REPOSITORY,
      useValue: sharedStore,
    },
    RbacGuard,
    WorkspacesService,
  ],
})
class IsolationTestModule implements OnModuleDestroy {
  constructor(@Inject(API_LOGGER_TOKEN) private readonly _logger: AtlasLogger) {}
  onModuleDestroy(): void {}
}

async function apiRequest<T = unknown>(
  baseUrl: string,
  path: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; data: T; setCookie: string | null }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const setCookieHeader = response.headers.get('set-cookie');
  const setCookie = setCookieHeader ? (setCookieHeader.split(';')[0] ?? null) : null;
  const text = await response.text();
  const data = (text ? JSON.parse(text) : undefined) as T;
  return { status: response.status, data, setCookie };
}

describe('Workspaces RBAC & Tenant Isolation (HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;

  let cookieA: string;
  let cookieB: string;
  let cookieViewer: string;
  let cookieDev: string;
  let cookieAdmin: string;

  let workspaceA: WorkspaceSummary;
  let workspaceB: WorkspaceSummary;
  let memberB: WorkspaceMemberSummary;
  let projectB: ProjectSummary;

  beforeAll(async () => {
    app = await NestFactory.create(IsolationTestModule, { logger: false });
    const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const regA = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'user-a@example.com', password: 'PasswordA123!', displayName: 'User A' },
    });
    expect(regA.status).toBe(201);
    cookieA = regA.setCookie!;

    const regB = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'user-b@example.com', password: 'PasswordB123!', displayName: 'User B' },
    });
    expect(regB.status).toBe(201);
    cookieB = regB.setCookie!;

    const regViewer = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'viewer@example.com', password: 'PasswordV123!', displayName: 'Viewer' },
    });
    cookieViewer = regViewer.setCookie!;

    const regDev = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'dev@example.com', password: 'PasswordD123!', displayName: 'Developer' },
    });
    cookieDev = regDev.setCookie!;

    const regAdmin = await apiRequest<AuthSessionInfo>(baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'admin@example.com', password: 'PasswordAd123!', displayName: 'Admin' },
    });
    cookieAdmin = regAdmin.setCookie!;

    const wsARes = await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
      method: 'POST',
      cookie: cookieA,
      body: { name: 'Workspace Alpha', slug: 'workspace-alpha' },
    });
    expect(wsARes.status).toBe(201);
    expect(wsARes.data.role).toBe('OWNER');
    workspaceA = wsARes.data;

    const wsBRes = await apiRequest<WorkspaceSummary>(baseUrl, '/workspaces', {
      method: 'POST',
      cookie: cookieB,
      body: { name: 'Workspace Beta', slug: 'workspace-beta' },
    });
    expect(wsBRes.status).toBe(201);
    workspaceB = wsBRes.data;

    const membersBRes = await apiRequest<WorkspaceMemberSummary[]>(
      baseUrl,
      `/workspaces/${workspaceB.id}/members`,
      { cookie: cookieB },
    );
    memberB = membersBRes.data[0]!;

    const projBRes = await apiRequest<ProjectSummary>(
      baseUrl,
      `/workspaces/${workspaceB.id}/projects`,
      {
        method: 'POST',
        cookie: cookieB,
        body: { name: 'Secret Beta Project', slug: 'secret-beta', description: 'Private' },
      },
    );
    expect(projBRes.status).toBe(201);
    projectB = projBRes.data;
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects unauthenticated requests with 401 across auth and workspace endpoints', async () => {
    const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/auth/me' },
      { method: 'GET', path: '/workspaces' },
      { method: 'POST', path: '/workspaces', body: { name: 'NoAuth' } },
      { method: 'GET', path: `/workspaces/${workspaceB.id}` },
      { method: 'PATCH', path: `/workspaces/${workspaceB.id}`, body: { name: 'Hacked' } },
      { method: 'GET', path: `/workspaces/${workspaceB.id}/members` },
      { method: 'GET', path: `/workspaces/${workspaceB.id}/projects` },
      { method: 'GET', path: `/workspaces/${workspaceB.id}/audit-logs` },
    ];

    for (const endpoint of endpoints) {
      const res = await apiRequest(baseUrl, endpoint.path, {
        method: endpoint.method,
        body: endpoint.body,
      });
      expect(res.status).toBe(401);
    }

    const forged = await apiRequest(baseUrl, '/auth/me', {
      cookie: 'atlas_session=forged-token-value',
    });
    expect(forged.status).toBe(401);
  });

  it('prevents User A in Workspace A from reading, updating, or deleting Workspace B resources', async () => {
    const listA = await apiRequest<WorkspaceSummary[]>(baseUrl, '/workspaces', { cookie: cookieA });
    expect(listA.status).toBe(200);
    expect(listA.data.map((w) => w.id)).toEqual([workspaceA.id]);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceB.id}`, { cookie: cookieA })).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}`, {
          method: 'PATCH',
          cookie: cookieA,
          body: { name: 'Tampered Beta' },
        })
      ).status,
    ).toBe(403);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/members`, { cookie: cookieA }))
        .status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/members`, {
          method: 'POST',
          cookie: cookieA,
          body: { email: 'user-a@example.com', role: 'OWNER' },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/members/${memberB.id}`, {
          method: 'PATCH',
          cookie: cookieA,
          body: { role: 'VIEWER' },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/members/${memberB.id}`, {
          method: 'DELETE',
          cookie: cookieA,
        })
      ).status,
    ).toBe(403);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/projects`, { cookie: cookieA }))
        .status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/projects`, {
          method: 'POST',
          cookie: cookieA,
          body: { name: 'Injected Project' },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/projects/${projectB.id}`, {
          cookie: cookieA,
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/projects/${projectB.id}`, {
          method: 'DELETE',
          cookie: cookieA,
        })
      ).status,
    ).toBe(403);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceB.id}/audit-logs`, { cookie: cookieA }))
        .status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/projects/${projectB.id}`, {
          cookie: cookieA,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/projects/${projectB.id}`, {
          method: 'DELETE',
          cookie: cookieA,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/members/${memberB.id}`, {
          method: 'PATCH',
          cookie: cookieA,
          body: { role: 'VIEWER' },
        })
      ).status,
    ).toBe(404);

    const verifyB = await apiRequest<ProjectSummary>(
      baseUrl,
      `/workspaces/${workspaceB.id}/projects/${projectB.id}`,
      { cookie: cookieB },
    );
    expect(verifyB.status).toBe(200);
    expect(verifyB.data.name).toBe('Secret Beta Project');
  });

  it('enforces server-side RBAC roles for VIEWER, DEVELOPER, ADMIN, and OWNER', async () => {
    const addViewer = await apiRequest<WorkspaceMemberSummary>(
      baseUrl,
      `/workspaces/${workspaceA.id}/members`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { email: 'viewer@example.com', role: 'VIEWER' },
      },
    );
    expect(addViewer.status).toBe(201);

    const addDev = await apiRequest<WorkspaceMemberSummary>(
      baseUrl,
      `/workspaces/${workspaceA.id}/members`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { email: 'dev@example.com', role: 'DEVELOPER' },
      },
    );
    expect(addDev.status).toBe(201);

    const addAdmin = await apiRequest<WorkspaceMemberSummary>(
      baseUrl,
      `/workspaces/${workspaceA.id}/members`,
      {
        method: 'POST',
        cookie: cookieA,
        body: { email: 'admin@example.com', role: 'ADMIN' },
      },
    );
    expect(addAdmin.status).toBe(201);

    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceA.id}`, { cookie: cookieViewer })).status,
    ).toBe(200);
    expect(
      (await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/projects`, { cookie: cookieViewer }))
        .status,
    ).toBe(200);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/projects`, {
          method: 'POST',
          cookie: cookieViewer,
          body: { name: 'Viewer Forbidden Project' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}`, {
          method: 'PATCH',
          cookie: cookieViewer,
          body: { name: 'Viewer Rename' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/members`, {
          method: 'POST',
          cookie: cookieViewer,
          body: { email: 'user-b@example.com', role: 'VIEWER' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/audit-logs`, {
          cookie: cookieViewer,
        })
      ).status,
    ).toBe(403);

    const devCreateProj = await apiRequest<ProjectSummary>(
      baseUrl,
      `/workspaces/${workspaceA.id}/projects`,
      {
        method: 'POST',
        cookie: cookieDev,
        body: { name: 'Dev Project', slug: 'dev-project' },
      },
    );
    expect(devCreateProj.status).toBe(201);
    expect(
      (
        await apiRequest(
          baseUrl,
          `/workspaces/${workspaceA.id}/projects/${devCreateProj.data.id}`,
          { method: 'DELETE', cookie: cookieDev },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/audit-logs`, {
          cookie: cookieDev,
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/members`, {
          method: 'POST',
          cookie: cookieAdmin,
          body: { email: 'user-b@example.com', role: 'OWNER' },
        })
      ).status,
    ).toBe(403);

    const membersARes = await apiRequest<WorkspaceMemberSummary[]>(
      baseUrl,
      `/workspaces/${workspaceA.id}/members`,
      { cookie: cookieA },
    );
    const ownerA = membersARes.data.find((m) => m.role === 'OWNER')!;
    expect(
      (
        await apiRequest(baseUrl, `/workspaces/${workspaceA.id}/members/${ownerA.id}`, {
          method: 'PATCH',
          cookie: cookieAdmin,
          body: { role: 'VIEWER' },
        })
      ).status,
    ).toBe(403);

    const adminAuditRes = await apiRequest<AuditLogEntry[]>(
      baseUrl,
      `/workspaces/${workspaceA.id}/audit-logs`,
      { cookie: cookieAdmin },
    );
    expect(adminAuditRes.status).toBe(200);
    expect(adminAuditRes.data.some((entry) => entry.action === 'project.created')).toBe(true);

    expect(
      (
        await apiRequest(
          baseUrl,
          `/workspaces/${workspaceA.id}/projects/${devCreateProj.data.id}`,
          { method: 'DELETE', cookie: cookieAdmin },
        )
      ).status,
    ).toBe(204);
  });

  it('prevents demoting or removing the last OWNER', async () => {
    const membersBRes = await apiRequest<WorkspaceMemberSummary[]>(
      baseUrl,
      `/workspaces/${workspaceB.id}/members`,
      { cookie: cookieB },
    );
    expect(membersBRes.status).toBe(200);
    expect(membersBRes.data).toHaveLength(1);
    const soleOwner = membersBRes.data[0]!;

    const demoteSoleOwner = await apiRequest(
      baseUrl,
      `/workspaces/${workspaceB.id}/members/${soleOwner.id}`,
      {
        method: 'PATCH',
        cookie: cookieB,
        body: { role: 'ADMIN' },
      },
    );
    expect(demoteSoleOwner.status).toBe(409);

    const removeSoleOwner = await apiRequest(
      baseUrl,
      `/workspaces/${workspaceB.id}/members/${soleOwner.id}`,
      {
        method: 'DELETE',
        cookie: cookieB,
      },
    );
    expect(removeSoleOwner.status).toBe(409);

    const verifyMembers = await apiRequest<WorkspaceMemberSummary[]>(
      baseUrl,
      `/workspaces/${workspaceB.id}/members`,
      { cookie: cookieB },
    );
    expect(verifyMembers.data[0]?.role).toBe('OWNER');
  });
});

function deploySqliteMigrationsForTest(databaseUrl: string): void {
  const databasePkgRoot = path.resolve(__dirname, '../../../../packages/database');
  const pkgRequire = createRequire(path.join(databasePkgRoot, 'package.json'));
  const prismaCliPath = pkgRequire.resolve('prisma/build/index.js');
  const result = spawnSync(
    process.execPath,
    [prismaCliPath, 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
    {
      cwd: databasePkgRoot,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
      },
      encoding: 'utf8',
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed (exit=${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
}

describe('PrismaWorkspacesRepository SQLite Last-Owner Concurrency (L6)', () => {
  it('prevents concurrent updateMemberRole and removeMember calls from leaving zero OWNER members', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-l6-owner-'));
    const dbFile = path.join(tempDir, 'atlas.db').replace(/\\/g, '/');
    const dbUrl = `file:${dbFile}`;

    let prismaA: PrismaClient | undefined;
    let prismaB: PrismaClient | undefined;

    try {
      deploySqliteMigrationsForTest(dbUrl);
      prismaA = createPrismaClient(dbUrl);
      prismaB = createPrismaClient(dbUrl);

      const repoA = new PrismaWorkspacesRepository(prismaA);
      const repoB = new PrismaWorkspacesRepository(prismaB);

      const user1 = await prismaA.user.create({
        data: {
          email: 'l6-owner-1@example.com',
          passwordHash: 'hash-1',
          displayName: 'L6 Owner 1',
        },
      });
      const user2 = await prismaA.user.create({
        data: {
          email: 'l6-owner-2@example.com',
          passwordHash: 'hash-2',
          displayName: 'L6 Owner 2',
        },
      });

      const workspace = await repoA.createWorkspace({
        name: 'L6 Concurrency WS',
        slug: 'l6-concurrency-ws',
        ownerUserId: user1.id,
      });
      const owner1Member = (await repoA.findMemberByUserId(workspace.id, user1.id))!;
      const owner2Member = await repoA.addMember({
        workspaceId: workspace.id,
        userId: user2.id,
        role: 'OWNER',
      });

      expect(await repoA.countOwners(workspace.id)).toBe(2);

      const demoteResults = await Promise.allSettled([
        repoA.updateMemberRole(workspace.id, owner1Member.id, 'DEVELOPER'),
        repoB.updateMemberRole(workspace.id, owner2Member.id, 'ADMIN'),
      ]);

      const demoteFulfilled = demoteResults.filter(
        (r): r is PromiseFulfilledResult<WorkspaceMemberSummary | null> => r.status === 'fulfilled',
      );
      const demoteRejected = demoteResults.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(demoteFulfilled).toHaveLength(1);
      expect(demoteFulfilled[0]?.value).not.toBeNull();
      expect(demoteRejected).toHaveLength(1);
      expect(demoteRejected[0]?.reason).toBeInstanceOf(ConflictException);
      expect(await repoA.countOwners(workspace.id)).toBe(1);

      const membersAfterDemote = await repoA.listMembers(workspace.id);
      for (const member of membersAfterDemote) {
        if (member.role !== 'OWNER') {
          await repoA.updateMemberRole(workspace.id, member.id, 'OWNER');
        }
      }
      expect(await repoA.countOwners(workspace.id)).toBe(2);

      const removeResults = await Promise.allSettled([
        repoA.removeMember(workspace.id, owner1Member.id),
        repoB.removeMember(workspace.id, owner2Member.id),
      ]);

      const removeFulfilled = removeResults.filter(
        (r): r is PromiseFulfilledResult<boolean> => r.status === 'fulfilled',
      );
      const removeRejected = removeResults.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(removeFulfilled).toHaveLength(1);
      expect(removeFulfilled[0]?.value).toBe(true);
      expect(removeRejected).toHaveLength(1);
      expect(removeRejected[0]?.reason).toBeInstanceOf(ConflictException);
      expect(await repoA.countOwners(workspace.id)).toBe(1);
    } finally {
      if (prismaA) {
        await prismaA.$disconnect();
      }
      if (prismaB) {
        await prismaB.$disconnect();
      }
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
