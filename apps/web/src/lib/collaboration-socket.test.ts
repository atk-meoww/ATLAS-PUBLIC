import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATLAS_SOCKET_EVENTS } from '@atlas/contracts';
import type { Socket } from 'socket.io-client';
import {
  DEFAULT_PRESENCE_HEARTBEAT_INTERVAL_MS,
  createCollaborationSocketClient,
  resolveCollaborationApiOrigin,
} from './collaboration-socket';

type Handler = (...args: unknown[]) => void;

class MockSocket {
  connected = false;
  readonly emitted: Array<{ event: string; payload: unknown }> = [];
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly managerHandlers = new Map<string, Set<Handler>>();
  ackResponder: ((event: string, payload: unknown) => unknown) | null = null;
  timeoutError: Error | null = null;
  disconnected = false;

  readonly io = {
    on: (event: string, fn: Handler) => {
      const set = this.managerHandlers.get(event) ?? new Set<Handler>();
      set.add(fn);
      this.managerHandlers.set(event, set);
    },
    off: (event: string, fn: Handler) => {
      this.managerHandlers.get(event)?.delete(fn);
    },
  };

  on(event: string, fn: Handler) {
    const set = this.handlers.get(event) ?? new Set<Handler>();
    set.add(fn);
    this.handlers.set(event, set);
    return this;
  }

  off(event: string, fn: Handler) {
    this.handlers.get(event)?.delete(fn);
    return this;
  }

  emit(event: string, payload?: unknown) {
    this.emitted.push({ event, payload });
    return this;
  }

  timeout(_ms: number) {
    return {
      emit: (event: string, payload: unknown, cb: (err: unknown, ack: unknown) => void) => {
        this.emitted.push({ event, payload });
        if (this.timeoutError) {
          cb(this.timeoutError, undefined);
          return;
        }
        const response = this.ackResponder ? this.ackResponder(event, payload) : undefined;
        cb(null, response);
      },
    };
  }

  disconnect() {
    this.disconnected = true;
    this.connected = false;
    return this;
  }

  trigger(event: string, ...args: unknown[]) {
    if (event === 'connect') {
      this.connected = true;
    } else if (event === 'disconnect' || event === 'connect_error') {
      this.connected = false;
    }
    for (const fn of this.handlers.get(event) ?? []) {
      fn(...args);
    }
  }

  triggerManager(event: string, ...args: unknown[]) {
    for (const fn of this.managerHandlers.get(event) ?? []) {
      fn(...args);
    }
  }
}

