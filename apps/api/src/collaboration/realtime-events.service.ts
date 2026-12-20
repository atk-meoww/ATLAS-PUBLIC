import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { redactSensitiveContent } from '@atlas/ai-sdk';
import {
  ATLAS_SOCKET_EVENTS,
  realtimeBugStatusEventSchema,
  realtimeJobStatusEventSchema,
  realtimePatchStatusEventSchema,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  CollaborationCommentSummary,
  PresenceEntry,
  RealtimeBugStatusEvent,
  RealtimeJobStatusEvent,
  RealtimePatchStatusEvent,
  WorkspaceNotificationSummary,
} from '@atlas/shared-types';
import type { AuthenticatedContext } from '../auth/auth.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import { PRESENCE_STORE_PORT, type PresenceStorePort } from './presence.store';

export const ATLAS_REALTIME_CHANNEL = 'atlas:realtime:events';

export function workspaceRoom(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

export function bugRoom(workspaceId: string, bugReportId: string): string {
  return `bug:${workspaceId}:${bugReportId}`;
}

export function patchRoom(workspaceId: string, patchId: string): string {
  return `patch:${workspaceId}:${patchId}`;
}

export function userRoom(workspaceId: string, userId: string): string {
  return `user:${workspaceId}:${userId}`;
}

export interface NotificationUpdatedPayload {
  workspaceId: string;
  notificationIds: string[];
  updatedCount: number;
  unreadCount: number;
}

export interface CollaborationSocketData {
  auth?: AuthenticatedContext;
  sessionExpiresAt?: number;
}

type AuthenticatedSocket = Socket & {
  data: CollaborationSocketData;
};

const controlEvictWorkspaceUserSchema = z.object({
  workspaceId: z.string().min(1),
  userId: z.string().min(1),
  reason: z.string().optional(),
});

const controlEvictSessionSchema = z.object({
  sessionId: z.string().min(1),
});

/**
 * Manages the Socket.IO `/collaboration` namespace server reference, Redis Pub/Sub
 * subscription (`atlas:realtime:events`), room-scoped broadcasts, and immediate
 * idle socket eviction on membership removal, role demotion, or session logout.
 */
@Injectable()
export class RealtimeEventsService implements OnModuleInit, OnModuleDestroy {
  private server: Namespace | null = null;
  private subscriber: Redis | null = null;
  private publisher: Redis | null = null;
  private bugStatusTerminalHook?: (event: RealtimeBugStatusEvent) => Promise<void>;

  constructor(
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(PRESENCE_STORE_PORT) private readonly presenceStore?: PresenceStorePort,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  setServer(namespace: Namespace): void {
    this.server = namespace;
  }

  setBugStatusTerminalHook(hook: (event: RealtimeBugStatusEvent) => Promise<void>): void {
    this.bugStatusTerminalHook = hook;
  }

  async onModuleInit(): Promise<void> {
    const redisUrl = this.env.redisUrl?.trim();
    if (!redisUrl) {
      return;
    }

    try {
      const client = new Redis(redisUrl, {
        maxRetriesPerRequest: 3,
        connectTimeout: 5000,
        lazyConnect: true,
      });

      client.on('error', (error: Error) => {
        this.logger?.warn(
          { errorMessage: error.message },
          'RealtimeEventsService Redis subscriber error',
        );
      });

      client.on('message', (channel: string, message: string) => {
        if (channel !== ATLAS_REALTIME_CHANNEL) {
          return;
        }
        void this.handlePubSubMessage(message);
      });

      await client.connect();
      await client.subscribe(ATLAS_REALTIME_CHANNEL);
      this.subscriber = client;
    } catch (error) {
      this.logger?.warn(
        { errorMessage: error instanceof Error ? error.message : String(error) },
        'RealtimeEventsService failed to initialize Redis Pub/Sub subscriber; continuing in local mode',
      );
    }

    try {
      const pubClient = new Redis(redisUrl, {
        maxRetriesPerRequest: 3,
        connectTimeout: 5000,
        lazyConnect: true,
      });

      pubClient.on('error', (error: Error) => {
        this.logger?.warn(
          { errorMessage: error.message },
          'RealtimeEventsService Redis publisher error',
        );
      });

      await pubClient.connect();
      this.publisher = pubClient;
    } catch (error) {
      this.logger?.warn(
        { errorMessage: error instanceof Error ? error.message : String(error) },
        'RealtimeEventsService failed to initialize Redis Pub/Sub publisher; continuing in local mode',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    const sub = this.subscriber;
    this.subscriber = null;
    if (sub) {
      try {
        await sub.unsubscribe(ATLAS_REALTIME_CHANNEL);
      } catch {
      }
      try {
        await sub.quit();
      } catch {
        sub.disconnect();
      }
    }

    const pub = this.publisher;
    this.publisher = null;
    if (pub) {
      try {
        await pub.quit();
      } catch {
        pub.disconnect();
      }
    }
  }

  private async publishControlEvent(
    type: 'control:evict_workspace_user' | 'control:evict_session',
    payload: unknown,
  ): Promise<void> {
    const pub = this.publisher;
    if (!pub) {
      return;
    }
    try {
      await pub.publish(ATLAS_REALTIME_CHANNEL, JSON.stringify({ type, payload }));
    } catch (error) {
      this.logger?.warn(
        {
          type,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'RealtimeEventsService failed to publish control event',
      );
    }
  }

  async handlePubSubMessage(rawMessage: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      this.logger?.warn('Ignored malformed JSON message on realtime Redis Pub/Sub channel');
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      return;
    }

    const envelope = parsed as { type?: unknown; payload?: unknown };
    if (envelope.type === 'job:status') {
      const result = realtimeJobStatusEventSchema.safeParse(envelope.payload);
      if (!result.success) {
        this.logger?.warn('Ignored invalid job:status payload from Redis Pub/Sub');
        return;
      }
      this.emitJobStatus(result.data);
      return;
    }

    if (envelope.type === 'bug:status') {
      const result = realtimeBugStatusEventSchema.safeParse(envelope.payload);
      if (!result.success) {
        this.logger?.warn('Ignored invalid bug:status payload from Redis Pub/Sub');
        return;
      }
      this.emitBugStatus(result.data);
      if (
        this.bugStatusTerminalHook &&
        (result.data.status === 'analyzed' ||
          result.data.status === 'needs_more_context' ||
          result.data.status === 'failed')
      ) {
        try {
          await this.bugStatusTerminalHook(result.data);
        } catch (error) {
          this.logger?.warn(
            {
              workspaceId: result.data.workspaceId,
              bugReportId: result.data.bugReportId,
              errorMessage: error instanceof Error ? error.message : String(error),
            },
            'Failed to persist terminal bug status notification from Redis Pub/Sub',
          );
        }
      }
      return;
    }

    if (envelope.type === 'patch:status') {
      const result = realtimePatchStatusEventSchema.safeParse(envelope.payload);
      if (!result.success) {
        this.logger?.warn('Ignored invalid patch:status payload from Redis Pub/Sub');
        return;
      }
      this.emitPatchStatus(result.data);
      return;
    }

    if (envelope.type === 'control:evict_workspace_user') {
      const result = controlEvictWorkspaceUserSchema.safeParse(envelope.payload);
      if (!result.success) {
        this.logger?.warn(
          'Ignored invalid control:evict_workspace_user payload from Redis Pub/Sub',
        );
        return;
      }
      await this.evictWorkspaceUserLocal(
        result.data.workspaceId,
        result.data.userId,
        result.data.reason,
      );
      return;
    }

    if (envelope.type === 'control:evict_session') {
      const result = controlEvictSessionSchema.safeParse(envelope.payload);
      if (!result.success) {
        this.logger?.warn('Ignored invalid control:evict_session payload from Redis Pub/Sub');
        return;
      }
      await this.evictSessionLocal(result.data.sessionId);
    }
  }

  private emitToRooms(rooms: readonly string[], eventName: string, payload: unknown): void {
    if (!this.server) {
      return;
    }

    const adapterRooms = this.server.adapter?.rooms;
    if (!adapterRooms) {
      return;
    }

    const targetSocketIds = new Set<string>();
    for (const room of rooms) {
      const members = adapterRooms.get(room);
      if (!members) {
        continue;
      }
      for (const socketId of members) {
        targetSocketIds.add(socketId);
      }
    }

    const nowMs = Date.now();
    for (const socketId of targetSocketIds) {
      const socket = this.server.sockets.get(socketId) as AuthenticatedSocket | undefined;
      if (!socket) {
        continue;
      }

      const expiresAt = socket.data?.sessionExpiresAt;
      if (expiresAt !== undefined && expiresAt <= nowMs) {
        socket.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
          code: 'SESSION_EXPIRED',
          message: 'Session expired',
        });
        socket.disconnect(true);
        continue;
      }

      socket.emit(eventName, payload);
    }
  }

  emitPresenceState(workspaceId: string, items: PresenceEntry[]): void {
    this.emitToRooms([workspaceRoom(workspaceId)], ATLAS_SOCKET_EVENTS.PRESENCE_STATE, {
      workspaceId,
      items,
      total: items.length,
    });
  }

  emitCommentCreated(comment: CollaborationCommentSummary): void {
    const rooms = [workspaceRoom(comment.workspaceId)];
    if (comment.targetType === 'bug_report' && comment.bugReportId) {
      rooms.push(bugRoom(comment.workspaceId, comment.bugReportId));
    } else if (comment.targetType === 'patch_proposal' && comment.patchProposalId) {
      rooms.push(patchRoom(comment.workspaceId, comment.patchProposalId));
    }
    this.emitToRooms(rooms, ATLAS_SOCKET_EVENTS.COMMENT_CREATED, comment);
  }

  emitNotificationCreated(notification: WorkspaceNotificationSummary): void {
    this.emitToRooms(
      [userRoom(notification.workspaceId, notification.recipientUserId)],
      ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED,
      notification,
    );
  }

  emitNotificationUpdated(
    workspaceId: string,
    userId: string,
    payload: NotificationUpdatedPayload,
  ): void {
    this.emitToRooms(
      [userRoom(workspaceId, userId)],
      ATLAS_SOCKET_EVENTS.NOTIFICATION_UPDATED,
      payload,
    );
  }

  emitJobStatus(event: RealtimeJobStatusEvent): void {
    const safeEvent: RealtimeJobStatusEvent = {
      ...event,
      errorMessage: event.errorMessage ? redactSensitiveContent(event.errorMessage) : null,
    };
    const rooms = [workspaceRoom(safeEvent.workspaceId)];
    if (safeEvent.bugReportId) {
      rooms.push(bugRoom(safeEvent.workspaceId, safeEvent.bugReportId));
    }
    this.emitToRooms(rooms, ATLAS_SOCKET_EVENTS.JOB_STATUS, safeEvent);
  }

  emitBugStatus(event: RealtimeBugStatusEvent): void {
    const rooms = [workspaceRoom(event.workspaceId), bugRoom(event.workspaceId, event.bugReportId)];
    this.emitToRooms(rooms, ATLAS_SOCKET_EVENTS.BUG_STATUS, event);
  }

  emitPatchStatus(event: RealtimePatchStatusEvent): void {
    const rooms = [
      workspaceRoom(event.workspaceId),
      bugRoom(event.workspaceId, event.bugReportId),
      patchRoom(event.workspaceId, event.patchId),
    ];
    this.emitToRooms(rooms, ATLAS_SOCKET_EVENTS.PATCH_STATUS, event);
  }

  async evictWorkspaceUserLocal(
    workspaceId: string,
    userId: string,
    reason = 'Workspace membership or permissions updated',
  ): Promise<void> {
    const wsRoom = workspaceRoom(workspaceId);
    const bugPrefix = `bug:${workspaceId}:`;
    const patchPrefix = `patch:${workspaceId}:`;
    const usrRoom = userRoom(workspaceId, userId);

    if (this.server) {
      for (const socket of this.server.sockets.values()) {
        const typedSocket = socket as AuthenticatedSocket;
        if (typedSocket.data.auth?.userId !== userId) {
          continue;
        }

        let leftAnyRoom = false;
        for (const room of Array.from(typedSocket.rooms)) {
          if (
            room === wsRoom ||
            room === usrRoom ||
            room.startsWith(bugPrefix) ||
            room.startsWith(patchPrefix)
          ) {
            await typedSocket.leave(room);
            leftAnyRoom = true;
          }
        }

        if (leftAnyRoom) {
          typedSocket.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
            code: 'FORBIDDEN',
            message: reason,
          });
        }
      }
    }
  }

  async evictWorkspaceUser(
    workspaceId: string,
    userId: string,
    reason = 'Workspace membership or permissions updated',
  ): Promise<void> {
    await this.evictWorkspaceUserLocal(workspaceId, userId, reason);

    if (this.presenceStore) {
      await this.presenceStore.removeUserFromWorkspace(workspaceId, userId);
      const remaining = await this.presenceStore.getOnlineUsers(workspaceId);
      this.emitPresenceState(workspaceId, remaining);
    }

    await this.publishControlEvent('control:evict_workspace_user', {
      workspaceId,
      userId,
      reason,
    });
  }

  async evictSessionLocal(sessionId: string): Promise<string[]> {
    const evictedSocketIds: string[] = [];

    if (this.server) {
      for (const socket of this.server.sockets.values()) {
        const typedSocket = socket as AuthenticatedSocket;
        if (typedSocket.data.auth?.sessionId !== sessionId) {
          continue;
        }

        evictedSocketIds.push(typedSocket.id);
        typedSocket.emit(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
          code: 'UNAUTHORIZED',
          message: 'Session expired or revoked',
        });
        typedSocket.disconnect(true);
      }
    }

    return evictedSocketIds;
  }

  async evictSession(sessionId: string): Promise<void> {
    const evictedSocketIds = await this.evictSessionLocal(sessionId);
    const affectedWorkspaces = new Set<string>();

    if (this.presenceStore && evictedSocketIds.length > 0) {
      for (const socketId of evictedSocketIds) {
        const workspaces = await this.presenceStore.removeSocketFromAll(socketId);
        for (const wsId of workspaces) {
          affectedWorkspaces.add(wsId);
        }
      }
      for (const wsId of affectedWorkspaces) {
        const remaining = await this.presenceStore.getOnlineUsers(wsId);
        this.emitPresenceState(wsId, remaining);
      }
    }

    await this.publishControlEvent('control:evict_session', { sessionId });
  }
}
