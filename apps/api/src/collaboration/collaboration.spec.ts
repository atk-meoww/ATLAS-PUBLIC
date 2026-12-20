import 'reflect-metadata';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  ConflictException,
  Inject,
  Module,
  NotFoundException,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATLAS_SOCKET_EVENTS } from '@atlas/contracts';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import type {
  AuditLogEntry,
  AuthSessionInfo,
  BugReportStatus,
  BugSeverity,
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  PatchProposalStatus,
  RealtimeBugStatusEvent,
  RealtimeJobStatusEvent,
  RealtimePatchStatusEvent,
  WorkspaceMemberSummary,
  WorkspaceNotificationSummary,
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
import { RbacGuard } from '../workspaces/rbac.guard';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import {
  WORKSPACES_REPOSITORY,
  type AddWorkspaceMemberRecordInput,
  type CreateProjectRecordInput,
  type CreateWorkspaceRecordInput,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from '../workspaces/workspaces.repository';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { CollaborationController } from './collaboration.controller';
import { CollaborationGateway } from './collaboration.gateway';
import {
  COLLABORATION_REPOSITORY_PORT,
  type BugReportCreatorRecord,
  type CollaborationRepositoryPort,
  type CreateCollaborationCommentRecordInput,
  type CreateWorkspaceNotificationRecordInput,
  type MarkNotificationsReadRecordInput,
  type MarkNotificationsReadRecordResult,
} from './collaboration.repository';
import { CollaborationService } from './collaboration.service';
import {
  InMemoryPresenceStore,
  PRESENCE_STORE_PORT,
  RedisPresenceStore,
  type PresenceStorePort,
} from './presence.store';
import { CollaborationRateLimiter } from './rate-limiter';
import { ATLAS_REALTIME_CHANNEL, RealtimeEventsService } from './realtime-events.service';
import { AtlasSocketIoAdapter } from './socket-io.adapter';

interface TestClientSocket {
  connected: boolean;
  id?: string;
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  off(event: string, listener?: (...args: unknown[]) => void): this;
  emit(event: string, ...args: unknown[]): this;
  disconnect(): this;
}

type SocketIoClientFactory = (uri: string, opts?: Record<string, unknown>) => TestClientSocket;

const nodeRequire = createRequire(import.meta.url);
const socketClientModule = nodeRequire(
  nodeRequire.resolve('socket.io-client', {
    paths: [path.resolve(__dirname, '../../../web')],
  }),
) as { io: SocketIoClientFactory };
const ioClient = socketClientModule.io;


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

interface StoredBugReport {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  title: string;
  status: BugReportStatus;
  severity: BugSeverity;
}

interface StoredPatchProposal {
  id: string;
  workspaceId: string;
  bugReportId: string;
  status: PatchProposalStatus;
}

interface StoredComment {
  id: string;
  workspaceId: string;
  targetType: CollaborationCommentTargetType;
  bugReportId: string | null;
  patchProposalId: string | null;
  parentCommentId: string | null;
  authorUserId: string;
  body: string;
  mentionedUserIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

interface StoredNotification extends WorkspaceNotificationSummary {
  createdAtDate: Date;
}

class InMemoryCollaborationStore
  implements AuthRepository, WorkspacesRepository, AuditLogRepository, CollaborationRepositoryPort
{
  private seq = 0;
  readonly users = new Map<string, AuthUserRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly workspaces = new Map<string, StoredWorkspace>();
  readonly members = new Map<string, StoredMember>();
  readonly bugReports = new Map<string, StoredBugReport>();
  readonly patches = new Map<string, StoredPatchProposal>();
  readonly comments = new Map<string, StoredComment>();
  readonly notifications = new Map<string, StoredNotification>();
  readonly auditLogs: AuditLogEntry[] = [];

  private nextId(prefix: string): string {
    return `${prefix}_${++this.seq}`;
  }

  reset(): void {
    this.seq = 0;
    this.users.clear();
    this.sessions.clear();
    this.workspaces.clear();
    this.members.clear();
    this.bugReports.clear();
    this.patches.clear();
    this.comments.clear();
    this.notifications.clear();
    this.auditLogs.length = 0;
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
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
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
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  async listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    const out: WorkspaceSummary[] = [];
    for (const m of this.members.values()) {
      if (m.userId === userId) {
        const ws = this.workspaces.get(m.workspaceId);
        if (ws) {
          out.push({
            id: ws.id,
            name: ws.name,
            slug: ws.slug,
            role: m.role,
            createdAt: ws.createdAt.toISOString(),
            updatedAt: ws.updatedAt.toISOString(),
          });
        }
      }
    }
    return out;
  }

  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMembershipRecord | null> {
    for (const m of this.members.values()) {
      if (m.workspaceId === workspaceId && m.userId === userId) {
        return { ...m };
      }
    }
    return null;
  }

  async getWorkspaceForMember(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceSummary | null> {
    const m = await this.findMembership(workspaceId, userId);
    if (!m) {
      return null;
    }
    const ws = this.workspaces.get(workspaceId);
    if (!ws) {
      return null;
    }
    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      role: m.role,
      createdAt: ws.createdAt.toISOString(),
      updatedAt: ws.updatedAt.toISOString(),
    };
  }

  async updateWorkspace(): Promise<WorkspaceSummary | null> {
    return null;
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    const out: WorkspaceMemberSummary[] = [];
    for (const m of this.members.values()) {
      if (m.workspaceId === workspaceId) {
        const user = this.users.get(m.userId);
        if (user) {
          out.push({
            id: m.id,
            workspaceId: m.workspaceId,
            userId: m.userId,
            email: user.email,
            displayName: user.displayName,
            role: m.role,
            createdAt: m.createdAt.toISOString(),
          });
        }
      }
    }
    return out;
  }

  async findMemberById(
    workspaceId: string,
    memberId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    const m = this.members.get(memberId);
    if (!m || m.workspaceId !== workspaceId) {
      return null;
    }
    const user = this.users.get(m.userId);
    if (!user) {
      return null;
    }
    return {
      id: m.id,
      workspaceId: m.workspaceId,
      userId: m.userId,
      email: user.email,
      displayName: user.displayName,
      role: m.role,
      createdAt: m.createdAt.toISOString(),
    };
  }

  async findMemberByUserId(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    for (const m of this.members.values()) {
      if (m.workspaceId === workspaceId && m.userId === userId) {
        return this.findMemberById(workspaceId, m.id);
      }
    }
    return null;
  }

  async addMember(input: AddWorkspaceMemberRecordInput): Promise<WorkspaceMemberSummary> {
    const user = this.users.get(input.userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const m: StoredMember = {
      id: this.nextId('mem'),
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      createdAt: new Date(),
    };
    this.members.set(m.id, m);
    return {
      id: m.id,
      workspaceId: m.workspaceId,
      userId: m.userId,
      email: user.email,
      displayName: user.displayName,
      role: m.role,
      createdAt: m.createdAt.toISOString(),
    };
  }

  async countOwners(workspaceId: string): Promise<number> {
    let count = 0;
    for (const m of this.members.values()) {
      if (m.workspaceId === workspaceId && m.role === 'OWNER') {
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
    const m = this.members.get(memberId);
    if (!m || m.workspaceId !== workspaceId) {
      return null;
    }
    m.role = role;
    return this.findMemberById(workspaceId, memberId);
  }

  async removeMember(workspaceId: string, memberId: string): Promise<boolean> {
    const m = this.members.get(memberId);
    if (!m || m.workspaceId !== workspaceId) {
      return false;
    }
    return this.members.delete(memberId);
  }

  async listProjects() {
    return [];
  }
  async createProject(_input: CreateProjectRecordInput) {
    throw new Error('Not implemented');
  }
  async findProjectById() {
    return null;
  }
  async deleteProject() {
    return false;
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
    return this.auditLogs.filter((e) => e.workspaceId === workspaceId).slice(0, limit);
  }

  addBugReport(input: {
    id: string;
    workspaceId: string;
    createdByUserId: string;
    title: string;
    status?: BugReportStatus;
    severity?: BugSeverity;
  }): StoredBugReport {
    const row: StoredBugReport = {
      id: input.id,
      workspaceId: input.workspaceId,
      createdByUserId: input.createdByUserId,
      title: input.title,
      status: input.status ?? 'open',
      severity: input.severity ?? 'medium',
    };
    this.bugReports.set(row.id, row);
    return row;
  }

  addPatchProposal(input: {
    id: string;
    workspaceId: string;
    bugReportId: string;
    status?: PatchProposalStatus;
  }): StoredPatchProposal {
    const row: StoredPatchProposal = {
      id: input.id,
      workspaceId: input.workspaceId,
      bugReportId: input.bugReportId,
      status: input.status ?? 'preview',
    };
    this.patches.set(row.id, row);
    return row;
  }

  async targetExistsInWorkspace(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): Promise<boolean> {
    if (targetType === 'bug_report') {
      const bug = this.bugReports.get(targetId);
      return bug !== undefined && bug.workspaceId === workspaceId;
    }
    const patch = this.patches.get(targetId);
    return patch !== undefined && patch.workspaceId === workspaceId;
  }

  private toCommentSummary(row: StoredComment): CollaborationCommentSummary {
    const author = this.users.get(row.authorUserId)!;
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      targetType: row.targetType,
      bugReportId: row.bugReportId,
      patchProposalId: row.patchProposalId,
      parentCommentId: row.parentCommentId,
      author: {
        userId: author.id,
        displayName: author.displayName,
        email: author.email,
      },
      body: row.body,
      mentionedUserIds: row.mentionedUserIds,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async findCommentInTarget(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    commentId: string,
  ): Promise<CollaborationCommentSummary | null> {
    const row = this.comments.get(commentId);
    if (!row || row.workspaceId !== workspaceId || row.targetType !== targetType) {
      return null;
    }
    if (targetType === 'bug_report' && row.bugReportId !== targetId) {
      return null;
    }
    if (targetType === 'patch_proposal' && row.patchProposalId !== targetId) {
      return null;
    }
    return this.toCommentSummary(row);
  }

  async listComments(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    limit: number,
  ): Promise<{ items: CollaborationCommentSummary[]; total: number }> {
    const matching = Array.from(this.comments.values())
      .filter((c) => {
        if (c.workspaceId !== workspaceId || c.targetType !== targetType) {
          return false;
        }
        return targetType === 'bug_report'
          ? c.bugReportId === targetId
          : c.patchProposalId === targetId;
      })
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    return {
      items: matching.slice(0, limit).map((c) => this.toCommentSummary(c)),
      total: matching.length,
    };
  }

  async createComment(
    input: CreateCollaborationCommentRecordInput,
  ): Promise<CollaborationCommentSummary> {
    const now = new Date();
    const row: StoredComment = {
      id: this.nextId('cmt'),
      workspaceId: input.workspaceId,
      targetType: input.targetType,
      bugReportId: input.bugReportId,
      patchProposalId: input.patchProposalId,
      parentCommentId: input.parentCommentId,
      authorUserId: input.authorUserId,
      body: input.body,
      mentionedUserIds: [...input.mentionedUserIds],
      createdAt: now,
      updatedAt: now,
    };
    this.comments.set(row.id, row);
    return this.toCommentSummary(row);
  }

  async listActiveMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    return this.listMembers(workspaceId);
  }

  async createNotifications(
    inputs: CreateWorkspaceNotificationRecordInput[],
  ): Promise<WorkspaceNotificationSummary[]> {
    const out: WorkspaceNotificationSummary[] = [];
    for (const item of inputs) {
      const now = new Date();
      const row: StoredNotification = {
        id: this.nextId('ntf'),
        workspaceId: item.workspaceId,
        recipientUserId: item.recipientUserId,
        actorUserId: item.actorUserId,
        type: item.type,
        title: item.title,
        body: item.body,
        resourceType: item.resourceType,
        resourceId: item.resourceId,
        commentId: item.commentId,
        readAt: null,
        createdAt: now.toISOString(),
        createdAtDate: now,
      };
      this.notifications.set(row.id, row);
      const { createdAtDate: _ignored, ...summary } = row;
      out.push(summary);
    }
    return out;
  }

  async listNotifications(
    workspaceId: string,
    userId: string,
    unreadOnly: boolean,
    limit: number,
  ): Promise<{ items: WorkspaceNotificationSummary[]; total: number; unreadCount: number }> {
    const allForUser = Array.from(this.notifications.values())
      .filter((n) => n.workspaceId === workspaceId && n.recipientUserId === userId)
      .sort((a, b) => b.createdAtDate.getTime() - a.createdAtDate.getTime());

    const unreadCount = allForUser.filter((n) => n.readAt === null).length;
    const filtered = unreadOnly ? allForUser.filter((n) => n.readAt === null) : allForUser;

    return {
      items: filtered.slice(0, limit).map(({ createdAtDate: _ignored, ...summary }) => summary),
      total: filtered.length,
      unreadCount,
    };
  }

  async markNotificationsRead(
    workspaceId: string,
    userId: string,
    input: MarkNotificationsReadRecordInput,
  ): Promise<MarkNotificationsReadRecordResult> {
    if (!input.markAll && input.notificationIds && input.notificationIds.length > 0) {
      const requestedIds = Array.from(new Set(input.notificationIds));
      for (const id of requestedIds) {
        const row = this.notifications.get(id);
        if (!row || row.workspaceId !== workspaceId || row.recipientUserId !== userId) {
          throw new NotFoundException('Notification not found');
        }
      }
    }

    const updatedIds: string[] = [];
    const nowIso = new Date().toISOString();
    for (const row of this.notifications.values()) {
      if (
        row.workspaceId !== workspaceId ||
        row.recipientUserId !== userId ||
        row.readAt !== null
      ) {
        continue;
      }
      if (input.markAll || input.notificationIds?.includes(row.id)) {
        row.readAt = nowIso;
        updatedIds.push(row.id);
      }
    }

    let unreadCount = 0;
    for (const row of this.notifications.values()) {
      if (
        row.workspaceId === workspaceId &&
        row.recipientUserId === userId &&
        row.readAt === null
      ) {
        unreadCount += 1;
      }
    }

    return {
      updatedCount: updatedIds.length,
      unreadCount,
      updatedIds,
    };
  }

  async findBugReportCreator(
    workspaceId: string,
    bugReportId: string,
  ): Promise<BugReportCreatorRecord | null> {
    const bug = this.bugReports.get(bugReportId);
    if (!bug || bug.workspaceId !== workspaceId) {
      return null;
    }
    return {
      bugReportId: bug.id,
      title: bug.title,
      createdByUserId: bug.createdByUserId,
    };
  }
}


function waitForConnect(socket: TestClientSocket, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.connected) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for socket connect'));
    }, timeoutMs);

    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };

    socket.once('connect', onConnect);
    socket.once('connect_error', onError);
  });
}