describe('collaboration-socket', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('resolves API origin from Electron atlasDesktop bridge when present and falls back to getApiBaseUrl', () => {
    expect(resolveCollaborationApiOrigin()).toBe('http://127.0.0.1:4000');

    vi.stubGlobal('window', {
      atlasDesktop: {
        getConfig: () => ({
          apiBaseUrl: 'http://127.0.0.1:4999/api/v1',
        }),
      },
    });
    expect(resolveCollaborationApiOrigin()).toBe('http://127.0.0.1:4999');

    vi.stubGlobal('window', {
      atlasDesktop: {
        getConfig: () => {
          throw new Error('Bridge unavailable');
        },
      },
    });
    expect(resolveCollaborationApiOrigin()).toBe('http://127.0.0.1:4000');
  });

  it('connects to <apiOrigin>/collaboration, sends heartbeats, auto-rejoins on reconnect, and disconnects cleanly', async () => {
    vi.useFakeTimers();
    const mockSocket = new MockSocket();
    const factoryCalls: Array<{ url: string; opts: unknown }> = [];
    const states: string[] = [];
    const presencePayloads: unknown[] = [];
    const commentPayloads: unknown[] = [];
    const jobPayloads: unknown[] = [];
    const bugPayloads: unknown[] = [];
    const patchPayloads: unknown[] = [];
    const notifCreatedPayloads: unknown[] = [];
    const notifUpdatedPayloads: unknown[] = [];
    const errorPayloads: unknown[] = [];

    const client = createCollaborationSocketClient({
      apiBaseUrl: 'http://127.0.0.1:4100/ignored-path',
      socketFactory: (url, opts) => {
        factoryCalls.push({ url, opts });
        return mockSocket as unknown as Socket;
      },
      onConnectionStateChange: (s) => states.push(s),
      onPresenceState: (p) => presencePayloads.push(p),
      onCommentCreated: (c) => commentPayloads.push(c),
      onNotificationCreated: (n) => notifCreatedPayloads.push(n),
      onNotificationUpdated: (u) => notifUpdatedPayloads.push(u),
      onJobStatus: (j) => jobPayloads.push(j),
      onBugStatus: (b) => bugPayloads.push(b),
      onPatchStatus: (p) => patchPayloads.push(p),
      onCollaborationError: (e) => errorPayloads.push(e),
    });

    expect(factoryCalls).toEqual([
      {
        url: 'http://127.0.0.1:4100/collaboration',
        opts: {
          withCredentials: true,
          transports: ['websocket', 'polling'],
          autoConnect: true,
        },
      },
    ]);
    expect(client.connectionState).toBe('connecting');

    client.joinWorkspace('ws_1');
    client.joinTarget('ws_1', 'bug_report', 'bug_1');
    client.setActiveTarget({ targetType: 'bug_report', targetId: 'bug_1' });

    mockSocket.trigger('connect');
    expect(client.connectionState).toBe('live');
    expect(states).toContain('live');

    expect(mockSocket.emitted).toEqual([
      { event: ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN, payload: { workspaceId: 'ws_1' } },
      {
        event: ATLAS_SOCKET_EVENTS.TARGET_JOIN,
        payload: { workspaceId: 'ws_1', targetType: 'bug_report', targetId: 'bug_1' },
      },
      {
        event: ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
        payload: {
          workspaceId: 'ws_1',
          activeTargetType: 'bug_report',
          activeTargetId: 'bug_1',
        },
      },
    ]);

    vi.advanceTimersByTime(DEFAULT_PRESENCE_HEARTBEAT_INTERVAL_MS);
    expect(
      mockSocket.emitted.filter((item) => item.event === ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT),
    ).toHaveLength(2);

    mockSocket.trigger('disconnect');
    expect(client.connectionState).toBe('offline');
    mockSocket.triggerManager('reconnect_attempt');
    expect(client.connectionState).toBe('connecting');
    mockSocket.emitted.length = 0;

    mockSocket.trigger('connect');
    expect(client.connectionState).toBe('live');
    expect(mockSocket.emitted.map((e) => e.event)).toEqual([
      ATLAS_SOCKET_EVENTS.WORKSPACE_JOIN,
      ATLAS_SOCKET_EVENTS.TARGET_JOIN,
      ATLAS_SOCKET_EVENTS.PRESENCE_HEARTBEAT,
    ]);

    const now = '2026-12-21T02:00:00.000Z';
    mockSocket.trigger(ATLAS_SOCKET_EVENTS.PRESENCE_STATE, {
      workspaceId: 'ws_1',
      items: [
        {
          userId: 'usr_1',
          displayName: 'Ada',
          email: 'ada@atlas.local',
          role: 'OWNER',
          status: 'online',
          activeTargetType: 'bug_report',
          activeTargetId: 'bug_1',
          lastSeenAt: now,
        },
      ],
      total: 1,
    });
    expect(presencePayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.COMMENT_CREATED, {
      id: 'cmt_1',
      workspaceId: 'ws_1',
      targetType: 'bug_report',
      bugReportId: 'bug_1',
      patchProposalId: null,
      parentCommentId: null,
      author: { userId: 'usr_1', displayName: 'Ada', email: 'ada@atlas.local' },
      body: 'Hello',
      mentionedUserIds: [],
      createdAt: now,
      updatedAt: now,
    });
    expect(commentPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.NOTIFICATION_CREATED, {
      id: 'notif_1',
      workspaceId: 'ws_1',
      recipientUserId: 'usr_1',
      actorUserId: 'usr_2',
      type: 'comment_mention',
      title: 'Mentioned',
      body: 'Hi @ada',
      resourceType: 'bug_report',
      resourceId: 'bug_1',
      commentId: 'cmt_1',
      readAt: null,
      createdAt: now,
    });
    expect(notifCreatedPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.NOTIFICATION_UPDATED, {
      workspaceId: 'ws_1',
      notificationIds: ['notif_1'],
      updatedCount: 1,
      unreadCount: 0,
    });
    expect(notifUpdatedPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.JOB_STATUS, {
      workspaceId: 'ws_1',
      jobId: 'job_1',
      jobType: 'AI_ANALYSIS',
      status: 'COMPLETED',
      repositoryId: 'repo_1',
      bugReportId: 'bug_1',
      attempts: 1,
      maxAttempts: 4,
      errorCode: null,
      errorMessage: null,
      updatedAt: now,
    });
    expect(jobPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.BUG_STATUS, {
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      status: 'analyzed',
      severity: 'high',
      insufficientContext: false,
      updatedAt: now,
    });
    expect(bugPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.PATCH_STATUS, {
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      patchId: 'patch_1',
      status: 'approved',
      updatedAt: now,
    });
    expect(patchPayloads).toHaveLength(1);

    mockSocket.trigger(ATLAS_SOCKET_EVENTS.COLLABORATION_ERROR, {
      code: 'FORBIDDEN',
      message: 'Viewer cannot comment',
      event: ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
    });
    expect(errorPayloads).toHaveLength(1);

    mockSocket.ackResponder = (event) => {
      if (event === ATLAS_SOCKET_EVENTS.COMMENT_CREATE) {
        return {
          ok: true,
          comment: {
            id: 'cmt_2',
            workspaceId: 'ws_1',
            targetType: 'bug_report',
            bugReportId: 'bug_1',
            patchProposalId: null,
            parentCommentId: null,
            author: { userId: 'usr_1', displayName: 'Ada', email: 'ada@atlas.local' },
            body: 'Confirmed',
            mentionedUserIds: [],
            createdAt: now,
            updatedAt: now,
          },
        };
      }
      return {
        ok: true,
        workspaceId: 'ws_1',
        notificationIds: ['notif_1'],
        updatedCount: 1,
        unreadCount: 0,
      };
    };

    const ackComment = await client.createComment({
      workspaceId: 'ws_1',
      targetType: 'bug_report',
      targetId: 'bug_1',
      body: 'Confirmed',
    });
    expect(ackComment.id).toBe('cmt_2');

    const ackRead = await client.markNotificationRead('ws_1', 'notif_1');
    expect(ackRead.unreadCount).toBe(0);

    client.disconnect();
    expect(mockSocket.disconnected).toBe(true);
    expect(client.connectionState).toBe('offline');
  });
});
