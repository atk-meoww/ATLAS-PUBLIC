import {
  ATLAS_SOCKET_EVENTS,
  collaborationCommentSummarySchema,
  collaborationErrorEventSchema,
  listPresenceResponseSchema,
  realtimeBugStatusEventSchema,
  realtimeJobStatusEventSchema,
  realtimePatchStatusEventSchema,
  socketCreateCommentSchema,
  socketJoinTargetSchema,
  socketJoinWorkspaceSchema,
  socketLeaveTargetSchema,
  socketLeaveWorkspaceSchema,
  socketMarkNotificationReadSchema,
  socketPresenceHeartbeatSchema,
  workspaceNotificationSummarySchema,
  type CollaborationErrorEvent,
  type SocketCreateCommentInput,
} from '@atlas/contracts';
import type {
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  PresenceEntry,
  RealtimeBugStatusEvent,
  RealtimeJobStatusEvent,
  RealtimePatchStatusEvent,
  WorkspaceNotificationSummary,
} from '@atlas/shared-types';
import { io, type Socket } from 'socket.io-client';
import { getApiBaseUrl } from './workspace-client';

export const COLLABORATION_NAMESPACE = '/collaboration';
export const DEFAULT_PRESENCE_HEARTBEAT_INTERVAL_MS = 15_000;
const SOCKET_ACK_TIMEOUT_MS = 5_000;

export type CollaborationConnectionState = 'connecting' | 'live' | 'offline';

export interface PresenceStateEvent {
  workspaceId?: string;
  items: PresenceEntry[];
  total: number;
}

export interface NotificationUpdatedEvent {
  workspaceId: string;
  notificationIds: string[];
  updatedCount: number;
  unreadCount: number;
}

export interface CollaborationTargetRef {
  workspaceId: string;
  targetType: CollaborationCommentTargetType;
  targetId: string;
}

export interface CollaborationSocketCallbacks {
  onConnectionStateChange?: (state: CollaborationConnectionState) => void;
  onPresenceState?: (payload: PresenceStateEvent) => void;
  onCommentCreated?: (comment: CollaborationCommentSummary) => void;
  onNotificationCreated?: (notification: WorkspaceNotificationSummary) => void;
  onNotificationUpdated?: (payload: NotificationUpdatedEvent) => void;
  onJobStatus?: (event: RealtimeJobStatusEvent) => void;
  onBugStatus?: (event: RealtimeBugStatusEvent) => void;
  onPatchStatus?: (event: RealtimePatchStatusEvent) => void;
  onCollaborationError?: (error: CollaborationErrorEvent) => void;
}

export interface CollaborationSocketOptions extends CollaborationSocketCallbacks {
  apiBaseUrl?: string;
  heartbeatIntervalMs?: number;
  autoConnect?: boolean;
  socketFactory?: (url: string, options: Parameters<typeof io>[1]) => Socket;
}

export class CollaborationSocketError extends Error {
  readonly code: string;

  constructor(message: string, code = 'COLLABORATION_ERROR') {
    super(message);
    this.name = 'CollaborationSocketError';
    this.code = code;
  }
}

interface DesktopBridgeWindow {
  atlasDesktop?: {
    getConfig?: () => {
      apiBaseUrl?: string;
    };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parsePresenceStateEvent(raw: unknown): PresenceStateEvent | null {
  const base = listPresenceResponseSchema.safeParse(raw);
  if (!base.success) {
    return null;
  }
  const workspaceId =
    isRecord(raw) && typeof raw.workspaceId === 'string' && raw.workspaceId.trim().length > 0
      ? raw.workspaceId
      : undefined;
  return {
    workspaceId,
    items: base.data.items,
    total: base.data.total,
  };
}

function parseNotificationUpdatedEvent(raw: unknown): NotificationUpdatedEvent | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.workspaceId !== 'string' || raw.workspaceId.trim().length === 0) {
    return null;
  }
  if (
    !Array.isArray(raw.notificationIds) ||
    !raw.notificationIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    return null;
  }
  if (
    typeof raw.updatedCount !== 'number' ||
    !Number.isInteger(raw.updatedCount) ||
    raw.updatedCount < 0
  ) {
    return null;
  }
  if (
    typeof raw.unreadCount !== 'number' ||
    !Number.isInteger(raw.unreadCount) ||
    raw.unreadCount < 0
  ) {
    return null;
  }
  return {
    workspaceId: raw.workspaceId,
    notificationIds: raw.notificationIds,
    updatedCount: raw.updatedCount,
    unreadCount: raw.unreadCount,
  };
}

