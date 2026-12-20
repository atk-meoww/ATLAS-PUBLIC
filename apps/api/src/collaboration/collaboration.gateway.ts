import { HttpException, HttpStatus, Inject, Optional, type OnModuleDestroy } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import type { z } from 'zod';
import {
  ATLAS_SOCKET_EVENTS,
  socketCreateCommentSchema,
  socketJoinTargetSchema,
  socketJoinWorkspaceSchema,
  socketLeaveTargetSchema,
  socketLeaveWorkspaceSchema,
  socketMarkNotificationReadSchema,
  socketPresenceHeartbeatSchema,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import { AuthService, type AuthenticatedContext } from '../auth/auth.service';
import { parseCookieHeader } from '../auth/cookie.util';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import {
  WORKSPACES_REPOSITORY,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from '../workspaces/workspaces.repository';
import { CollaborationService } from './collaboration.service';
import { PRESENCE_STORE_PORT, type PresenceStorePort } from './presence.store';
import { CollaborationRateLimiter } from './rate-limiter';
import {
  RealtimeEventsService,
  bugRoom,
  patchRoom,
  userRoom,
  workspaceRoom,
  type CollaborationSocketData,
} from './realtime-events.service';

type CollaborationSocket = Socket & {
  data: CollaborationSocketData;
};

interface SocketAckError {
  ok: false;
  code: string;
  message: string;
}

type SocketAckResult<T extends Record<string, unknown>> = ({ ok: true } & T) | SocketAckError;

function extractRawCookieToken(
  socket: CollaborationSocket,
  cookieName: string,
): string | undefined {
  const rawCookieHeader = socket.handshake.headers.cookie;
  const cookieHeader = Array.isArray(rawCookieHeader)
    ? rawCookieHeader.join('; ')
    : rawCookieHeader;
  const cookies = parseCookieHeader(cookieHeader);
  return cookies[cookieName];
}

function mapHttpExceptionToCode(error: HttpException): string {
  const status = error.getStatus();
  if (status === HttpStatus.UNAUTHORIZED) {
    return 'UNAUTHORIZED';
  }
  if (status === HttpStatus.FORBIDDEN) {
    return 'FORBIDDEN';
  }
  if (status === HttpStatus.NOT_FOUND) {
    return 'NOT_FOUND';
  }
  if (status === HttpStatus.TOO_MANY_REQUESTS) {
    return 'RATE_LIMITED';
  }
  if (status === HttpStatus.BAD_REQUEST) {
    return 'BAD_REQUEST';
  }
  return 'INTERNAL_ERROR';
}

function extractHttpErrorMessage(error: HttpException): string {
  const response = error.getResponse();
  if (typeof response === 'string') {
    return response;
  }
  if (
    typeof response === 'object' &&
    response !== null &&
    'message' in response &&
    typeof (response as { message?: unknown }).message === 'string'
  ) {
    return (response as { message: string }).message;
  }
  return error.message;
}

/**
 * Authenticated, tenant-isolated Socket.IO gateway for `/collaboration`.
 * Validates session cookies on handshake, re-checks active session + workspace
 * membership + RBAC + Zod schemas + rate limits on every inbound event.
 */
@WebSocketGateway({ namespace: '/collaboration' })
export class CollaborationGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  private static readonly MAX_TIMEOUT_MS = 2_147_483_647;
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  @WebSocketServer()
  server!: Namespace;

  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(WORKSPACES_REPOSITORY) private readonly workspacesRepository: WorkspacesRepository,
    @Inject(CollaborationService) private readonly collaborationService: CollaborationService,
    @Inject(PRESENCE_STORE_PORT) private readonly presenceStore: PresenceStorePort,
    @Inject(CollaborationRateLimiter) private readonly rateLimiter: CollaborationRateLimiter,
    @Inject(RealtimeEventsService) private readonly realtimeEvents: RealtimeEventsService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  afterInit(server: Namespace): void {
    this.realtimeEvents.setServer(server);

    server.use((socket, next) => {
      const typedSocket = socket as CollaborationSocket;
      const rawToken = extractRawCookieToken(typedSocket, this.env.sessionCookieName);
      void this.authService
        .validateSession(rawToken)
        .then((validated) => {
          if (!validated) {
            next(new Error('UNAUTHORIZED'));
            return;
          }
          typedSocket.data.auth = validated.auth;
          typedSocket.data.sessionExpiresAt = validated.auth.sessionExpiresAt;
          next();
        })
        .catch(() => {
          next(new Error('UNAUTHORIZED'));
        });
    });
  }

  private clearExpiryTimer(socketId: string): void {
    const existing = this.expiryTimers.get(socketId);
    if (existing) {
      clearTimeout(existing);
      this.expiryTimers.delete(socketId);
    }
  }

  private armExpiryTimer(client: CollaborationSocket, sessionExpiresAt: number): void {
    this.clearExpiryTimer(client.id);
    const remainingMs = sessionExpiresAt - Date.now();
    if (remainingMs <= 0) {
      client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
        code: 'SESSION_EXPIRED',
        message: 'Session expired',
      });
      client.disconnect(true);
      return;
    }

    const delayMs = Math.min(remainingMs, CollaborationGateway.MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(client.id);
      if (Date.now() < sessionExpiresAt) {
        this.armExpiryTimer(client, sessionExpiresAt);
        return;
      }
      client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
        code: 'SESSION_EXPIRED',
        message: 'Session expired',
      });
      client.disconnect(true);
    }, delayMs);
    timer.unref?.();
    this.expiryTimers.set(client.id, timer);
  }

  onModuleDestroy(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
  }

  async handleConnection(client: CollaborationSocket): Promise<void> {
    if (client.data.auth) {
      const sessionInfo = await this.authService.getSessionInfo(client.data.auth.sessionId);
      if (sessionInfo) {
        const sessionExpiresAt =
          client.data.sessionExpiresAt ??
          client.data.auth.sessionExpiresAt ??
          Date.parse(sessionInfo.expiresAt);
        client.data.sessionExpiresAt = sessionExpiresAt;
        if (sessionExpiresAt <= Date.now()) {
          client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
            code: 'UNAUTHORIZED',
            message: 'Session expired',
          });
          client.disconnect(true);
          return;
        }
        this.armExpiryTimer(client, sessionExpiresAt);
        return;
      }
    }

    const rawToken = extractRawCookieToken(client, this.env.sessionCookieName);
    const validated = await this.authService.validateSession(rawToken);
    if (!validated) {
      client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
      client.disconnect(true);
      return;
    }

    client.data.auth = validated.auth;
    client.data.sessionExpiresAt = validated.auth.sessionExpiresAt;
    if (validated.auth.sessionExpiresAt <= Date.now()) {
      client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
        code: 'UNAUTHORIZED',
        message: 'Session expired',
      });
      client.disconnect(true);
      return;
    }
    this.armExpiryTimer(client, validated.auth.sessionExpiresAt);
  }

  async handleDisconnect(client: CollaborationSocket): Promise<void> {
    this.clearExpiryTimer(client.id);
    const affectedWorkspaces = await this.presenceStore.removeSocketFromAll(client.id);
    for (const workspaceId of affectedWorkspaces) {
      const items = await this.presenceStore.getOnlineUsers(workspaceId);
      this.realtimeEvents.emitPresenceState(workspaceId, items);
    }
  }

  private emitError(
    client: CollaborationSocket,
    code: string,
    message: string,
    event: string,
  ): SocketAckError {
    client.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, { code, message, event });
    return { ok: false, code, message };
  }

  private async leaveWorkspaceRoomsAndPrunePresence(
    client: CollaborationSocket,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const wsRoom = workspaceRoom(workspaceId);
    const usrRoom = userRoom(workspaceId, userId);
    const bugPrefix = `bug:${workspaceId}:`;
    const patchPrefix = `patch:${workspaceId}:`;

    for (const room of Array.from(client.rooms)) {
      if (
        room === wsRoom ||
        room === usrRoom ||
        room.startsWith(bugPrefix) ||
        room.startsWith(patchPrefix)
      ) {
        await client.leave(room);
      }
    }

    await this.presenceStore.removeSocket(workspaceId, userId, client.id);
    const remaining = await this.presenceStore.getOnlineUsers(workspaceId);
    this.realtimeEvents.emitPresenceState(workspaceId, remaining);
  }

  private async validateInboundEvent<
    TOutput,
    TDef extends z.ZodTypeDef = z.ZodTypeDef,
    TInput = TOutput,
  >(
    client: CollaborationSocket,
    event: string,
    schema: z.ZodType<TOutput, TDef, TInput>,
    rawPayload: unknown,
  ): Promise<
    { ok: true; auth: AuthenticatedContext; data: TOutput } | { ok: false; error: SocketAckError }
  > {
    const auth = client.data.auth;
    if (!auth) {
      const err = this.emitError(client, 'UNAUTHORIZED', 'Authentication required', event);
      setImmediate(() => client.disconnect(true));
      return { ok: false, error: err };
    }

    if (client.data.sessionExpiresAt !== undefined && client.data.sessionExpiresAt <= Date.now()) {
      this.clearExpiryTimer(client.id);
      const affectedWorkspaces = await this.presenceStore.removeSocketFromAll(client.id);
      for (const workspaceId of affectedWorkspaces) {
        const items = await this.presenceStore.getOnlineUsers(workspaceId);
        this.realtimeEvents.emitPresenceState(workspaceId, items);
      }
      const err = this.emitError(client, 'UNAUTHORIZED', 'Session expired or revoked', event);
      setImmediate(() => client.disconnect(true));
      return { ok: false, error: err };
    }

    const sessionInfo = await this.authService.getSessionInfo(auth.sessionId);
    if (!sessionInfo) {
      const affectedWorkspaces = await this.presenceStore.removeSocketFromAll(client.id);
      for (const workspaceId of affectedWorkspaces) {
        const items = await this.presenceStore.getOnlineUsers(workspaceId);
        this.realtimeEvents.emitPresenceState(workspaceId, items);
      }
      const err = this.emitError(client, 'UNAUTHORIZED', 'Session expired or revoked', event);
      setImmediate(() => client.disconnect(true));
      return { ok: false, error: err };
    }

    const rateLimit = this.rateLimiter.consumeSocketEvent(auth.userId, client.id);
    if (!rateLimit.allowed) {
      return {
        ok: false,
        error: this.emitError(
          client,
          'RATE_LIMITED',
          'Too many realtime events; retry shortly',
          event,
        ),
      };
    }

    const parsed = schema.safeParse(rawPayload);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const path = firstIssue?.path.length ? `${firstIssue.path.join('.')}: ` : '';
      const message = `${path}${firstIssue?.message ?? 'Invalid event payload'}`;
      return {
        ok: false,
        error: this.emitError(client, 'BAD_REQUEST', message, event),
      };
    }

    return { ok: true, auth, data: parsed.data };
  }

  private async requireWorkspaceMembership(
    client: CollaborationSocket,
    workspaceId: string,
    userId: string,
    event: string,
  ): Promise<
    { ok: true; membership: WorkspaceMembershipRecord } | { ok: false; error: SocketAckError }
  > {
    const membership = await this.workspacesRepository.findMembership(workspaceId, userId);
    if (!membership) {
      await this.leaveWorkspaceRoomsAndPrunePresence(client, workspaceId, userId);
      return {
        ok: false,
        error: this.emitError(
          client,
          'FORBIDDEN',
          'You do not have access to this workspace',
          event,
        ),
      };
    }
    return { ok: true, membership };
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN)
  async handleWorkspaceJoin(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<SocketAckResult<{ workspaceId: string }>> {
    const event = ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketJoinWorkspaceSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId } = validated.data;
    const memberCheck = await this.requireWorkspaceMembership(
      client,
      workspaceId,
      validated.auth.userId,
      event,
    );
    if (!memberCheck.ok) {
      return memberCheck.error;
    }

    await client.join(workspaceRoom(workspaceId));
    await client.join(userRoom(workspaceId, validated.auth.userId));

    await this.presenceStore.upsert({
      workspaceId,
      userId: validated.auth.userId,
      socketId: client.id,
      displayName: validated.auth.displayName,
      email: validated.auth.email,
      role: memberCheck.membership.role,
      activeTargetType: null,
      activeTargetId: null,
    });

    const items = await this.presenceStore.getOnlineUsers(workspaceId);
    this.realtimeEvents.emitPresenceState(workspaceId, items);

    return { ok: true, workspaceId };
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.WORKSPACE_LEAVE)
  async handleWorkspaceLeave(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<SocketAckResult<{ workspaceId: string }>> {
    const event = ATLAS_SOCKET_EVENTS.WORKSPACE_LEAVE;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketLeaveWorkspaceSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId } = validated.data;
    await this.leaveWorkspaceRoomsAndPrunePresence(client, workspaceId, validated.auth.userId);
    return { ok: true, workspaceId };
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.TARGET_JOIN)
  async handleTargetJoin(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<
    SocketAckResult<{
      workspaceId: string;
      targetType: 'bug_report' | 'patch_proposal';
      targetId: string;
    }>
  > {
    const event = ATLAS_SOCKET_EVENTS.TARGET_JOIN;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketJoinTargetSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId, targetType, targetId } = validated.data;
    const memberCheck = await this.requireWorkspaceMembership(
      client,
      workspaceId,
      validated.auth.userId,
      event,
    );
    if (!memberCheck.ok) {
      return memberCheck.error;
    }

    try {
      await this.collaborationService.assertTargetInWorkspace(workspaceId, targetType, targetId);
    } catch (error) {
      if (error instanceof HttpException) {
        return this.emitError(
          client,
          mapHttpExceptionToCode(error),
          extractHttpErrorMessage(error),
          event,
        );
      }
      throw error;
    }

    const room =
      targetType === 'bug_report'
        ? bugRoom(workspaceId, targetId)
        : patchRoom(workspaceId, targetId);
    await client.join(room);

    return { ok: true, workspaceId, targetType, targetId };
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.TARGET_LEAVE)
  async handleTargetLeave(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<
    SocketAckResult<{
      workspaceId: string;
      targetType: 'bug_report' | 'patch_proposal';
      targetId: string;
    }>
  > {
    const event = ATLAS_SOCKET_EVENTS.TARGET_LEAVE;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketLeaveTargetSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId, targetType, targetId } = validated.data;
    const room =
      targetType === 'bug_report'
        ? bugRoom(workspaceId, targetId)
        : patchRoom(workspaceId, targetId);
    await client.leave(room);

    return { ok: true, workspaceId, targetType, targetId };
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT)
  async handlePresenceHeartbeat(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<
    SocketAckResult<{
      workspaceId: string;
      items: Awaited<ReturnType<PresenceStorePort['getOnlineUsers']>>;
      total: number;
    }>
  > {
    const event = ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketPresenceHeartbeatSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId, activeTargetType, activeTargetId } = validated.data;
    const memberCheck = await this.requireWorkspaceMembership(
      client,
      workspaceId,
      validated.auth.userId,
      event,
    );
    if (!memberCheck.ok) {
      return memberCheck.error;
    }

    try {
      const state = await this.collaborationService.recordHeartbeat(
        workspaceId,
        validated.auth,
        client.id,
        {
          activeTargetType: activeTargetType ?? null,
          activeTargetId: activeTargetId ?? null,
        },
      );
      return {
        ok: true,
        workspaceId,
        items: state.items,
        total: state.total,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        return this.emitError(
          client,
          mapHttpExceptionToCode(error),
          extractHttpErrorMessage(error),
          event,
        );
      }
      this.logger?.warn(
        {
          workspaceId,
          userId: validated.auth.userId,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'Unexpected error in presence:heartbeat handler',
      );
      return this.emitError(client, 'INTERNAL_ERROR', 'Failed to update presence', event);
    }
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.COMMENT_CREATE)
  async handleCommentCreate(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<
    SocketAckResult<{
      comment: Awaited<ReturnType<CollaborationService['createComment']>>;
    }>
  > {
    const event = ATLAS_SOCKET_EVENTS.COMMENT_CREATE;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketCreateCommentSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId, targetType, targetId, parentCommentId, body, mentionedUserIds } =
      validated.data;
    const memberCheck = await this.requireWorkspaceMembership(
      client,
      workspaceId,
      validated.auth.userId,
      event,
    );
    if (!memberCheck.ok) {
      return memberCheck.error;
    }

    try {
      const comment = await this.collaborationService.createComment(workspaceId, validated.auth, {
        targetType,
        targetId,
        parentCommentId,
        body,
        mentionedUserIds,
      });
      return { ok: true, comment };
    } catch (error) {
      if (error instanceof HttpException) {
        return this.emitError(
          client,
          mapHttpExceptionToCode(error),
          extractHttpErrorMessage(error),
          event,
        );
      }
      this.logger?.warn(
        {
          workspaceId,
          userId: validated.auth.userId,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'Unexpected error in comment:create handler',
      );
      return this.emitError(client, 'INTERNAL_ERROR', 'Failed to create comment', event);
    }
  }

  @SubscribeMessage(ATLAS_SOCKET_EVENTS.NOTIFICATION_MARK_READ)
  async handleNotificationMarkRead(
    @ConnectedSocket() client: CollaborationSocket,
    @MessageBody() rawPayload: unknown,
  ): Promise<
    SocketAckResult<{
      workspaceId: string;
      notificationIds: string[];
      updatedCount: number;
      unreadCount: number;
    }>
  > {
    const event = ATLAS_SOCKET_EVENTS.NOTIFICATION_MARK_READ;
    const validated = await this.validateInboundEvent(
      client,
      event,
      socketMarkNotificationReadSchema,
      rawPayload,
    );
    if (!validated.ok) {
      return validated.error;
    }

    const { workspaceId, notificationId } = validated.data;
    const memberCheck = await this.requireWorkspaceMembership(
      client,
      workspaceId,
      validated.auth.userId,
      event,
    );
    if (!memberCheck.ok) {
      return memberCheck.error;
    }

    try {
      const result = await this.collaborationService.markNotificationsRead(
        workspaceId,
        validated.auth.userId,
        { notificationIds: [notificationId] },
      );
      return {
        ok: true,
        workspaceId,
        notificationIds: result.notificationIds,
        updatedCount: result.updatedCount,
        unreadCount: result.unreadCount,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        return this.emitError(
          client,
          mapHttpExceptionToCode(error),
          extractHttpErrorMessage(error),
          event,
        );
      }
      this.logger?.warn(
        {
          workspaceId,
          userId: validated.auth.userId,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'Unexpected error in notification:mark_read handler',
      );
      return this.emitError(client, 'INTERNAL_ERROR', 'Failed to mark notification read', event);
    }
  }
}