function waitForConnectError(socket: TestClientSocket, timeoutMs = 4000): Promise<Error> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Expected connect_error but timed out'));
    }, timeoutMs);

    const onConnect = () => {
      cleanup();
      reject(new Error('Expected socket connection to be rejected, but it connected'));
    };
    const onError = (err: unknown) => {
      cleanup();
      resolve(err instanceof Error ? err : new Error(String(err)));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };

    socket.once('connect', onConnect);
    socket.once('connect_error', onError);
  });
}

function emitWithAck<T = Record<string, unknown>>(
  socket: TestClientSocket,
  event: string,
  payload: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${event}`)), 4000);
    socket.emit(event, payload, (response: T) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function waitForEvent<T>(
  socket: TestClientSocket,
  event: string,
  predicate: (data: T) => boolean = () => true,
  timeoutMs = 3000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for event ${event}`));
    }, timeoutMs);

    const handler = (raw: unknown) => {
      const data = raw as T;
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };

    socket.on(event, handler);
  });
}

describe('P2-M11 Socket.IO & REST Workspace Collaboration', () => {
  let app: INestApplication;
  let baseUrl: string;
  let store: InMemoryCollaborationStore;
  let env: ApiEnvConfig;
  let realtimeEvents: RealtimeEventsService;
  let collaborationService: CollaborationService;
  let rateLimiter: CollaborationRateLimiter;
  const openSockets: TestClientSocket[] = [];

  beforeAll(async () => {
    store = new InMemoryCollaborationStore();
    env = loadApiEnv({
      NODE_ENV: 'test',
      CORS_ORIGIN: 'http://localhost:3000,http://127.0.0.1:3000',
      COLLAB_PRESENCE_TTL_SECONDS: '45',
      COLLAB_PRESENCE_HEARTBEAT_SECONDS: '15',
      COLLAB_RATE_LIMIT_WINDOW_MS: '10000',
      COLLAB_RATE_LIMIT_MAX_EVENTS: '12',
      COLLAB_COMMENT_MAX_PER_MINUTE: '4',
    });
    const logger = createLogger({ service: 'api-collab-test', level: 'silent' });

    @Module({
      controllers: [AuthController, WorkspacesController, CollaborationController],
      providers: [
        { provide: API_ENV_TOKEN, useValue: env },
        { provide: API_LOGGER_TOKEN, useValue: logger },
        { provide: AUDIT_LOG_REPOSITORY, useValue: store },
        {
          provide: AuditService,
          inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
          useFactory: (repo: AuditLogRepository, log: AtlasLogger) => new AuditService(repo, log),
        },
        PasswordService,
        { provide: AUTH_REPOSITORY, useValue: store },
        AuthService,
        SessionGuard,
        { provide: WORKSPACES_REPOSITORY, useValue: store },
        RbacGuard,
        WorkspacesService,
        {
          provide: PRESENCE_STORE_PORT,
          useFactory: () => new InMemoryPresenceStore(env.collaboration.presenceTtlSeconds),
        },
        CollaborationRateLimiter,
        RealtimeEventsService,
        { provide: COLLABORATION_REPOSITORY_PORT, useValue: store },
        CollaborationService,
        CollaborationGateway,
      ],
    })
    class CollaborationTestModule implements OnModuleDestroy {
      constructor(@Inject(PRESENCE_STORE_PORT) private readonly presenceStore: PresenceStorePort) {}
      async onModuleDestroy(): Promise<void> {
        await this.presenceStore.close?.();
      }
    }

    app = await NestFactory.create(CollaborationTestModule, { logger: false });
    app.useWebSocketAdapter(new AtlasSocketIoAdapter(app, env, logger));
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    realtimeEvents = app.get(RealtimeEventsService);
    collaborationService = app.get(CollaborationService);
    rateLimiter = app.get(CollaborationRateLimiter);
  });

  afterAll(async () => {
    for (const s of openSockets) {
      s.disconnect();
    }
    await app.close();
  });

  beforeEach(() => {
    for (const s of openSockets) {
      s.disconnect();
    }
    openSockets.length = 0;
    store.reset();
    rateLimiter.reset();
  });

  function connectSocket(cookie?: string, origin?: string, extraAuth?: Record<string, unknown>) {
    const extraHeaders: Record<string, string> = {};
    if (cookie) {
      extraHeaders.Cookie = cookie;
    }
    if (origin) {
      extraHeaders.Origin = origin;
    }
    const socket = ioClient(`${baseUrl}/collaboration`, {
      transports: ['websocket', 'polling'],
      autoConnect: true,
      reconnection: false,
      extraHeaders,
      ...(extraAuth ? { auth: extraAuth } : {}),
    });
    openSockets.push(socket);
    return socket;
  }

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
    return { cookie, session };
  }

  async function createWorkspace(cookie: string, name: string) {
    const res = await fetch(`${baseUrl}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as WorkspaceSummary;
  }

  async function addMember(
    ownerCookie: string,
    workspaceId: string,
    email: string,
    role: WorkspaceRole,
  ) {
    const res = await fetch(`${baseUrl}/workspaces/${workspaceId}/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({ email, role }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as WorkspaceMemberSummary;
  }

  it('1. Rejects unauthenticated, invalid-cookie, and disallowed-Origin handshakes while ignoring client-spoofed identity', async () => {
    const owner = await registerUser('owner1@example.com', 'Owner One');

    const unauthSocket = connectSocket(undefined, 'http://localhost:3000');
    await expect(waitForConnectError(unauthSocket)).resolves.toBeInstanceOf(Error);

    const invalidCookieSocket = connectSocket(
      `${env.sessionCookieName}=invalid-token`,
      'http://localhost:3000',
    );
    await expect(waitForConnectError(invalidCookieSocket)).resolves.toBeInstanceOf(Error);

    const evilOriginSocket = connectSocket(owner.cookie, 'http://evil.attacker.example');
    await expect(waitForConnectError(evilOriginSocket)).resolves.toBeInstanceOf(Error);

    const allowedSocket = connectSocket(owner.cookie, 'http://localhost:3000', {
      userId: 'spoofed_user_id',
      role: 'OWNER',
      workspaceId: 'spoofed_ws',
    });
    await waitForConnect(allowedSocket);

    const ws = await createWorkspace(owner.cookie, 'Alpha');
    const joinAck = await emitWithAck<{ ok: boolean; workspaceId?: string }>(
      allowedSocket,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: ws.id },
    );
    expect(joinAck).toEqual({ ok: true, workspaceId: ws.id });

    const presenceRes = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/presence`, {
      headers: { cookie: owner.cookie },
    });
    expect(presenceRes.status).toBe(200);
    const presenceData = (await presenceRes.json()) as { items: Array<{ userId: string }> };
    expect(presenceData.items.map((item) => item.userId)).toEqual([owner.session.user.id]);
  });

  it('2. Enforces strict cross-workspace isolation across comments, presence, jobs, bugs, patches, and notifications', async () => {
    const ownerA = await registerUser('ownera@example.com', 'Owner A');
    const ownerB = await registerUser('ownerb@example.com', 'Owner B');
    const wsA = await createWorkspace(ownerA.cookie, 'Workspace A');
    const wsB = await createWorkspace(ownerB.cookie, 'Workspace B');

    const bugA = store.addBugReport({
      id: 'bug_a_1',
      workspaceId: wsA.id,
      createdByUserId: ownerA.session.user.id,
      title: 'Bug in A',
    });
    const bugB = store.addBugReport({
      id: 'bug_b_1',
      workspaceId: wsB.id,
      createdByUserId: ownerB.session.user.id,
      title: 'Bug in B',
    });
    const patchB = store.addPatchProposal({
      id: 'patch_b_1',
      workspaceId: wsB.id,
      bugReportId: bugB.id,
    });

    const sockA = connectSocket(ownerA.cookie, 'http://localhost:3000');
    const sockB = connectSocket(ownerB.cookie, 'http://localhost:3000');
    await Promise.all([waitForConnect(sockA), waitForConnect(sockB)]);

    expect(
      await emitWithAck(sockA, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsA.id }),
    ).toEqual({ ok: true, workspaceId: wsA.id });
    expect(
      await emitWithAck(sockB, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsB.id }),
    ).toEqual({ ok: true, workspaceId: wsB.id });

    const joinWsB = await emitWithAck<{ ok: boolean; code?: string }>(
      sockA,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: wsB.id },
    );
    expect(joinWsB.ok).toBe(false);
    expect(joinWsB.code).toBe('FORBIDDEN');

    const joinForeignTarget = await emitWithAck<{ ok: boolean; code?: string }>(
      sockA,
      ATLAS_SOCKET_EVENTS.TARGET_JOIN,
      { workspaceId: wsA.id, targetType: 'bug_report', targetId: bugB.id },
    );
    expect(joinForeignTarget.ok).toBe(false);
    expect(joinForeignTarget.code).toBe('NOT_FOUND');

    const joinForeignPatch = await emitWithAck<{ ok: boolean; code?: string }>(
      sockA,
      ATLAS_SOCKET_EVENTS.TARGET_JOIN,
      { workspaceId: wsA.id, targetType: 'patch_proposal', targetId: patchB.id },
    );
    expect(joinForeignPatch.ok).toBe(false);
    expect(joinForeignPatch.code).toBe('NOT_FOUND');

    const leakedEvents: string[] = [];
    for (const evt of [
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
      ATLAS_SOCKET_EVENTS.PRESENCE_STATE,
      ATLAS_SOCKET_EVENTS.JOB_STATUS,
      ATLAS_SOCKET_EVENTS.BUG_STATUS,
      ATLAS_SOCKET_EVENTS.PATCH_STATUS,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
    ]) {
      sockA.on(evt, (payload: unknown) => {
        const record = payload as { workspaceId?: string };
        if (record?.workspaceId === wsB.id) {
          leakedEvents.push(evt);
        }
      });
    }

    const sockBCommentPromise = waitForEvent<CollaborationCommentSummary>(
      sockB,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
    );
    await emitWithAck(sockB, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsB.id,
      targetType: 'bug_report',
      targetId: bugB.id,
      body: 'Comment strictly in workspace B',
    });
    await sockBCommentPromise;

    await emitWithAck(sockB, ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT, {
      workspaceId: wsB.id,
      activeTargetType: 'bug_report',
      activeTargetId: bugB.id,
    });

    const jobEvent: RealtimeJobStatusEvent = {
      workspaceId: wsB.id,
      jobId: 'job_b_1',
      jobType: 'AI_ANALYSIS',
      status: 'COMPLETED',
      repositoryId: null,
      bugReportId: bugB.id,
      attempts: 1,
      maxAttempts: 3,
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    const bugEvent: RealtimeBugStatusEvent = {
      workspaceId: wsB.id,
      bugReportId: bugB.id,
      status: 'analyzed',
      severity: 'high',
      insufficientContext: false,
      updatedAt: new Date().toISOString(),
    };
    const patchEvent: RealtimePatchStatusEvent = {
      workspaceId: wsB.id,
      bugReportId: bugB.id,
      patchId: patchB.id,
      status: 'approved',
      updatedAt: new Date().toISOString(),
    };

    const sockBNotifPromise = waitForEvent<WorkspaceNotificationSummary>(
      sockB,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
    );
    await realtimeEvents.handlePubSubMessage(
      JSON.stringify({ type: 'job:status', payload: jobEvent }),
    );
    await realtimeEvents.handlePubSubMessage(
      JSON.stringify({ type: 'bug:status', payload: bugEvent }),
    );
    realtimeEvents.emitPatchStatus(patchEvent);
    const notifB = await sockBNotifPromise;
    expect(notifB.workspaceId).toBe(wsB.id);
    expect(notifB.type).toBe('bug_status_changed');

    const sockACommentPromise = waitForEvent<CollaborationCommentSummary>(
      sockA,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
    );
    await emitWithAck(sockA, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsA.id,
      targetType: 'bug_report',
      targetId: bugA.id,
      body: 'Comment in workspace A',
    });
    const cmtA = await sockACommentPromise;
    expect(cmtA.workspaceId).toBe(wsA.id);
    expect(leakedEvents).toEqual([]);
  });

  it('3. Enforces VIEWER RBAC on REST & Socket.IO and immediately evicts sockets on demotion, removal, and logout', async () => {
    const owner = await registerUser('owner3@example.com', 'Owner Three');
    const dev = await registerUser('dev3@example.com', 'Dev Three');
    const viewer = await registerUser('viewer3@example.com', 'Viewer Three');
    const ws = await createWorkspace(owner.cookie, 'RBAC WS');
    const devMember = await addMember(owner.cookie, ws.id, 'dev3@example.com', 'DEVELOPER');
    await addMember(owner.cookie, ws.id, 'viewer3@example.com', 'VIEWER');

    const bug = store.addBugReport({
      id: 'bug_rbac_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'RBAC Bug',
    });

    const ownerSock = connectSocket(owner.cookie);
    const devSock = connectSocket(dev.cookie);
    const viewerSock = connectSocket(viewer.cookie);
    await Promise.all([
      waitForConnect(ownerSock),
      waitForConnect(devSock),
      waitForConnect(viewerSock),
    ]);

    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });
    await emitWithAck(viewerSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });

    const viewerHeartbeat = await emitWithAck<{ ok: boolean }>(
      viewerSock,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
      { workspaceId: ws.id, activeTargetType: 'bug_report', activeTargetId: bug.id },
    );
    expect(viewerHeartbeat.ok).toBe(true);

    const viewerCommentAck = await emitWithAck<{ ok: boolean; code?: string }>(
      viewerSock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      { workspaceId: ws.id, targetType: 'bug_report', targetId: bug.id, body: 'Viewer comment' },
    );
    expect(viewerCommentAck).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const viewerRestPost = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: viewer.cookie },
      body: JSON.stringify({ targetType: 'bug_report', targetId: bug.id, body: 'REST viewer' }),
    });
    expect(viewerRestPost.status).toBe(403);

    const viewerRestGet = await fetch(
      `${baseUrl}/workspaces/${ws.id}/collaboration/comments?targetType=bug_report&targetId=${bug.id}`,
      { headers: { cookie: viewer.cookie } },
    );
    expect(viewerRestGet.status).toBe(200);

    const devDemotedErrPromise = waitForEvent<{ code: string }>(
      devSock,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const demoteRes = await fetch(`${baseUrl}/workspaces/${ws.id}/members/${devMember.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ role: 'VIEWER' }),
    });
    expect(demoteRes.status).toBe(200);
    const demoteErr = await devDemotedErrPromise;
    expect(demoteErr.code).toBe('FORBIDDEN');

    const devAfterDemoteAck = await emitWithAck<{ ok: boolean; code?: string }>(
      devSock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      { workspaceId: ws.id, targetType: 'bug_report', targetId: bug.id, body: 'Post-demote' },
    );
    expect(devAfterDemoteAck).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    const devRemovedErrPromise = waitForEvent<{ code: string }>(
      devSock,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const removeRes = await fetch(`${baseUrl}/workspaces/${ws.id}/members/${devMember.id}`, {
      method: 'DELETE',
      headers: { cookie: owner.cookie },
    });
    expect(removeRes.status).toBe(204);
    expect((await devRemovedErrPromise).code).toBe('FORBIDDEN');

    let devReceivedAfterRemoval = false;
    devSock.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, () => {
      devReceivedAfterRemoval = true;
    });

    const viewerSawComment = waitForEvent<CollaborationCommentSummary>(
      viewerSock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
    );
    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
      body: 'After dev removed',
    });
    await viewerSawComment;
    expect(devReceivedAfterRemoval).toBe(false);

    const viewerDisconnectPromise = new Promise<void>((resolve) => {
      viewerSock.once('disconnect', () => resolve());
    });
    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { cookie: viewer.cookie },
    });
    expect(logoutRes.status).toBe(204);
    await viewerDisconnectPromise;
  });

  it('4. Scopes @mentions strictly to active workspace members and avoids matching email addresses', async () => {
    const owner = await registerUser('owner4@example.com', 'Owner Four');
    const alice = await registerUser('alice@example.com', 'Alice Dev');
    const outsider = await registerUser('outsider@example.com', 'Outsider');
    const wsA = await createWorkspace(owner.cookie, 'Mentions A');
    const wsB = await createWorkspace(outsider.cookie, 'Mentions B');
    await addMember(owner.cookie, wsA.id, 'alice@example.com', 'DEVELOPER');

    const bugA = store.addBugReport({
      id: 'bug_mention_1',
      workspaceId: wsA.id,
      createdByUserId: owner.session.user.id,
      title: 'Mention Bug',
    });

    const ownerSock = connectSocket(owner.cookie);
    const aliceSock = connectSocket(alice.cookie);
    const outsiderSock = connectSocket(outsider.cookie);
    await Promise.all([
      waitForConnect(ownerSock),
      waitForConnect(aliceSock),
      waitForConnect(outsiderSock),
    ]);

    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsA.id });
    await emitWithAck(aliceSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsA.id });
    await emitWithAck(outsiderSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsB.id });

    let outsiderNotified = false;
    outsiderSock.on(ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED, () => {
      outsiderNotified = true;
    });

    const noMentionRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bugA.id,
        body: 'Email foo@example.com and @outsider should not notify anyone',
        mentionedUserIds: [outsider.session.user.id],
      }),
    });
    expect(noMentionRes.status).toBe(201);
    const noMentionComment = (await noMentionRes.json()) as CollaborationCommentSummary;
    expect(noMentionComment.mentionedUserIds).toEqual([]);

    const aliceNotifPromise = waitForEvent<WorkspaceNotificationSummary>(
      aliceSock,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
    );
    const mentionRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bugA.id,
        body: 'Please inspect @alice',
      }),
    });
    expect(mentionRes.status).toBe(201);
    const mentionComment = (await mentionRes.json()) as CollaborationCommentSummary;
    expect(mentionComment.mentionedUserIds).toEqual([alice.session.user.id]);

    const aliceNotif = await aliceNotifPromise;
    expect(aliceNotif.recipientUserId).toBe(alice.session.user.id);
    expect(aliceNotif.type).toBe('comment_mention');
    expect(outsiderNotified).toBe(false);

    const ownerReplyNotifPromise = waitForEvent<WorkspaceNotificationSummary>(
      ownerSock,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
    );
    const replyRes = await fetch(`${baseUrl}/workspaces/${wsA.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bugA.id,
        parentCommentId: mentionComment.id,
        body: 'Investigating now',
      }),
    });
    expect(replyRes.status).toBe(201);
    const ownerReplyNotif = await ownerReplyNotifPromise;
    expect(ownerReplyNotif.recipientUserId).toBe(owner.session.user.id);
    expect(ownerReplyNotif.type).toBe('comment_reply');
  });

  it('5. Redacts secrets before DB persistence and Socket.IO broadcast', async () => {
    const owner = await registerUser('owner5@example.com', 'Owner Five');
    const ws = await createWorkspace(owner.cookie, 'Redaction WS');
    const bug = store.addBugReport({
      id: 'bug_secret_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Secret Bug',
    });

    const sock = connectSocket(owner.cookie);
    await waitForConnect(sock);
    await emitWithAck(sock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });

    const broadcastPromise = waitForEvent<CollaborationCommentSummary>(
      sock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
    );

    const secretPayload = [
      'Stripe sk_live_' + '1234567890abcdef123456',
      'OPENAI_API_KEY=sk-' + 'test-secret-value-9999',
      'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----',
    ].join(' | ');

    const ack = await emitWithAck<{ ok: boolean; comment?: CollaborationCommentSummary }>(
      sock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      {
        workspaceId: ws.id,
        targetType: 'bug_report',
        targetId: bug.id,
        body: secretPayload,
      },
    );
    expect(ack.ok).toBe(true);
    const broadcasted = await broadcastPromise;

    for (const text of [ack.comment!.body, broadcasted.body]) {
      expect(text).not.toContain('sk_live_' + '1234567890abcdef123456');
      expect(text).not.toContain('sk-' + 'test-secret-value-9999');
      expect(text).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
      expect(text).not.toContain('MIIEvQIBADANBgkqhkiG');
    }

    const listRes = await fetch(
      `${baseUrl}/workspaces/${ws.id}/collaboration/comments?targetType=bug_report&targetId=${bug.id}`,
      { headers: { cookie: owner.cookie } },
    );
    const listData = (await listRes.json()) as { items: CollaborationCommentSummary[] };
    expect(listData.items[0]!.body).not.toContain('sk_live_' + '1234567890abcdef123456');
    expect(listData.items[0]!.body).not.toContain('MIIEvQIBADANBgkqhkiG');
  });

  it('6. Rejects malformed Zod payloads and enforces multi-socket & comment rate limits', async () => {
    const owner = await registerUser('owner6@example.com', 'Owner Six');
    const ws = await createWorkspace(owner.cookie, 'RateLimit WS');
    const bug = store.addBugReport({
      id: 'bug_rate_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Rate Limit Bug',
    });

    const sock1 = connectSocket(owner.cookie);
    const sock2 = connectSocket(owner.cookie);
    await Promise.all([waitForConnect(sock1), waitForConnect(sock2)]);

    const badExtraField = await emitWithAck<{ ok: boolean; code?: string }>(
      sock1,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: ws.id, extra: 'nope' },
    );
    expect(badExtraField).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const badHeartbeat = await emitWithAck<{ ok: boolean; code?: string }>(
      sock1,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
      { workspaceId: ws.id, activeTargetType: 'bug_report', activeTargetId: null },
    );
    expect(badHeartbeat).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const badRestComment = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        targetType: 'bug_report',
        targetId: bug.id,
        body: 'hello\u0007world',
      }),
    });
    expect(badRestComment.status).toBe(400);

    for (let i = 0; i < 4; i += 1) {
      const okRes = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: owner.cookie },
        body: JSON.stringify({ targetType: 'bug_report', targetId: bug.id, body: `Msg ${i}` }),
      });
      expect(okRes.status).toBe(201);
    }
    const limitedRest = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ targetType: 'bug_report', targetId: bug.id, body: 'Msg 5' }),
    });
    expect(limitedRest.status).toBe(429);

    rateLimiter.reset();
    for (let i = 0; i < 6; i += 1) {
      const ack1 = await emitWithAck<{ ok: boolean }>(sock1, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, {
        workspaceId: ws.id,
      });
      expect(ack1.ok).toBe(true);
    }
    for (let i = 0; i < 6; i += 1) {
      const ack2 = await emitWithAck<{ ok: boolean }>(sock2, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, {
        workspaceId: ws.id,
      });
      expect(ack2.ok).toBe(true);
    }
    const overflowAck = await emitWithAck<{ ok: boolean; code?: string }>(
      sock2,
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      { workspaceId: ws.id },
    );
    expect(overflowAck).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
  });

  it('7. Enforces presence target validation, TTL expiry, and strictly user-scoped notification read state', async () => {
    let nowMs = 1_000_000;
    const ttlStore = new InMemoryPresenceStore(45, () => nowMs);
    await ttlStore.upsert({
      workspaceId: 'ws_ttl',
      userId: 'usr_1',
      socketId: 'sock_1',
      displayName: 'User One',
      email: 'one@example.com',
      role: 'DEVELOPER',
    });
    expect((await ttlStore.getOnlineUsers('ws_ttl')).length).toBe(1);
    nowMs += 30_000;
    await ttlStore.upsert({
      workspaceId: 'ws_ttl',
      userId: 'usr_1',
      socketId: 'sock_1',
      displayName: 'User One',
      email: 'one@example.com',
      role: 'DEVELOPER',
    });
    nowMs += 30_000;
    expect((await ttlStore.getOnlineUsers('ws_ttl')).length).toBe(1);
    nowMs += 20_000;
    expect((await ttlStore.getOnlineUsers('ws_ttl')).length).toBe(0);

    const owner = await registerUser('owner7@example.com', 'Owner Seven');
    const dev = await registerUser('dev7@example.com', 'Dev Seven');
    const wsA = await createWorkspace(owner.cookie, 'Presence A');
    const wsB = await createWorkspace(owner.cookie, 'Presence B');
    await addMember(owner.cookie, wsA.id, 'dev7@example.com', 'DEVELOPER');

    const bugA = store.addBugReport({
      id: 'bug_pres_a',
      workspaceId: wsA.id,
      createdByUserId: owner.session.user.id,
      title: 'Bug A',
    });
    const bugB = store.addBugReport({
      id: 'bug_pres_b',
      workspaceId: wsB.id,
      createdByUserId: owner.session.user.id,
      title: 'Bug B',
    });

    const devSock = connectSocket(dev.cookie);
    await waitForConnect(devSock);
    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsA.id });

    const badHeartbeat = await emitWithAck<{ ok: boolean; code?: string }>(
      devSock,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
      { workspaceId: wsA.id, activeTargetType: 'bug_report', activeTargetId: bugB.id },
    );
    expect(badHeartbeat).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const okHeartbeat = await emitWithAck<{
      ok: boolean;
      items?: Array<{ userId: string; activeTargetId?: string | null }>;
    }>(devSock, ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT, {
      workspaceId: wsA.id,
      activeTargetType: 'bug_report',
      activeTargetId: bugA.id,
    });
    expect(okHeartbeat.ok).toBe(true);
    expect(okHeartbeat.items?.[0]?.activeTargetId).toBe(bugA.id);

    const devNotifPromise = waitForEvent<WorkspaceNotificationSummary>(
      devSock,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
    );
    await collaborationService.createComment(
      wsA.id,
      {
        userId: owner.session.user.id,
        email: owner.session.user.email,
        displayName: owner.session.user.displayName,
        sessionId: owner.session.sessionId,
        sessionExpiresAt: Date.parse(owner.session.expiresAt),
      },
      {
        targetType: 'bug_report',
        targetId: bugA.id,
        body: 'Ping @dev7@example.com',
      },
    );
    const devNotif = await devNotifPromise;

    const crossUserRead = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/collaboration/notifications/read`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: owner.cookie },
        body: JSON.stringify({ notificationIds: [devNotif.id] }),
      },
    );
    expect(crossUserRead.status).toBe(404);

    const unreadRes = await fetch(
      `${baseUrl}/workspaces/${wsA.id}/collaboration/notifications?unreadOnly=true`,
      { headers: { cookie: dev.cookie } },
    );
    expect(unreadRes.status).toBe(200);
    const unreadBody = (await unreadRes.json()) as {
      items: WorkspaceNotificationSummary[];
      unreadCount: number;
    };
    expect(unreadBody.unreadCount).toBe(1);
    expect(unreadBody.items[0]!.id).toBe(devNotif.id);

    const updatedPromise = waitForEvent<{
      workspaceId: string;
      updatedCount: number;
      unreadCount: number;
    }>(devSock, ATLAS_SOCKET_EVENTS.NOTIFICATION_UPDATED);
    const markAck = await emitWithAck<{
      ok: boolean;
      updatedCount?: number;
      unreadCount?: number;
    }>(devSock, ATLAS_SOCKET_EVENTS.NOTIFICATION_MARK_READ, {
      workspaceId: wsA.id,
      notificationId: devNotif.id,
    });
    expect(markAck).toMatchObject({ ok: true, updatedCount: 1, unreadCount: 0 });
    const updatedEvent = await updatedPromise;
    expect(updatedEvent).toMatchObject({ workspaceId: wsA.id, updatedCount: 1, unreadCount: 0 });
  });

  it('8. Blocks cross-workspace parentCommentId, mentionedUserIds, notification:mark_read, and preserves dual-workspace room isolation', async () => {
    const dualUser = await registerUser('dual8@example.com', 'Dual User');
    const otherB = await registerUser('otherb8@example.com', 'Other B');
    const wsA = await createWorkspace(dualUser.cookie, 'Dual WS A');
    const wsB = await createWorkspace(otherB.cookie, 'Dual WS B');
    await addMember(otherB.cookie, wsB.id, 'dual8@example.com', 'DEVELOPER');

    const bugA1 = store.addBugReport({
      id: 'bug_8_a1',
      workspaceId: wsA.id,
      createdByUserId: dualUser.session.user.id,
      title: 'Bug A1',
    });
    const bugA2 = store.addBugReport({
      id: 'bug_8_a2',
      workspaceId: wsA.id,
      createdByUserId: dualUser.session.user.id,
      title: 'Bug A2',
    });
    const bugB = store.addBugReport({
      id: 'bug_8_b1',
      workspaceId: wsB.id,
      createdByUserId: otherB.session.user.id,
      title: 'Bug B1',
    });

    const sockDual = connectSocket(dualUser.cookie, 'http://localhost:3000');
    const sockOtherB = connectSocket(otherB.cookie, 'http://localhost:3000');
    await Promise.all([waitForConnect(sockDual), waitForConnect(sockOtherB)]);

    expect(
      await emitWithAck(sockDual, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsA.id }),
    ).toEqual({ ok: true, workspaceId: wsA.id });
    expect(
      await emitWithAck(sockDual, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsB.id }),
    ).toEqual({ ok: true, workspaceId: wsB.id });
    expect(
      await emitWithAck(sockOtherB, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: wsB.id }),
    ).toEqual({ ok: true, workspaceId: wsB.id });

    const dualNotifInBPromise = waitForEvent<WorkspaceNotificationSummary>(
      sockDual,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
      (n) => n.workspaceId === wsB.id,
    );
    const parentInBAck = await emitWithAck<{
      ok: boolean;
      comment?: CollaborationCommentSummary;
    }>(sockOtherB, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsB.id,
      targetType: 'bug_report',
      targetId: bugB.id,
      body: 'Parent in B @dual8',
    });
    expect(parentInBAck.ok).toBe(true);
    const notifInB = await dualNotifInBPromise;

    const crossWsParentAck = await emitWithAck<{ ok: boolean; code?: string }>(
      sockDual,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      {
        workspaceId: wsA.id,
        targetType: 'bug_report',
        targetId: bugA1.id,
        parentCommentId: parentInBAck.comment!.id,
        body: 'Cross-workspace reply attempt',
      },
    );
    expect(crossWsParentAck).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const parentInA1Ack = await emitWithAck<{
      ok: boolean;
      comment?: CollaborationCommentSummary;
    }>(sockDual, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsA.id,
      targetType: 'bug_report',
      targetId: bugA1.id,
      body: 'Parent in A1',
    });
    expect(parentInA1Ack.ok).toBe(true);

    const crossTargetParentAck = await emitWithAck<{ ok: boolean; code?: string }>(
      sockDual,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      {
        workspaceId: wsA.id,
        targetType: 'bug_report',
        targetId: bugA2.id,
        parentCommentId: parentInA1Ack.comment!.id,
        body: 'Cross-bug reply attempt',
      },
    );
    expect(crossTargetParentAck).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const foreignMentionAck = await emitWithAck<{
      ok: boolean;
      comment?: CollaborationCommentSummary;
    }>(sockDual, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsA.id,
      targetType: 'bug_report',
      targetId: bugA1.id,
      body: 'Attempt foreign mention via socket',
      mentionedUserIds: [otherB.session.user.id],
    });
    expect(foreignMentionAck.ok).toBe(true);
    expect(foreignMentionAck.comment!.mentionedUserIds).toEqual([]);

    const crossWsMarkAck = await emitWithAck<{ ok: boolean; code?: string }>(
      sockDual,
      ATLAS_SOCKET_EVENTS.NOTIFICATION_MARK_READ,
      {
        workspaceId: wsA.id,
        notificationId: notifInB.id,
      },
    );
    expect(crossWsMarkAck).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const wsBNotifsRes = await fetch(
      `${baseUrl}/workspaces/${wsB.id}/collaboration/notifications?unreadOnly=true`,
      { headers: { cookie: dualUser.cookie } },
    );
    expect(wsBNotifsRes.status).toBe(200);
    const wsBNotifs = (await wsBNotifsRes.json()) as { unreadCount: number };
    expect(wsBNotifs.unreadCount).toBe(1);

    rateLimiter.reset();
    await emitWithAck(sockDual, ATLAS_SOCKET_EVENTS.WORKSPACE_LEAVE, { workspaceId: wsA.id });
    const receivedWsACommentsAfterLeave: string[] = [];
    sockDual.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, (raw: unknown) => {
      const c = raw as CollaborationCommentSummary;
      if (c.workspaceId === wsA.id) {
        receivedWsACommentsAfterLeave.push(c.id);
      }
    });

    await collaborationService.createComment(
      wsA.id,
      {
        userId: dualUser.session.user.id,
        email: dualUser.session.user.email,
        displayName: dualUser.session.user.displayName,
        sessionId: dualUser.session.sessionId,
        sessionExpiresAt: Date.parse(dualUser.session.expiresAt),
      },
      { targetType: 'bug_report', targetId: bugA1.id, body: 'After leaving wsA' },
    );

    const wsBCommentPromise = waitForEvent<CollaborationCommentSummary>(
      sockDual,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
      (c) => c.workspaceId === wsB.id,
    );
    await emitWithAck(sockOtherB, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: wsB.id,
      targetType: 'bug_report',
      targetId: bugB.id,
      body: 'Still receiving wsB events',
    });
    const wsBComment = await wsBCommentPromise;
    expect(wsBComment.workspaceId).toBe(wsB.id);
    expect(receivedWsACommentsAfterLeave).toEqual([]);
  });

  it('9. Evicts ALL open idle sockets for a user on removal/demotion, isolates logout by sessionId, and disconnects expired sessions on next emit', async () => {
    const owner = await registerUser('owner9@example.com', 'Owner Nine');
    const dev = await registerUser('dev9@example.com', 'Dev Nine');
    const ws = await createWorkspace(owner.cookie, 'MultiSocket Evict WS');
    const devMember = await addMember(owner.cookie, ws.id, 'dev9@example.com', 'DEVELOPER');

    const bug = store.addBugReport({
      id: 'bug_9_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Eviction Bug',
    });

    const login2Res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dev9@example.com', password: 'StrongPassword123!' }),
    });
    expect(login2Res.status).toBe(200);
    const devCookie2 = login2Res.headers.get('set-cookie')!.split(';')[0]!;
    const devSession2 = (await login2Res.json()) as AuthSessionInfo;

    const ownerSock = connectSocket(owner.cookie);
    const devSock1 = connectSocket(dev.cookie);
    const devSock2 = connectSocket(dev.cookie);
    const devSockOtherSession = connectSocket(devCookie2);

    await Promise.all([
      waitForConnect(ownerSock),
      waitForConnect(devSock1),
      waitForConnect(devSock2),
      waitForConnect(devSockOtherSession),
    ]);

    for (const s of [ownerSock, devSock1, devSock2, devSockOtherSession]) {
      expect(
        await emitWithAck(s, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id }),
      ).toMatchObject({ ok: true });
    }
    await emitWithAck(devSock1, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });
    await emitWithAck(devSock2, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });

    const err1 = waitForEvent<{ code: string }>(devSock1, ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR);
    const err2 = waitForEvent<{ code: string }>(devSock2, ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR);
    const err3 = waitForEvent<{ code: string }>(
      devSockOtherSession,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const demoteRes = await fetch(`${baseUrl}/workspaces/${ws.id}/members/${devMember.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ role: 'VIEWER' }),
    });
    expect(demoteRes.status).toBe(200);
    expect((await err1).code).toBe('FORBIDDEN');
    expect((await err2).code).toBe('FORBIDDEN');
    expect((await err3).code).toBe('FORBIDDEN');

    for (const s of [devSock1, devSock2]) {
      const ack = await emitWithAck<{ ok: boolean; code?: string }>(
        s,
        ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
        { workspaceId: ws.id, targetType: 'bug_report', targetId: bug.id, body: 'Blocked' },
      );
      expect(ack).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }

    await emitWithAck(devSock1, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(devSock2, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });

    const remErr1 = waitForEvent<{ code: string }>(
      devSock1,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const remErr2 = waitForEvent<{ code: string }>(
      devSock2,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const removeRes = await fetch(`${baseUrl}/workspaces/${ws.id}/members/${devMember.id}`, {
      method: 'DELETE',
      headers: { cookie: owner.cookie },
    });
    expect(removeRes.status).toBe(204);
    expect((await remErr1).code).toBe('FORBIDDEN');
    expect((await remErr2).code).toBe('FORBIDDEN');

    let leakedToDev = 0;
    devSock1.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, () => {
      leakedToDev += 1;
    });
    devSock2.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, () => {
      leakedToDev += 1;
    });

    const ownerCommentPromise = waitForEvent<CollaborationCommentSummary>(
      ownerSock,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATED,
    );
    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
      body: 'Broadcast after removal',
    });
    await ownerCommentPromise;
    expect(leakedToDev).toBe(0);

    const presenceRes = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/presence`, {
      headers: { cookie: owner.cookie },
    });
    const presenceBody = (await presenceRes.json()) as { items: Array<{ userId: string }> };
    expect(presenceBody.items.map((p) => p.userId)).toEqual([owner.session.user.id]);

    const disc1 = new Promise<void>((resolve) => devSock1.once('disconnect', () => resolve()));
    const disc2 = new Promise<void>((resolve) => devSock2.once('disconnect', () => resolve()));
    const logout1Res = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { cookie: dev.cookie },
    });
    expect(logout1Res.status).toBe(204);
    await Promise.all([disc1, disc2]);
    expect(devSockOtherSession.connected).toBe(true);

    store.sessions.get(devSession2.sessionId)!.expiresAt = new Date(Date.now() - 1000);
    const expiredErrPromise = waitForEvent<{ code: string }>(
      devSockOtherSession,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const discOther = new Promise<void>((resolve) =>
      devSockOtherSession.once('disconnect', () => resolve()),
    );
    const expiredAck = await emitWithAck<{ ok: boolean; code?: string }>(
      devSockOtherSession,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
      { workspaceId: ws.id },
    );
    expect(expiredAck).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect((await expiredErrPromise).code).toBe('UNAUTHORIZED');
    await discOther;
  }, 10000);

  it('10. Enforces shared per-user sliding window across mixed socket events & comments and recovers after window expiry', async () => {
    const owner = await registerUser('owner10@example.com', 'Owner Ten');
    const ws = await createWorkspace(owner.cookie, 'RateLimit Multi WS');
    const bug = store.addBugReport({
      id: 'bug_10_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Mixed Rate Limit Bug',
    });

    const sock1 = connectSocket(owner.cookie);
    const sock2 = connectSocket(owner.cookie);
    await Promise.all([waitForConnect(sock1), waitForConnect(sock2)]);

    for (let i = 0; i < 2; i += 1) {
      const ack1 = await emitWithAck<{ ok: boolean }>(sock1, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
        workspaceId: ws.id,
        targetType: 'bug_report',
        targetId: bug.id,
        body: `S1-${i}`,
      });
      expect(ack1.ok).toBe(true);

      const ack2 = await emitWithAck<{ ok: boolean }>(sock2, ATLAS_SOCKET_EVENTS.COMMENT_CREATE, {
        workspaceId: ws.id,
        targetType: 'bug_report',
        targetId: bug.id,
        body: `S2-${i}`,
      });
      expect(ack2.ok).toBe(true);
    }

    const restOverflow = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ targetType: 'bug_report', targetId: bug.id, body: 'REST overflow' }),
    });
    expect(restOverflow.status).toBe(429);

    const sockOverflow = await emitWithAck<{ ok: boolean; code?: string }>(
      sock1,
      ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      {
        workspaceId: ws.id,
        targetType: 'bug_report',
        targetId: bug.id,
        body: 'Socket overflow',
      },
    );
    expect(sockOverflow).toMatchObject({ ok: false, code: 'RATE_LIMITED' });

    rateLimiter.reset();
    for (let i = 0; i < 4; i += 1) {
      expect(
        await emitWithAck<{ ok: boolean }>(sock1, ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT, {
          workspaceId: ws.id,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await emitWithAck<{ ok: boolean }>(sock2, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
          workspaceId: ws.id,
          targetType: 'bug_report',
          targetId: bug.id,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await emitWithAck<{ ok: boolean }>(sock2, ATLAS_SOCKET_EVENTS.TARGET_LEAVE, {
          workspaceId: ws.id,
          targetType: 'bug_report',
          targetId: bug.id,
        }),
      ).toMatchObject({ ok: true });
    }
    const mixedOverflow = await emitWithAck<{ ok: boolean; code?: string }>(
      sock1,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
      { workspaceId: ws.id },
    );
    expect(mixedOverflow).toMatchObject({ ok: false, code: 'RATE_LIMITED' });

    let fakeNow = 100_000;
    const deterministicLimiter = new CollaborationRateLimiter(env, () => fakeNow);
    for (let i = 0; i < env.collaboration.rateLimitMaxEvents; i += 1) {
      expect(deterministicLimiter.consumeSocketEvent('u1', i % 2 === 0 ? 's1' : 's2').allowed).toBe(
        true,
      );
    }
    const blocked = deterministicLimiter.consumeSocketEvent('u1', 's3');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);

    fakeNow += env.collaboration.rateLimitWindowMs + 1;
    expect(deterministicLimiter.consumeSocketEvent('u1', 's3').allowed).toBe(true);
  });

  it('11. Prevents email false positives for member emails, disambiguates local-parts, and deduplicates self-replies & duplicate mentions', async () => {
    const owner = await registerUser('owner11@example.com', 'Owner Eleven');
    const alice = await registerUser('alice11@example.com', 'Alice Eleven');
    const bobA = await registerUser('bob@alpha.example', 'Bob Alpha');
    const bobB = await registerUser('bob@beta.example', 'Bob Beta');
    const ws = await createWorkspace(owner.cookie, 'Mention Edge WS');
    await addMember(owner.cookie, ws.id, 'alice11@example.com', 'DEVELOPER');
    await addMember(owner.cookie, ws.id, 'bob@alpha.example', 'DEVELOPER');
    await addMember(owner.cookie, ws.id, 'bob@beta.example', 'DEVELOPER');

    const bug = store.addBugReport({
      id: 'bug_11_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Mention Edge Bug',
    });

    const ownerAuth = {
      userId: owner.session.user.id,
      email: owner.session.user.email,
      displayName: owner.session.user.displayName,
      sessionId: owner.session.sessionId,
      sessionExpiresAt: Date.parse(owner.session.expiresAt),
    };
    const aliceAuth = {
      userId: alice.session.user.id,
      email: alice.session.user.email,
      displayName: alice.session.user.displayName,
      sessionId: alice.session.sessionId,
      sessionExpiresAt: Date.parse(alice.session.expiresAt),
    };

    const plainEmailComment = await collaborationService.createComment(ws.id, ownerAuth, {
      targetType: 'bug_report',
      targetId: bug.id,
      body: 'Reach out to alice11@example.com and check @bob (ambiguous local-part)',
    });
    expect(plainEmailComment.mentionedUserIds).toEqual([]);
    expect(
      (await collaborationService.listNotifications(ws.id, alice.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);
    expect(
      (await collaborationService.listNotifications(ws.id, bobA.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);
    expect(
      (await collaborationService.listNotifications(ws.id, bobB.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);

    rateLimiter.reset();
    const dedupedComment = await collaborationService.createComment(ws.id, ownerAuth, {
      targetType: 'bug_report',
      targetId: bug.id,
      body: 'Paging (@alice11.), @alice11@example.com, @bob@beta.example, and @owner11',
      mentionedUserIds: [alice.session.user.id, alice.session.user.id],
    });
    expect(dedupedComment.mentionedUserIds).toEqual([
      alice.session.user.id,
      bobB.session.user.id,
      owner.session.user.id,
    ]);
    const aliceNotifsAfter = await collaborationService.listNotifications(
      ws.id,
      alice.session.user.id,
      { limit: 50 },
    );
    expect(aliceNotifsAfter.total).toBe(1);
    expect(aliceNotifsAfter.items[0]!.type).toBe('comment_mention');
    expect(
      (await collaborationService.listNotifications(ws.id, bobB.session.user.id, { limit: 50 }))
        .total,
    ).toBe(1);
    expect(
      (await collaborationService.listNotifications(ws.id, bobA.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);
    expect(
      (await collaborationService.listNotifications(ws.id, owner.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);

    await collaborationService.createComment(ws.id, ownerAuth, {
      targetType: 'bug_report',
      targetId: bug.id,
      parentCommentId: dedupedComment.id,
      body: 'Self follow-up note',
    });
    expect(
      (await collaborationService.listNotifications(ws.id, owner.session.user.id, { limit: 50 }))
        .total,
    ).toBe(0);

    await collaborationService.createComment(ws.id, aliceAuth, {
      targetType: 'bug_report',
      targetId: bug.id,
      parentCommentId: dedupedComment.id,
      body: 'Thanks @owner11, confirmed!',
    });
    const ownerNotifs = await collaborationService.listNotifications(ws.id, owner.session.user.id, {
      limit: 50,
    });
    expect(ownerNotifs.total).toBe(1);
    expect(ownerNotifs.items[0]!.type).toBe('comment_mention');
  });

  it('12. Handles RedisPresenceStore TTL/multi-socket cleanup, malformed Pub/Sub payloads, and socket reconnect/rejoin', async () => {
    const kv = new Map<string, { value: string; expiresAtMs: number }>();
    const sets = new Map<string, Set<string>>();
    let redisNowMs = 5_000_000;

    const fakeRedisClient = {
      smembers: async (key: string) => Array.from(sets.get(key) ?? []),
      mget: async (...keys: string[]) =>
        keys.map((k) => {
          const entry = kv.get(k);
          if (!entry || entry.expiresAtMs <= redisNowMs) {
            kv.delete(k);
            return null;
          }
          return entry.value;
        }),
      srem: async (key: string, ...members: string[]) => {
        const s = sets.get(key);
        if (!s) return 0;
        let removed = 0;
        for (const m of members) {
          if (s.delete(m)) removed += 1;
        }
        return removed;
      },
      del: async (...keys: string[]) => {
        let removed = 0;
        for (const k of keys) {
          if (kv.delete(k) || sets.delete(k)) removed += 1;
        }
        return removed;
      },
      pipeline: () => {
        const ops: Array<() => void> = [];
        const p = {
          set: (key: string, value: string, _ex: string, ttlSeconds: number) => {
            ops.push(() => {
              kv.set(key, { value, expiresAtMs: redisNowMs + ttlSeconds * 1000 });
            });
            return p;
          },
          sadd: (key: string, member: string) => {
            ops.push(() => {
              let s = sets.get(key);
              if (!s) {
                s = new Set();
                sets.set(key, s);
              }
              s.add(member);
            });
            return p;
          },
          expire: () => p,
          del: (key: string) => {
            ops.push(() => {
              kv.delete(key);
              sets.delete(key);
            });
            return p;
          },
          srem: (key: string, member: string) => {
            ops.push(() => {
              sets.get(key)?.delete(member);
            });
            return p;
          },
          exec: async () => {
            for (const op of ops) op();
            return [];
          },
        };
        return p;
      },
      quit: async () => 'OK',
      disconnect: () => {},
    };

    const redisPresence = new RedisPresenceStore('redis://127.0.0.1:6379', 45);
    (redisPresence as unknown as { redis: typeof fakeRedisClient }).redis = fakeRedisClient;

    await redisPresence.upsert({
      workspaceId: 'ws_r1',
      userId: 'u_1',
      socketId: 's_1',
      displayName: 'Alice',
      email: 'alice@example.com',
      role: 'DEVELOPER',
      activeTargetType: 'bug_report',
      activeTargetId: 'bug_1',
    });
    await redisPresence.upsert({
      workspaceId: 'ws_r1',
      userId: 'u_1',
      socketId: 's_2',
      displayName: 'Alice',
      email: 'alice@example.com',
      role: 'DEVELOPER',
      activeTargetType: null,
      activeTargetId: null,
    });
    await redisPresence.upsert({
      workspaceId: 'ws_r2',
      userId: 'u_1',
      socketId: 's_1',
      displayName: 'Alice',
      email: 'alice@example.com',
      role: 'OWNER',
    });

    sets.get('atlas:presence:ws:ws_r1:members')!.add('{not-json');
    sets.get('atlas:presence:ws:ws_r1:members')!.add('null');
    sets.get('atlas:presence:ws:ws_r1:members')!.add('{}');
    sets.get('atlas:presence:ws:ws_r1:members')!.add(JSON.stringify({ u: 'u_bad', s: 's_bad' }));
    kv.set('atlas:presence:ws:ws_r1:u:u_bad:s:s_bad', {
      value: '{corrupt-json',
      expiresAtMs: redisNowMs + 45_000,
    });
    sets.get('atlas:presence:ws:ws_r1:members')!.add(JSON.stringify({ u: 'u_null', s: 's_null' }));
    kv.set('atlas:presence:ws:ws_r1:u:u_null:s:s_null', {
      value: 'null',
      expiresAtMs: redisNowMs + 45_000,
    });
    sets
      .get('atlas:presence:ws:ws_r1:members')!
      .add(JSON.stringify({ u: 'u_empty', s: 's_empty' }));
    kv.set('atlas:presence:ws:ws_r1:u:u_empty:s:s_empty', {
      value: '{}',
      expiresAtMs: redisNowMs + 45_000,
    });

    sets.get('atlas:presence:sock:s_1')!.add('null');
    sets.get('atlas:presence:sock:s_1')!.add('{}');

    const onlineR1 = await redisPresence.getOnlineUsers('ws_r1');
    expect(onlineR1).toHaveLength(1);
    expect(onlineR1[0]!.activeTargetId).toBe('bug_1');
    expect(sets.get('atlas:presence:ws:ws_r1:members')!.has('{not-json')).toBe(false);
    expect(sets.get('atlas:presence:ws:ws_r1:members')!.has('null')).toBe(false);
    expect(sets.get('atlas:presence:ws:ws_r1:members')!.has('{}')).toBe(false);
    expect(kv.has('atlas:presence:ws:ws_r1:u:u_null:s:s_null')).toBe(false);
    expect(kv.has('atlas:presence:ws:ws_r1:u:u_empty:s:s_empty')).toBe(false);

    const affected = await redisPresence.removeSocketFromAll('s_1');
    expect(affected.sort()).toEqual(['ws_r1', 'ws_r2']);
    expect((await redisPresence.getOnlineUsers('ws_r1')).map((u) => u.userId)).toEqual(['u_1']);
    expect(await redisPresence.getOnlineUsers('ws_r2')).toEqual([]);

    redisNowMs += 46_000;
    expect(await redisPresence.getOnlineUsers('ws_r1')).toEqual([]);
    expect(sets.get('atlas:presence:ws:ws_r1:members')!.size).toBe(0);
    await redisPresence.close();

    const owner = await registerUser('owner12@example.com', 'Owner Twelve');
    const ws = await createWorkspace(owner.cookie, 'Reconnect WS');
    const bug = store.addBugReport({
      id: 'bug_12_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Reconnect Bug',
    });

    const sockA = connectSocket(owner.cookie);
    await waitForConnect(sockA);
    await emitWithAck(sockA, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(sockA, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });

    for (const malformed of [
      '{not-json',
      'null',
      '123',
      JSON.stringify({ type: 'unknown:event', payload: {} }),
      JSON.stringify({ type: 'job:status', payload: { workspaceId: ws.id, attempts: -1 } }),
      JSON.stringify({ type: 'bug:status', payload: { workspaceId: ws.id, status: 'bogus' } }),
      JSON.stringify({ type: 'patch:status', payload: { workspaceId: ws.id } }),
    ]) {
      await expect(realtimeEvents.handlePubSubMessage(malformed)).resolves.toBeUndefined();
    }

    const jobPromise = waitForEvent<RealtimeJobStatusEvent>(sockA, ATLAS_SOCKET_EVENTS.JOB_STATUS);
    await realtimeEvents.handlePubSubMessage(
      JSON.stringify({
        type: 'job:status',
        payload: {
          workspaceId: ws.id,
          jobId: 'job_12_1',
          jobType: 'AI_ANALYSIS',
          status: 'FAILED',
          repositoryId: null,
          bugReportId: bug.id,
          attempts: 1,
          maxAttempts: 3,
          errorCode: 'PROVIDER_ERR',
          errorMessage: 'Failed with sk_live_' + '1234567890abcdef123456',
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    const jobEvt = await jobPromise;
    expect(jobEvt.errorMessage).not.toContain('sk_live_' + '1234567890abcdef123456');

    const presenceAfterDisconnect = waitForEvent<{ items: Array<{ userId: string }> }>(
      sockA,
      ATLAS_SOCKET_EVENTS.PRESENCE_STATE,
    );
    void presenceAfterDisconnect.catch(() => {});
    sockA.disconnect();
    await new Promise((r) => setTimeout(r, 80));

    const presAfterDisc = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/presence`, {
      headers: { cookie: owner.cookie },
    });
    expect(((await presAfterDisc.json()) as { items: unknown[] }).items).toHaveLength(0);

    const sockRejoined = connectSocket(owner.cookie);
    await waitForConnect(sockRejoined);
    await emitWithAck(sockRejoined, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(sockRejoined, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });

    const presAfterRejoin = await fetch(`${baseUrl}/workspaces/${ws.id}/collaboration/presence`, {
      headers: { cookie: owner.cookie },
    });
    expect(
      ((await presAfterRejoin.json()) as { items: Array<{ userId: string }> }).items.map(
        (i) => i.userId,
      ),
    ).toEqual([owner.session.user.id]);

    const bugStatusPromise = waitForEvent<RealtimeBugStatusEvent>(
      sockRejoined,
      ATLAS_SOCKET_EVENTS.BUG_STATUS,
    );
    realtimeEvents.emitBugStatus({
      workspaceId: ws.id,
      bugReportId: bug.id,
      status: 'analyzing',
      severity: 'high',
      insufficientContext: false,
      updatedAt: new Date().toISOString(),
    });
    const bugEvt = await bugStatusPromise;
    expect(bugEvt.bugReportId).toBe(bug.id);
  });

  it('13. Publishes cross-replica eviction control events and handles them locally without duplicate presence mutations', async () => {
    const published: Array<{ channel: string; message: string }> = [];
    const fakePublisher = {
      publish: vi.fn(async (channel: string, message: string) => {
        published.push({ channel, message });
        return 1;
      }),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    };
    (realtimeEvents as unknown as { publisher: typeof fakePublisher | null }).publisher =
      fakePublisher;

    try {
      await realtimeEvents.evictWorkspaceUser('ws_cross_1', 'usr_cross_1', 'Demoted');
      await realtimeEvents.evictSession('ses_cross_1');

      expect(published).toHaveLength(2);
      expect(published[0]!.channel).toBe(ATLAS_REALTIME_CHANNEL);
      expect(JSON.parse(published[0]!.message)).toEqual({
        type: 'control:evict_workspace_user',
        payload: {
          workspaceId: 'ws_cross_1',
          userId: 'usr_cross_1',
          reason: 'Demoted',
        },
      });
      expect(published[1]!.channel).toBe(ATLAS_REALTIME_CHANNEL);
      expect(JSON.parse(published[1]!.message)).toEqual({
        type: 'control:evict_session',
        payload: {
          sessionId: 'ses_cross_1',
        },
      });

      const replica2Presence: PresenceStorePort = {
        upsert: vi.fn(async () => undefined),
        removeSocket: vi.fn(async () => undefined),
        removeSocketFromAll: vi.fn(async () => ['ws_cross_1']),
        removeUserFromWorkspace: vi.fn(async () => undefined),
        getOnlineUsers: vi.fn(async () => []),
      };
      const replica2 = new RealtimeEventsService(env, replica2Presence);

      const leftRooms: string[] = [];
      const emittedOnSock1: Array<{ event: string; payload: unknown }> = [];
      const emittedOnSock2: Array<{ event: string; payload: unknown }> = [];
      const disconnectedSockets: string[] = [];

      const mockSock1 = {
        id: 'r2_sock_1',
        data: {
          auth: {
            userId: 'usr_cross_1',
            email: 'u1@example.com',
            displayName: 'U1',
            sessionId: 'ses_cross_1',
            sessionExpiresAt: Date.now() + 60_000,
          },
          sessionExpiresAt: Date.now() + 60_000,
        },
        rooms: new Set(['r2_sock_1', 'workspace:ws_cross_1', 'user:ws_cross_1:usr_cross_1']),
        leave: vi.fn(async (room: string) => {
          leftRooms.push(room);
          mockSock1.rooms.delete(room);
        }),
        emit: vi.fn((event: string, payload: unknown) => {
          emittedOnSock1.push({ event, payload });
          return true;
        }),
        disconnect: vi.fn(() => {
          disconnectedSockets.push('r2_sock_1');
        }),
      };

      const mockSock2 = {
        id: 'r2_sock_2',
        data: {
          auth: {
            userId: 'usr_other',
            email: 'other@example.com',
            displayName: 'Other',
            sessionId: 'ses_other',
            sessionExpiresAt: Date.now() + 60_000,
          },
          sessionExpiresAt: Date.now() + 60_000,
        },
        rooms: new Set(['r2_sock_2', 'workspace:ws_cross_1']),
        leave: vi.fn(async () => undefined),
        emit: vi.fn((event: string, payload: unknown) => {
          emittedOnSock2.push({ event, payload });
          return true;
        }),
        disconnect: vi.fn(() => {
          disconnectedSockets.push('r2_sock_2');
        }),
      };

      const mockNamespace = {
        sockets: new Map<string, unknown>([
          ['r2_sock_1', mockSock1],
          ['r2_sock_2', mockSock2],
        ]),
        adapter: {
          rooms: new Map<string, Set<string>>([
            ['workspace:ws_cross_1', new Set(['r2_sock_1', 'r2_sock_2'])],
          ]),
        },
      };
      replica2.setServer(mockNamespace as never);

      await replica2.handlePubSubMessage(published[0]!.message);
      expect(leftRooms.sort()).toEqual(['user:ws_cross_1:usr_cross_1', 'workspace:ws_cross_1']);
      expect(emittedOnSock1).toContainEqual({
        event: ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
        payload: { code: 'FORBIDDEN', message: 'Demoted' },
      });
      expect(replica2Presence.removeUserFromWorkspace).not.toHaveBeenCalled();
      expect(emittedOnSock2).toEqual([]);

      await replica2.handlePubSubMessage(published[1]!.message);
      expect(disconnectedSockets).toEqual(['r2_sock_1']);
      expect(emittedOnSock1).toContainEqual({
        event: ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
        payload: { code: 'UNAUTHORIZED', message: 'Session expired or revoked' },
      });
      expect(replica2Presence.removeSocketFromAll).not.toHaveBeenCalled();
      expect(emittedOnSock2).toEqual([]);
    } finally {
      (realtimeEvents as unknown as { publisher: null }).publisher = null;
    }
  });

  it('14. Blocks synchronous broadcasts to expired sockets, disconnects on session expiry timer, and cleans up timers on disconnect', async () => {
    const owner = await registerUser('owner14@example.com', 'Owner Fourteen');
    const dev = await registerUser('dev14@example.com', 'Dev Fourteen');
    const ws = await createWorkspace(owner.cookie, 'Expiry Cutoff WS');
    await addMember(owner.cookie, ws.id, 'dev14@example.com', 'DEVELOPER');
    const bug = store.addBugReport({
      id: 'bug_14_1',
      workspaceId: ws.id,
      createdByUserId: owner.session.user.id,
      title: 'Expiry Bug',
    });

    const ownerSock = connectSocket(owner.cookie);
    const devSock = connectSocket(dev.cookie);
    await Promise.all([waitForConnect(ownerSock), waitForConnect(devSock)]);

    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, { workspaceId: ws.id });
    await emitWithAck(ownerSock, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });
    await emitWithAck(devSock, ATLAS_SOCKET_EVENTS.TARGET_JOIN, {
      workspaceId: ws.id,
      targetType: 'bug_report',
      targetId: bug.id,
    });

    const gateway = app.get(CollaborationGateway);
    const serverDevSocket = gateway.server.sockets.get(devSock.id!)!;
    (serverDevSocket.data as { sessionExpiresAt?: number }).sessionExpiresAt = Date.now() - 500;

    let devReceivedBroadcast = false;
    devSock.on(ATLAS_SOCKET_EVENTS.BUG_STATUS, () => {
      devReceivedBroadcast = true;
    });

    const devExpiredErr = waitForEvent<{ code: string }>(
      devSock,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const devDisconnected = new Promise<void>((resolve) =>
      devSock.once('disconnect', () => resolve()),
    );
    const ownerReceivedBroadcast = waitForEvent<RealtimeBugStatusEvent>(
      ownerSock,
      ATLAS_SOCKET_EVENTS.BUG_STATUS,
    );

    realtimeEvents.emitBugStatus({
      workspaceId: ws.id,
      bugReportId: bug.id,
      status: 'analyzing',
      severity: 'high',
      insufficientContext: false,
      updatedAt: new Date().toISOString(),
    });

    expect((await ownerReceivedBroadcast).bugReportId).toBe(bug.id);
    expect((await devExpiredErr).code).toBe('SESSION_EXPIRED');
    await devDisconnected;
    expect(devReceivedBroadcast).toBe(false);

    const timerMap = (gateway as unknown as { expiryTimers: Map<string, unknown> }).expiryTimers;
    expect(timerMap.has(ownerSock.id!)).toBe(true);
    const ownerSockId = ownerSock.id!;
    const ownerDiscBeforeExpiry = new Promise<void>((resolve) =>
      ownerSock.once('disconnect', () => resolve()),
    );
    ownerSock.disconnect();
    await ownerDiscBeforeExpiry;
    await new Promise((r) => setTimeout(r, 30));
    expect(timerMap.has(ownerSockId)).toBe(false);

    store.sessions.get(dev.session.sessionId)!.expiresAt = new Date(Date.now() + 150);
    const shortLivedSock = connectSocket(dev.cookie);
    await waitForConnect(shortLivedSock);
    const shortSockId = shortLivedSock.id!;
    expect(timerMap.has(shortSockId)).toBe(true);

    const shortExpiredErr = waitForEvent<{ code: string }>(
      shortLivedSock,
      ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR,
    );
    const shortDisconnected = new Promise<void>((resolve) =>
      shortLivedSock.once('disconnect', () => resolve()),
    );
    expect((await shortExpiredErr).code).toBe('SESSION_EXPIRED');
    await shortDisconnected;
    await new Promise((r) => setTimeout(r, 30));
    expect(timerMap.has(shortSockId)).toBe(false);
  });
});