function parseErrorAck(raw: unknown): { code?: string; message?: string } | null {
  if (!isRecord(raw) || raw.ok !== false) {
    return null;
  }
  return {
    code: typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : undefined,
    message: typeof raw.message === 'string' && raw.message.length > 0 ? raw.message : undefined,
  };
}

function parseCommentAck(raw: unknown): CollaborationCommentSummary | null {
  if (isRecord(raw) && raw.ok === true && 'comment' in raw) {
    const parsed = collaborationCommentSummarySchema.safeParse(raw.comment);
    return parsed.success ? parsed.data : null;
  }
  const direct = collaborationCommentSummarySchema.safeParse(raw);
  return direct.success ? direct.data : null;
}

function parseMarkNotificationReadAck(raw: unknown): NotificationUpdatedEvent | null {
  if (!isRecord(raw) || raw.ok !== true) {
    return null;
  }
  return parseNotificationUpdatedEvent(raw);
}

function normalizeApiOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return getApiBaseUrl();
  }
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/**
 * Resolves the API origin for Socket.IO, preferring the Electron desktop bridge config when present.
 */
export function resolveCollaborationApiOrigin(explicitBaseUrl?: string): string {
  if (explicitBaseUrl && explicitBaseUrl.trim().length > 0) {
    return normalizeApiOrigin(explicitBaseUrl);
  }

  if (typeof window !== 'undefined') {
    try {
      const desktopBridge = (window as unknown as DesktopBridgeWindow).atlasDesktop;
      const desktopApiUrl = desktopBridge?.getConfig?.()?.apiBaseUrl;
      if (typeof desktopApiUrl === 'string' && desktopApiUrl.trim().length > 0) {
        return normalizeApiOrigin(desktopApiUrl);
      }
    } catch {
    }
  }

  return normalizeApiOrigin(getApiBaseUrl());
}

function targetKey(target: CollaborationTargetRef): string {
  return `${target.workspaceId}:${target.targetType}:${target.targetId}`;
}

export interface CollaborationSocketClient {
  readonly connectionState: CollaborationConnectionState;
  setCallbacks(callbacks: CollaborationSocketCallbacks): void;
  joinWorkspace(workspaceId: string): void;
  leaveWorkspace(workspaceId: string): void;
  joinTarget(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): void;
  leaveTarget(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): void;
  setActiveTarget(
    target: {
      targetType: CollaborationCommentTargetType;
      targetId: string;
    } | null,
  ): void;
  sendHeartbeat(
    workspaceId: string,
    activeTarget?: { targetType: CollaborationCommentTargetType; targetId: string } | null,
  ): void;
  createComment(input: SocketCreateCommentInput): Promise<CollaborationCommentSummary>;
  markNotificationRead(
    workspaceId: string,
    notificationId: string,
  ): Promise<NotificationUpdatedEvent>;
  disconnect(): void;
}

/**
 * Creates a typed Socket.IO client bound to `<apiOrigin>/collaboration` with cookie credentials,
 * presence heartbeats, automatic room rejoin on reconnect, and clean teardown.
 */
