import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  NotificationsPanel,
  ThreadedCommentsPanel,
  WorkspacePresenceBar,
} from './collaboration-panel';

describe('Collaboration UI panels SSR rendering', () => {
  const now = '2026-12-21T02:00:00.000Z';

  it('renders WorkspacePresenceBar with LIVE and POLLING / OFFLINE states and active target badge', () => {
    const liveHtml = renderToStaticMarkup(
      createElement(WorkspacePresenceBar, {
        connectionState: 'live',
        members: [
          {
            userId: 'usr_1',
            displayName: 'Ada Lovelace',
            email: 'ada@atlas.local',
            role: 'OWNER',
            status: 'online',
            activeTargetType: 'bug_report',
            activeTargetId: 'bug_123',
            lastSeenAt: now,
          },
        ],
      }),
    );

    expect(liveHtml).toContain('LIVE');
    expect(liveHtml).toContain('1 online');
    expect(liveHtml).toContain('Ada Lovelace');
    expect(liveHtml).toContain('OWNER');
    expect(liveHtml).toContain('Bug: bug_123');

    const offlineHtml = renderToStaticMarkup(
      createElement(WorkspacePresenceBar, {
        connectionState: 'offline',
        members: [],
      }),
    );

    expect(offlineHtml).toContain('POLLING / OFFLINE');
    expect(offlineHtml).toContain('0 online');
  });

  it('renders ThreadedCommentsPanel with nested replies, workspace-only @mentions, and VIEWER read-only notice', () => {
    const members = [
      {
        id: 'mem_1',
        workspaceId: 'ws_1',
        userId: 'usr_1',
        email: 'ada@atlas.local',
        displayName: 'Ada Lovelace',
        role: 'OWNER' as const,
        createdAt: now,
      },
      {
        id: 'mem_2',
        workspaceId: 'ws_1',
        userId: 'usr_2',
        email: 'bob@atlas.local',
        displayName: 'Bob Builder',
        role: 'DEVELOPER' as const,
        createdAt: now,
      },
    ];

    const comments = [
      {
        id: 'cmt_1',
        workspaceId: 'ws_1',
        targetType: 'bug_report' as const,
        bugReportId: 'bug_1',
        patchProposalId: null,
        parentCommentId: null,
        author: {
          userId: 'usr_1',
          displayName: 'Ada Lovelace',
          email: 'ada@atlas.local',
        },
        body: 'Initial root comment',
        mentionedUserIds: ['usr_2'],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'cmt_2',
        workspaceId: 'ws_1',
        targetType: 'bug_report' as const,
        bugReportId: 'bug_1',
        patchProposalId: null,
        parentCommentId: 'cmt_1',
        author: {
          userId: 'usr_2',
          displayName: 'Bob Builder',
          email: 'bob@atlas.local',
        },
        body: 'Nested reply',
        mentionedUserIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const devHtml = renderToStaticMarkup(
      createElement(ThreadedCommentsPanel, {
        targetType: 'bug_report',
        targetId: 'bug_1',
        targetLabel: 'SessionGuard 500',
        userRole: 'DEVELOPER',
        members,
        comments,
        connectionState: 'live',
        onSubmitComment: async () => undefined,
      }),
    );

    expect(devHtml).toContain('Initial root comment');
    expect(devHtml).toContain('Nested reply');
    expect(devHtml).toContain('@Bob Builder');
    expect(devHtml).toContain('Reply');
    expect(devHtml).toContain('Post Comment');

    const viewerHtml = renderToStaticMarkup(
      createElement(ThreadedCommentsPanel, {
        targetType: 'patch_proposal',
        targetId: 'patch_1',
        userRole: 'VIEWER',
        members,
        comments: [],
        connectionState: 'offline',
        onSubmitComment: async () => undefined,
      }),
    );

    expect(viewerHtml).toContain('Read-Only Access (VIEWER)');
    expect(viewerHtml).not.toContain('Post Comment');
  });

  it('renders NotificationsPanel with unread counter, Mark read, and Mark all read actions', () => {
    const html = renderToStaticMarkup(
      createElement(NotificationsPanel, {
        unreadCount: 1,
        connectionState: 'live',
        notifications: [
          {
            id: 'notif_1',
            workspaceId: 'ws_1',
            recipientUserId: 'usr_2',
            actorUserId: 'usr_1',
            type: 'comment_mention',
            title: 'Ada Lovelace mentioned you',
            body: 'Please check SessionGuard',
            resourceType: 'bug_report',
            resourceId: 'bug_1',
            commentId: 'cmt_1',
            readAt: null,
            createdAt: now,
          },
        ],
        onMarkRead: async () => undefined,
        onMarkAllRead: async () => undefined,
      }),
    );

    expect(html).toContain('1 unread');
    expect(html).toContain('Mark all read');
    expect(html).toContain('Mark read');
    expect(html).toContain('MENTION');
    expect(html).toContain('Ada Lovelace mentioned you');
  });
});
