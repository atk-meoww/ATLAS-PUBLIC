import { describe, expect, it } from 'vitest';
import {
  ATLAS_SOCKET_EVENTS,
  collaborationCommentSummarySchema,
  collaborationCommentTargetTypeSchema,
  collaborationErrorEventSchema,
  createCommentSchema,
  listCommentsQuerySchema,
  listCommentsResponseSchema,
  listNotificationsQuerySchema,
  listNotificationsResponseSchema,
  listPresenceResponseSchema,
  markNotificationsReadResponseSchema,
  markNotificationsReadSchema,
  presenceEntrySchema,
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
  workspaceNotificationTypeSchema,
} from './index';

describe('collaboration contracts', () => {
  it('defines canonical Socket.IO event names', () => {
    expect(ATLAS_SOCKET_EVENTS).toEqual({
      WORKSPACE_JOIN: 'workspace:join',
      WORKSPACE_LEAVE: 'workspace:leave',
      TARGET_JOIN: 'target:join',
      TARGET_LEAVE: 'target:leave',
      PRESENCE_HEARTBEAT: 'presence:heartbeat',
      COMMENT_CREATE: 'comment:create',
      NOTIFICATION_MARK_READ: 'notification:mark_read',
      PRESENCE_STATE: 'presence:state',
      COMMENT_CREATED: 'comment:created',
      NOTIFICATION_CREATED: 'notification:created',
      NOTIFICATION_UPDATED: 'notification:updated',
      JOB_STATUS: 'job:status',
      BUG_STATUS: 'bug:status',
      PATCH_STATUS: 'patch:status',
      COLLABORATION_ERROR: 'collaboration:error',
    });
  });

  it('validates target types and notification types', () => {
    expect(collaborationCommentTargetTypeSchema.parse('bug_report')).toBe('bug_report');
    expect(collaborationCommentTargetTypeSchema.parse('patch_proposal')).toBe('patch_proposal');
    expect(() => collaborationCommentTargetTypeSchema.parse('workspace')).toThrow();

    for (const type of [
      'comment_mention',
      'comment_reply',
      'bug_status_changed',
      'patch_status_changed',
    ]) {
      expect(workspaceNotificationTypeSchema.parse(type)).toBe(type);
    }
    expect(() => workspaceNotificationTypeSchema.parse('job_status_changed')).toThrow();
  });

  it('validates REST query schemas with defaults and bounds', () => {
    expect(
      listCommentsQuerySchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
      }),
    ).toEqual({
      targetType: 'bug_report',
      targetId: 'bug_1',
      limit: 50,
    });

    expect(
      listCommentsQuerySchema.parse({
        targetType: 'patch_proposal',
        targetId: 'patch_1',
        limit: '25',
      }),
    ).toEqual({
      targetType: 'patch_proposal',
      targetId: 'patch_1',
      limit: 25,
    });

    expect(() =>
      listCommentsQuerySchema.parse({
        targetType: 'bug_report',
        targetId: '',
      }),
    ).toThrow();
    expect(() =>
      listCommentsQuerySchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        limit: 101,
      }),
    ).toThrow();

    expect(listNotificationsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listNotificationsQuerySchema.parse({ unreadOnly: 'true', limit: '10' })).toEqual({
      unreadOnly: true,
      limit: 10,
    });
    expect(listNotificationsQuerySchema.parse({ unreadOnly: 'false', limit: '10' })).toEqual({
      unreadOnly: false,
      limit: 10,
    });
  });

  it('enforces strict body validation, control-char rejection, and limits on createCommentSchema', () => {
    const parsed = createCommentSchema.parse({
      targetType: 'bug_report',
      targetId: 'bug_1',
      parentCommentId: '  cmt_0  ',
      body: '  Investigating @alice\nLine 2\tindented  ',
      mentionedUserIds: ['usr_2'],
    });
    expect(parsed).toEqual({
      targetType: 'bug_report',
      targetId: 'bug_1',
      parentCommentId: 'cmt_0',
      body: 'Investigating @alice\nLine 2\tindented',
      mentionedUserIds: ['usr_2'],
    });

    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'Hello',
        authorUserId: 'spoofed',
      }),
    ).toThrow();

    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: '   ',
      }),
    ).toThrow();
    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'a'.repeat(4001),
      }),
    ).toThrow();
    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'bad\0null',
      }),
    ).toThrow();
    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'bad\x07bell',
      }),
    ).toThrow();

    expect(() =>
      createCommentSchema.parse({
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'Too many mentions',
        mentionedUserIds: Array.from({ length: 21 }, (_, idx) => `usr_${idx}`),
      }),
    ).toThrow();
  });

  it('validates markNotificationsReadSchema strictly', () => {
    expect(markNotificationsReadSchema.parse({ notificationIds: ['notif_1'] })).toEqual({
      notificationIds: ['notif_1'],
    });
    expect(markNotificationsReadSchema.parse({ markAll: true })).toEqual({ markAll: true });

    expect(() => markNotificationsReadSchema.parse({})).toThrow();
    expect(() => markNotificationsReadSchema.parse({ markAll: false })).toThrow();
    expect(() => markNotificationsReadSchema.parse({ notificationIds: [] })).toThrow();
    expect(() => markNotificationsReadSchema.parse({ markAll: true, extra: 'nope' })).toThrow();
  });

  it('validates strict Socket.IO inbound payloads and paired presence target refinement', () => {
    expect(socketJoinWorkspaceSchema.parse({ workspaceId: 'ws_1' })).toEqual({
      workspaceId: 'ws_1',
    });
    expect(() => socketJoinWorkspaceSchema.parse({ workspaceId: 'ws_1', role: 'OWNER' })).toThrow();

    expect(socketLeaveWorkspaceSchema.parse({ workspaceId: 'ws_1' })).toEqual({
      workspaceId: 'ws_1',
    });
    expect(() => socketLeaveWorkspaceSchema.parse({ workspaceId: 'ws_1', extra: true })).toThrow();

    expect(
      socketJoinTargetSchema.parse({
        workspaceId: 'ws_1',
        targetType: 'patch_proposal',
        targetId: 'patch_1',
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      targetType: 'patch_proposal',
      targetId: 'patch_1',
    });
    expect(() =>
      socketJoinTargetSchema.parse({
        workspaceId: 'ws_1',
        targetType: 'unknown',
        targetId: 'patch_1',
      }),
    ).toThrow();

    expect(
      socketLeaveTargetSchema.parse({
        workspaceId: 'ws_1',
        targetType: 'bug_report',
        targetId: 'bug_1',
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      targetType: 'bug_report',
      targetId: 'bug_1',
    });

    expect(socketPresenceHeartbeatSchema.parse({ workspaceId: 'ws_1' })).toEqual({
      workspaceId: 'ws_1',
    });
    expect(
      socketPresenceHeartbeatSchema.parse({
        workspaceId: 'ws_1',
        activeTargetType: null,
        activeTargetId: null,
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      activeTargetType: null,
      activeTargetId: null,
    });
    expect(
      socketPresenceHeartbeatSchema.parse({
        workspaceId: 'ws_1',
        activeTargetType: 'bug_report',
        activeTargetId: 'bug_1',
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      activeTargetType: 'bug_report',
      activeTargetId: 'bug_1',
    });

    expect(() =>
      socketPresenceHeartbeatSchema.parse({
        workspaceId: 'ws_1',
        activeTargetType: 'bug_report',
      }),
    ).toThrow();
    expect(() =>
      socketPresenceHeartbeatSchema.parse({
        workspaceId: 'ws_1',
        activeTargetType: null,
        activeTargetId: 'bug_1',
      }),
    ).toThrow();
    expect(() =>
      socketPresenceHeartbeatSchema.parse({
        workspaceId: 'ws_1',
        userId: 'spoofed',
      }),
    ).toThrow();

    expect(
      socketCreateCommentSchema.parse({
        workspaceId: 'ws_1',
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'Looks related to session guard',
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      targetType: 'bug_report',
      targetId: 'bug_1',
      body: 'Looks related to session guard',
    });
    expect(() =>
      socketCreateCommentSchema.parse({
        workspaceId: 'ws_1',
        targetType: 'bug_report',
        targetId: 'bug_1',
        body: 'Hello',
        extra: 1,
      }),
    ).toThrow();

    expect(
      socketMarkNotificationReadSchema.parse({
        workspaceId: 'ws_1',
        notificationId: 'notif_1',
      }),
    ).toEqual({
      workspaceId: 'ws_1',
      notificationId: 'notif_1',
    });
    expect(() =>
      socketMarkNotificationReadSchema.parse({
        workspaceId: 'ws_1',
        notificationId: 'notif_1',
        recipientUserId: 'usr_other',
      }),
    ).toThrow();
  });

  it('validates presence, comment, notification, and realtime status response schemas', () => {
    const now = '2026-12-21T00:00:00.000Z';
    const presence = presenceEntrySchema.parse({
      userId: 'usr_1',
      displayName: 'Alice Dev',
      email: 'alice@atlas.local',
      role: 'DEVELOPER',
      status: 'online',
      activeTargetType: 'bug_report',
      activeTargetId: 'bug_1',
      lastSeenAt: now,
    });
    expect(listPresenceResponseSchema.parse({ items: [presence], total: 1 }).total).toBe(1);

    const comment = collaborationCommentSummarySchema.parse({
      id: 'cmt_1',
      workspaceId: 'ws_1',
      targetType: 'bug_report',
      bugReportId: 'bug_1',
      patchProposalId: null,
      parentCommentId: null,
      author: {
        userId: 'usr_1',
        displayName: 'Alice Dev',
        email: 'alice@atlas.local',
      },
      body: 'Checking line 42',
      mentionedUserIds: ['usr_2'],
      createdAt: now,
      updatedAt: now,
    });
    expect(listCommentsResponseSchema.parse({ items: [comment], total: 1 }).total).toBe(1);

    const notification = workspaceNotificationSummarySchema.parse({
      id: 'notif_1',
      workspaceId: 'ws_1',
      recipientUserId: 'usr_2',
      actorUserId: 'usr_1',
      type: 'comment_mention',
      title: 'Alice Dev mentioned you',
      body: 'Checking line 42',
      resourceType: 'bug_report',
      resourceId: 'bug_1',
      commentId: 'cmt_1',
      readAt: null,
      createdAt: now,
    });
    expect(
      listNotificationsResponseSchema.parse({
        items: [notification],
        total: 1,
        unreadCount: 1,
      }).unreadCount,
    ).toBe(1);
    expect(
      markNotificationsReadResponseSchema.parse({
        updatedCount: 1,
        unreadCount: 0,
      }).updatedCount,
    ).toBe(1);

    expect(
      realtimeJobStatusEventSchema.parse({
        workspaceId: 'ws_1',
        jobId: 'job_1',
        jobType: 'AI_ANALYSIS',
        status: 'PROCESSING',
        repositoryId: 'repo_1',
        bugReportId: 'bug_1',
        attempts: 1,
        maxAttempts: 4,
        errorCode: null,
        errorMessage: null,
        updatedAt: now,
      }).status,
    ).toBe('PROCESSING');

    expect(
      realtimeBugStatusEventSchema.parse({
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        status: 'analyzed',
        severity: 'high',
        insufficientContext: false,
        updatedAt: now,
      }).status,
    ).toBe('analyzed');

    expect(
      realtimePatchStatusEventSchema.parse({
        workspaceId: 'ws_1',
        bugReportId: 'bug_1',
        patchId: 'patch_1',
        status: 'approved',
        updatedAt: now,
      }).status,
    ).toBe('approved');

    expect(
      collaborationErrorEventSchema.parse({
        code: 'FORBIDDEN',
        message: 'Viewer cannot create comments',
        event: ATLAS_SOCKET_EVENTS.COMMENT_CREATE,
      }).code,
    ).toBe('FORBIDDEN');
  });
});