export function createCollaborationSocketClient(
  options: CollaborationSocketOptions = {},
): CollaborationSocketClient {
  const apiOrigin = resolveCollaborationApiOrigin(options.apiBaseUrl);
  const endpointUrl = `${apiOrigin}${COLLABORATION_NAMESPACE}`;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_PRESENCE_HEARTBEAT_INTERVAL_MS;

  let callbacks: CollaborationSocketCallbacks = {
    onConnectionStateChange: options.onConnectionStateChange,
    onPresenceState: options.onPresenceState,
    onCommentCreated: options.onCommentCreated,
    onNotificationCreated: options.onNotificationCreated,
    onNotificationUpdated: options.onNotificationUpdated,
    onJobStatus: options.onJobStatus,
    onBugStatus: options.onBugStatus,
    onPatchStatus: options.onPatchStatus,
    onCollaborationError: options.onCollaborationError,
  };

  let state: CollaborationConnectionState = 'connecting';
  let disposed = false;
  let activeWorkspaceId: string | null = null;
  let activeTarget: { targetType: CollaborationCommentTargetType; targetId: string } | null = null;
  const joinedTargets = new Map<string, CollaborationTargetRef>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const createSocket =
    options.socketFactory ?? ((url: string, opts: Parameters<typeof io>[1]) => io(url, opts));

  const socket = createSocket(endpointUrl, {
    withCredentials: true,
    transports: ['websocket', 'polling'],
    autoConnect: options.autoConnect ?? true,
  });

  function updateState(nextState: CollaborationConnectionState): void {
    if (state === nextState) {
      return;
    }
    state = nextState;
    callbacks.onConnectionStateChange?.(nextState);
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function emitHeartbeatNow(workspaceId: string): void {
    if (disposed || !socket.connected) {
      return;
    }
    const payload = socketPresenceHeartbeatSchema.parse({
      workspaceId,
      activeTargetType: activeTarget?.targetType ?? null,
      activeTargetId: activeTarget?.targetId ?? null,
    });
    socket.emit(ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT, payload);
  }

  function startHeartbeat(workspaceId: string): void {
    stopHeartbeat();
    if (disposed || heartbeatIntervalMs <= 0) {
      return;
    }
    heartbeatTimer = setInterval(() => {
      if (activeWorkspaceId === workspaceId && socket.connected && !disposed) {
        emitHeartbeatNow(workspaceId);
      }
    }, heartbeatIntervalMs);
  }

  function rejoinActiveRooms(): void {
    if (disposed || !socket.connected || !activeWorkspaceId) {
      return;
    }
    const joinWsPayload = socketJoinWorkspaceSchema.parse({ workspaceId: activeWorkspaceId });
    socket.emit(ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, joinWsPayload);

    for (const target of joinedTargets.values()) {
      if (target.workspaceId === activeWorkspaceId) {
        const joinTargetPayload = socketJoinTargetSchema.parse(target);
        socket.emit(ATLAS_SOCKET_EVENTS.TARGET_JOIN, joinTargetPayload);
      }
    }

    emitHeartbeatNow(activeWorkspaceId);
    startHeartbeat(activeWorkspaceId);
  }

  const handleConnect = () => {
    if (disposed) return;
    updateState('live');
    rejoinActiveRooms();
  };

  const handleDisconnect = () => {
    if (disposed) return;
    stopHeartbeat();
    updateState('offline');
  };

  const handleConnectError = () => {
    if (disposed) return;
    stopHeartbeat();
    updateState('offline');
  };

  const handleReconnectAttempt = () => {
    if (disposed) return;
    updateState('connecting');
  };

  const handlePresenceState = (raw: unknown) => {
    const parsed = parsePresenceStateEvent(raw);
    if (parsed) {
      callbacks.onPresenceState?.(parsed);
    }
  };

  const handleCommentCreated = (raw: unknown) => {
    const parsed = collaborationCommentSummarySchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onCommentCreated?.(parsed.data);
    }
  };

  const handleNotificationCreated = (raw: unknown) => {
    const parsed = workspaceNotificationSummarySchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onNotificationCreated?.(parsed.data);
    }
  };

  const handleNotificationUpdated = (raw: unknown) => {
    const parsed = parseNotificationUpdatedEvent(raw);
    if (parsed) {
      callbacks.onNotificationUpdated?.(parsed);
    }
  };

  const handleJobStatus = (raw: unknown) => {
    const parsed = realtimeJobStatusEventSchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onJobStatus?.(parsed.data);
    }
  };

  const handleBugStatus = (raw: unknown) => {
    const parsed = realtimeBugStatusEventSchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onBugStatus?.(parsed.data);
    }
  };

  const handlePatchStatus = (raw: unknown) => {
    const parsed = realtimePatchStatusEventSchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onPatchStatus?.(parsed.data);
    }
  };

  const handleCollaborationError = (raw: unknown) => {
    const parsed = collaborationErrorEventSchema.safeParse(raw);
    if (parsed.success) {
      callbacks.onCollaborationError?.(parsed.data);
    }
  };

  socket.on('connect', handleConnect);
  socket.on('disconnect', handleDisconnect);
  socket.on('connect_error', handleConnectError);
  socket.io?.on?.('reconnect_attempt', handleReconnectAttempt);
  socket.on(ATLAS_SOCKET_EVENTS.PRESENCE_STATE, handlePresenceState);
  socket.on(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, handleCommentCreated);
  socket.on(ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED, handleNotificationCreated);
  socket.on(ATLAS_SOCKET_EVENTS.NOTIFICATION_UPDATED, handleNotificationUpdated);
  socket.on(ATLAS_SOCKET_EVENTS.JOB_STATUS, handleJobStatus);
  socket.on(ATLAS_SOCKET_EVENTS.BUG_STATUS, handleBugStatus);
  socket.on(ATLAS_SOCKET_EVENTS.PATCH_STATUS, handlePatchStatus);
  socket.on(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, handleCollaborationError);

  if (socket.connected) {
    updateState('live');
  }

  return {
    get connectionState() {
      return state;
    },

    setCallbacks(nextCallbacks: CollaborationSocketCallbacks) {
      callbacks = nextCallbacks;
    },

    joinWorkspace(workspaceId: string) {
      if (disposed) return;
      const validated = socketJoinWorkspaceSchema.parse({ workspaceId });
      activeWorkspaceId = validated.workspaceId;
      if (socket.connected) {
        socket.emit(ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, validated);
        emitHeartbeatNow(validated.workspaceId);
        startHeartbeat(validated.workspaceId);
      }
    },

    leaveWorkspace(workspaceId: string) {
      if (disposed) return;
      const validated = socketLeaveWorkspaceSchema.parse({ workspaceId });
      for (const [key, target] of joinedTargets.entries()) {
        if (target.workspaceId === validated.workspaceId) {
          joinedTargets.delete(key);
        }
      }
      if (activeWorkspaceId === validated.workspaceId) {
        activeWorkspaceId = null;
        activeTarget = null;
        stopHeartbeat();
      }
      if (socket.connected) {
        socket.emit(ATLAS_SOCKET_EVENTS.WORKSPACE_LEAVE, validated);
      }
    },

    joinTarget(workspaceId: string, targetType: CollaborationCommentTargetType, targetId: string) {
      if (disposed) return;
      const validated = socketJoinTargetSchema.parse({ workspaceId, targetType, targetId });
      joinedTargets.set(targetKey(validated), validated);
      if (socket.connected) {
        socket.emit(ATLAS_SOCKET_EVENTS.TARGET_JOIN, validated);
      }
    },

    leaveTarget(workspaceId: string, targetType: CollaborationCommentTargetType, targetId: string) {
      if (disposed) return;
      const validated = socketLeaveTargetSchema.parse({ workspaceId, targetType, targetId });
      joinedTargets.delete(targetKey(validated));
      if (
        activeTarget &&
        activeTarget.targetType === validated.targetType &&
        activeTarget.targetId === validated.targetId
      ) {
        activeTarget = null;
      }
      if (socket.connected) {
        socket.emit(ATLAS_SOCKET_EVENTS.TARGET_LEAVE, validated);
      }
    },

    setActiveTarget(target) {
      activeTarget = target;
      if (activeWorkspaceId && socket.connected && !disposed) {
        emitHeartbeatNow(activeWorkspaceId);
      }
    },

    sendHeartbeat(workspaceId: string, nextTarget) {
      if (disposed || !socket.connected) return;
      if (nextTarget !== undefined) {
        activeTarget = nextTarget;
      }
      const payload = socketPresenceHeartbeatSchema.parse({
        workspaceId,
        activeTargetType: activeTarget?.targetType ?? null,
        activeTargetId: activeTarget?.targetId ?? null,
      });
      socket.emit(ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT, payload);
    },

    createComment(input: SocketCreateCommentInput): Promise<CollaborationCommentSummary> {
      if (disposed || !socket.connected) {
        return Promise.reject(
          new CollaborationSocketError('Collaboration socket is not connected.', 'SOCKET_OFFLINE'),
        );
      }

      const payload = socketCreateCommentSchema.parse(input);
      return new Promise<CollaborationCommentSummary>((resolve, reject) => {
        socket
          .timeout(SOCKET_ACK_TIMEOUT_MS)
          .emit(ATLAS_SOCKET_EVENTS.COMMENT_CREATE, payload, (err: unknown, ack: unknown) => {
            if (err) {
              reject(
                new CollaborationSocketError(
                  'Timed out waiting for realtime comment confirmation.',
                  'SOCKET_TIMEOUT',
                ),
              );
              return;
            }

            const errAck = parseErrorAck(ack);
            if (errAck) {
              reject(
                new CollaborationSocketError(
                  errAck.message ?? 'Failed to create comment.',
                  errAck.code ?? 'COLLABORATION_ERROR',
                ),
              );
              return;
            }

            const okComment = parseCommentAck(ack);
            if (okComment) {
              resolve(okComment);
              return;
            }

            reject(
              new CollaborationSocketError(
                'Unexpected comment acknowledgment payload from collaboration server.',
                'INVALID_ACK',
              ),
            );
          });
      });
    },

    markNotificationRead(
      workspaceId: string,
      notificationId: string,
    ): Promise<NotificationUpdatedEvent> {
      if (disposed || !socket.connected) {
        return Promise.reject(
          new CollaborationSocketError('Collaboration socket is not connected.', 'SOCKET_OFFLINE'),
        );
      }

      const payload = socketMarkNotificationReadSchema.parse({ workspaceId, notificationId });
      return new Promise<NotificationUpdatedEvent>((resolve, reject) => {
        socket
          .timeout(SOCKET_ACK_TIMEOUT_MS)
          .emit(
            ATLAS_SOCKET_EVENTS.NOTIFICATION_MARK_READ,
            payload,
            (err: unknown, ack: unknown) => {
              if (err) {
                reject(
                  new CollaborationSocketError(
                    'Timed out waiting for notification read confirmation.',
                    'SOCKET_TIMEOUT',
                  ),
                );
                return;
              }

              const errAck = parseErrorAck(ack);
              if (errAck) {
                reject(
                  new CollaborationSocketError(
                    errAck.message ?? 'Failed to mark notification as read.',
                    errAck.code ?? 'COLLABORATION_ERROR',
                  ),
                );
                return;
              }

              const okAck = parseMarkNotificationReadAck(ack);
              if (okAck) {
                resolve(okAck);
                return;
              }

              reject(
                new CollaborationSocketError(
                  'Unexpected notification acknowledgment payload from collaboration server.',
                  'INVALID_ACK',
                ),
              );
            },
          );
      });
    },

    disconnect() {
      if (disposed) return;
      disposed = true;
      stopHeartbeat();
      joinedTargets.clear();
      activeWorkspaceId = null;
      activeTarget = null;
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect_error', handleConnectError);
      socket.io?.off?.('reconnect_attempt', handleReconnectAttempt);
      socket.off(ATLAS_SOCKET_EVENTS.PRESENCE_STATE, handlePresenceState);
      socket.off(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, handleCommentCreated);
      socket.off(ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED, handleNotificationCreated);
      socket.off(ATLAS_SOCKET_EVENTS.NOTIFICATION_UPDATED, handleNotificationUpdated);
      socket.off(ATLAS_SOCKET_EVENTS.JOB_STATUS, handleJobStatus);
      socket.off(ATLAS_SOCKET_EVENTS.BUG_STATUS, handleBugStatus);
      socket.off(ATLAS_SOCKET_EVENTS.PATCH_STATUS, handlePatchStatus);
      socket.off(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, handleCollaborationError);
      socket.disconnect();
      updateState('offline');
    },
  };
}
