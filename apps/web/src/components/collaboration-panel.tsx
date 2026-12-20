'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { createCommentSchema } from '@atlas/contracts';
import type {
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  PresenceEntry,
  WorkspaceMemberSummary,
  WorkspaceNotificationSummary,
  WorkspaceNotificationType,
  WorkspaceRole,
} from '@atlas/shared-types';
import type { CollaborationConnectionState } from '../lib/collaboration-socket';
import {
  Badge,
  Button,
  DataList,
  DataListItem,
  FormField,
  SectionCard,
  StateNotice,
  selectClassName,
  textareaClassName,
  type BadgeVariant,
} from './primitives';
import uiStyles from './ui.module.css';

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function getConnectionBadgeProps(state: CollaborationConnectionState): {
  variant: BadgeVariant;
  label: string;
} {
  if (state === 'live') {
    return { variant: 'ok', label: 'LIVE' };
  }
  if (state === 'connecting') {
    return { variant: 'accent', label: 'CONNECTING' };
  }
  return { variant: 'warn', label: 'POLLING / OFFLINE' };
}

function formatTargetBadgeLabel(
  targetType: CollaborationCommentTargetType | null | undefined,
  targetId: string | null | undefined,
): string | null {
  if (!targetType || !targetId) {
    return null;
  }
  const prefix = targetType === 'bug_report' ? 'Bug' : 'Patch';
  const shortId = targetId.length > 10 ? `${targetId.slice(0, 8)}...` : targetId;
  return `${prefix}: ${shortId}`;
}

function getNotificationTypeBadge(type: WorkspaceNotificationType): {
  label: string;
  variant: BadgeVariant;
} {
  switch (type) {
    case 'comment_mention':
      return { label: 'MENTION', variant: 'accent' };
    case 'comment_reply':
      return { label: 'REPLY', variant: 'neutral' };
    case 'bug_status_changed':
      return { label: 'BUG STATUS', variant: 'warn' };
    case 'patch_status_changed':
      return { label: 'PATCH STATUS', variant: 'ok' };
  }
}

function canPostComments(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

export interface WorkspacePresenceBarProps {
  connectionState: CollaborationConnectionState;
  members: PresenceEntry[];
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

/**
 * Minimalist workspace presence bar displaying Socket.IO status and active workspace members.
 */
export function WorkspacePresenceBar({
  connectionState,
  members,
  onRefresh,
  isRefreshing = false,
}: WorkspacePresenceBarProps) {
  const statusBadge = getConnectionBadgeProps(connectionState);

  return (
    <SectionCard
      title="Workspace Collaboration & Presence"
      headingLevel="h2"
      ariaLabel="Workspace presence"
      description={
        connectionState === 'live'
          ? 'Realtime Socket.IO updates active for presence, comments, notifications, and job/bug status.'
          : 'Realtime socket unavailable; falling back to periodic REST polling.'
      }
      actions={
        <div className={uiStyles.row}>
          <Badge variant={statusBadge.variant}>
            <span role="status" aria-live="polite">
              {statusBadge.label}
            </span>
          </Badge>
          <Badge variant="neutral">{members.length} online</Badge>
          {onRefresh ? (
            <Button size="sm" onClick={onRefresh} disabled={isRefreshing}>
              {isRefreshing ? 'Refreshing...' : 'Sync Presence'}
            </Button>
          ) : null}
        </div>
      }
    >
      {members.length === 0 ? (
        <p className={uiStyles.mutedText}>
          {connectionState === 'live'
            ? 'No active presence leases reported yet.'
            : 'Online member presence will appear once connected or refreshed.'}
        </p>
      ) : (
        <div className={uiStyles.row} role="list" aria-label="Online workspace members">
          {members.map((member) => {
            const activeTargetLabel = formatTargetBadgeLabel(
              member.activeTargetType,
              member.activeTargetId,
            );
            return (
              <div
                key={member.userId}
                role="listitem"
                className={uiStyles.dataListItem}
                style={{ padding: 'var(--space-2) var(--space-3)' }}
              >
                <div className={uiStyles.row}>
                  <strong>{member.displayName}</strong>
                  <Badge variant="neutral">{member.role}</Badge>
                  {activeTargetLabel ? <Badge variant="accent">{activeTargetLabel}</Badge> : null}
                </div>
                <span className={uiStyles.metaText}>{member.email}</span>
              </div>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}

export interface SubmitCollaborationCommentInput {
  targetType: CollaborationCommentTargetType;
  targetId: string;
  parentCommentId?: string;
  body: string;
  mentionedUserIds?: string[];
}

export interface ThreadedCommentsPanelProps {
  targetType: CollaborationCommentTargetType;
  targetId: string;
  targetLabel?: string;
  userRole: WorkspaceRole | null;
  members: WorkspaceMemberSummary[];
  comments: CollaborationCommentSummary[];
  isLoading?: boolean;
  error?: string | null;
  connectionState: CollaborationConnectionState;
  onSubmitComment: (input: SubmitCollaborationCommentInput) => Promise<void>;
  onRefresh?: () => void;
}

interface CommentNode {
  comment: CollaborationCommentSummary;
  replies: CommentNode[];
}

function buildCommentTree(comments: CollaborationCommentSummary[]): CommentNode[] {
  const byId = new Map<string, CommentNode>();
  const ordered = [...comments].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );

  for (const comment of ordered) {
    byId.set(comment.id, { comment, replies: [] });
  }

  const roots: CommentNode[] = [];
  for (const comment of ordered) {
    const node = byId.get(comment.id);
    if (!node) continue;
    const parentNode = comment.parentCommentId ? byId.get(comment.parentCommentId) : undefined;
    if (parentNode && parentNode.comment.id !== comment.id) {
      parentNode.replies.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

/**
 * Threaded comments panel for a Bug Report or Patch Proposal with workspace-scoped @mentions.
 */
export function ThreadedCommentsPanel({
  targetType,
  targetId,
  targetLabel,
  userRole,
  members,
  comments,
  isLoading = false,
  error = null,
  connectionState,
  onSubmitComment,
  onRefresh,
}: ThreadedCommentsPanelProps) {
  const [body, setBody] = useState('');
  const [replyToId, setReplyToId] = useState('');
  const [selectedMentionIds, setSelectedMentionIds] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const canComment = canPostComments(userRole);
  const fieldPrefix = `${targetType}-${targetId}`;

  const memberByUserId = useMemo(
    () => new Map(members.map((member) => [member.userId, member])),
    [members],
  );
  const commentTree = useMemo(() => buildCommentTree(comments), [comments]);
  const replyTarget = useMemo(
    () => (replyToId ? (comments.find((c) => c.id === replyToId) ?? null) : null),
    [comments, replyToId],
  );

  function handleToggleMention(member: WorkspaceMemberSummary) {
    setSubmitError(null);
    setSelectedMentionIds((prev) => {
      const exists = prev.includes(member.userId);
      if (exists) {
        return prev.filter((id) => id !== member.userId);
      }
      const next = [...prev, member.userId];
      const mentionToken = `@${member.email}`;
      setBody((currentBody) => {
        if (currentBody.toLowerCase().includes(mentionToken.toLowerCase())) {
          return currentBody;
        }
        const trimmedEnd = currentBody.trimEnd();
        return trimmedEnd ? `${trimmedEnd} ${mentionToken} ` : `${mentionToken} `;
      });
      return next;
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canComment) return;
    setSubmitError(null);

    const activeMemberIds = new Set(members.map((member) => member.userId));
    const filteredMentions = selectedMentionIds.filter((id) => activeMemberIds.has(id));

    const parsed = createCommentSchema.safeParse({
      targetType,
      targetId,
      parentCommentId: replyToId || undefined,
      body,
      mentionedUserIds: filteredMentions.length > 0 ? filteredMentions : undefined,
    });

    if (!parsed.success) {
      setSubmitError(parsed.error.issues[0]?.message ?? 'Enter a valid comment.');
      return;
    }

    setIsSubmitting(true);
    try {
      await onSubmitComment({
        targetType: parsed.data.targetType,
        targetId: parsed.data.targetId,
        parentCommentId: parsed.data.parentCommentId,
        body: parsed.data.body,
        mentionedUserIds: parsed.data.mentionedUserIds,
      });
      setBody('');
      setReplyToId('');
      setSelectedMentionIds([]);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to post comment.');
    } finally {
      setIsSubmitting(false);
    }
  }

  function renderCommentNode(node: CommentNode, depth: number) {
    const { comment } = node;
    const indentLevel = Math.min(depth, 4);

    return (
      <div
        key={comment.id}
        className={uiStyles.stack}
        style={
          indentLevel > 0
            ? {
                marginLeft: `${indentLevel * 1}rem`,
                paddingLeft: 'var(--space-3)',
                borderLeft: '2px solid var(--border)',
              }
            : undefined
        }
      >
        <DataListItem as="article" active={replyToId === comment.id}>
          <div className={uiStyles.rowBetween}>
            <div className={uiStyles.row}>
              <strong>{comment.author.displayName}</strong>
              <span className={uiStyles.metaText}>{comment.author.email}</span>
              {comment.parentCommentId ? <Badge variant="neutral">Reply</Badge> : null}
            </div>
            <span className={uiStyles.metaText}>{formatDateTime(comment.createdAt)}</span>
          </div>

          <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{comment.body}</p>

          {comment.mentionedUserIds.length > 0 ? (
            <div className={uiStyles.row}>
              <span className={uiStyles.metaText}>Mentions:</span>
              {comment.mentionedUserIds.map((userId) => {
                const mentioned = memberByUserId.get(userId);
                return (
                  <Badge key={`${comment.id}-m-${userId}`} variant="accent">
                    @{mentioned ? mentioned.displayName : userId}
                  </Badge>
                );
              })}
            </div>
          ) : null}

          {canComment ? (
            <div className={uiStyles.row}>
              <Button
                size="sm"
                onClick={() => {
                  setReplyToId((current) => (current === comment.id ? '' : comment.id));
                  setSubmitError(null);
                }}
              >
                {replyToId === comment.id ? 'Cancel Reply' : 'Reply'}
              </Button>
            </div>
          ) : null}
        </DataListItem>

        {node.replies.map((replyNode) => renderCommentNode(replyNode, depth + 1))}
      </div>
    );
  }

  return (
    <SectionCard
      title={`Discussion (${comments.length})`}
      headingLevel="h4"
      ariaLabel={`Threaded comments for ${targetLabel ?? targetId}`}
      description={
        targetLabel
          ? `Threaded comments and @mentions on ${targetLabel}. Secrets are redacted server-side.`
          : 'Threaded comments and @mentions. Secrets are redacted server-side.'
      }
      actions={
        <div className={uiStyles.row}>
          <Badge variant={connectionState === 'live' ? 'ok' : 'neutral'}>
            {connectionState === 'live' ? 'Realtime' : 'REST'}
          </Badge>
          {onRefresh ? (
            <Button size="sm" onClick={onRefresh} disabled={isLoading}>
              {isLoading ? 'Loading...' : 'Reload'}
            </Button>
          ) : null}
        </div>
      }
    >
      {error ? <StateNotice variant="error">{error}</StateNotice> : null}

      {isLoading && comments.length === 0 ? (
        <StateNotice variant="loading">Loading discussion thread...</StateNotice>
      ) : commentTree.length === 0 ? (
        <StateNotice variant="empty">
          No comments yet on this {targetType === 'bug_report' ? 'bug report' : 'patch proposal'}.
        </StateNotice>
      ) : (
        <DataList ariaLabel={`Comments for ${targetType} ${targetId}`} scrollable maxHeight={360}>
          {commentTree.map((root) => renderCommentNode(root, 0))}
        </DataList>
      )}

      {!canComment ? (
        <StateNotice variant="info" title="Read-Only Access (VIEWER)">
          Viewers can read threaded comments and mentions in this workspace, but cannot post
          comments or trigger @mentions.
        </StateNotice>
      ) : (
        <form
          className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
          onSubmit={handleSubmit}
          noValidate
        >
          {submitError ? <StateNotice variant="error">{submitError}</StateNotice> : null}

          {replyTarget ? (
            <StateNotice
              variant="info"
              title={`Replying to ${replyTarget.author.displayName}`}
              actions={
                <Button size="sm" onClick={() => setReplyToId('')}>
                  Cancel reply
                </Button>
              }
            >
              <span className={uiStyles.metaText}>
                {replyTarget.body.length > 120
                  ? `${replyTarget.body.slice(0, 120)}...`
                  : replyTarget.body}
              </span>
            </StateNotice>
          ) : null}

          {comments.length > 0 ? (
            <FormField id={`${fieldPrefix}-reply-select`} label="Reply Target">
              <select
                id={`${fieldPrefix}-reply-select`}
                className={selectClassName()}
                value={replyToId}
                onChange={(event) => setReplyToId(event.target.value)}
                disabled={isSubmitting}
              >
                <option value="">New top-level comment</option>
                {comments.map((comment) => (
                  <option key={comment.id} value={comment.id}>
                    Reply to {comment.author.displayName}:{' '}
                    {comment.body.length > 48 ? `${comment.body.slice(0, 48)}...` : comment.body}
                  </option>
                ))}
              </select>
            </FormField>
          ) : null}

          <div className={uiStyles.stack}>
            <span className={uiStyles.fieldLabel}>Mention Workspace Members</span>
            {members.length === 0 ? (
              <span className={uiStyles.metaText}>No workspace members loaded for @mentions.</span>
            ) : (
              <div
                className={uiStyles.row}
                role="group"
                aria-label="Workspace members available to mention"
              >
                {members.map((member) => {
                  const selected = selectedMentionIds.includes(member.userId);
                  return (
                    <Button
                      key={member.userId}
                      size="sm"
                      variant={selected ? 'primary' : 'secondary'}
                      aria-pressed={selected}
                      disabled={isSubmitting}
                      onClick={() => handleToggleMention(member)}
                    >
                      @{member.displayName} ({member.role})
                    </Button>
                  );
                })}
              </div>
            )}
          </div>

          <FormField
            id={`${fieldPrefix}-comment-body`}
            label={replyTarget ? 'Reply Comment' : 'Add Comment'}
            required
            hint="Only active members of this workspace can be @mentioned. Collaboration comments are never sent to AI prompts."
          >
            <textarea
              id={`${fieldPrefix}-comment-body`}
              className={textareaClassName()}
              rows={3}
              maxLength={4000}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="Share diagnostic notes, review feedback, or @mention a teammate..."
              disabled={isSubmitting}
              required
            />
          </FormField>

          <div className={uiStyles.rowBetween}>
            <span className={uiStyles.metaText}>
              Transport: {connectionState === 'live' ? 'Socket.IO Live' : 'REST Fallback'}
            </span>
            <Button type="submit" variant="primary" size="sm" disabled={isSubmitting}>
              {isSubmitting ? 'Posting...' : replyTarget ? 'Post Reply' : 'Post Comment'}
            </Button>
          </div>
        </form>
      )}
    </SectionCard>
  );
}

export interface NotificationsPanelProps {
  notifications: WorkspaceNotificationSummary[];
  unreadCount: number;
  isLoading?: boolean;
  error?: string | null;
  connectionState: CollaborationConnectionState;
  onMarkRead: (notificationId: string) => Promise<void>;
  onMarkAllRead: () => Promise<void>;
  onRefresh?: () => void;
  onSelectTarget?: (resourceType: CollaborationCommentTargetType, resourceId: string) => void;
}

/**
 * Workspace notification feed with unread counter and per-item / bulk read actions.
 */
export function NotificationsPanel({
  notifications,
  unreadCount,
  isLoading = false,
  error = null,
  connectionState,
  onMarkRead,
  onMarkAllRead,
  onRefresh,
  onSelectTarget,
}: NotificationsPanelProps) {
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [isMarkingAll, setIsMarkingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function handleMarkOne(notificationId: string) {
    setActionError(null);
    setMutatingId(notificationId);
    try {
      await onMarkRead(notificationId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to mark notification read.');
    } finally {
      setMutatingId(null);
    }
  }

  async function handleMarkAll() {
    setActionError(null);
    setIsMarkingAll(true);
    try {
      await onMarkAllRead();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to mark all notifications read.');
    } finally {
      setIsMarkingAll(false);
    }
  }

  return (
    <SectionCard
      title="Notifications"
      headingLevel="h2"
      ariaLabel="Workspace notifications"
      description="Mentions, comment replies, and terminal bug/patch status updates for your account in this workspace."
      actions={
        <div className={uiStyles.row}>
          <Badge variant={unreadCount > 0 ? 'accent' : 'neutral'}>{unreadCount} unread</Badge>
          <Badge variant={connectionState === 'live' ? 'ok' : 'neutral'}>
            {connectionState === 'live' ? 'LIVE' : 'POLLING'}
          </Badge>
          {onRefresh ? (
            <Button size="sm" onClick={onRefresh} disabled={isLoading}>
              {isLoading ? 'Loading...' : 'Refresh'}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleMarkAll()}
            disabled={unreadCount === 0 || isMarkingAll}
          >
            {isMarkingAll ? 'Marking...' : 'Mark all read'}
          </Button>
        </div>
      }
    >
      {error ? <StateNotice variant="error">{error}</StateNotice> : null}
      {actionError ? <StateNotice variant="error">{actionError}</StateNotice> : null}

      {isLoading && notifications.length === 0 ? (
        <StateNotice variant="loading">Loading workspace notifications...</StateNotice>
      ) : notifications.length === 0 ? (
        <StateNotice variant="empty">No notifications in this workspace yet.</StateNotice>
      ) : (
        <DataList ariaLabel="Workspace notifications feed" scrollable maxHeight={320}>
          {notifications.map((notification) => {
            const typeBadge = getNotificationTypeBadge(notification.type);
            const isUnread = notification.readAt === null;
            const isMutatingThis = mutatingId === notification.id;

            return (
              <DataListItem key={notification.id} as="article" active={isUnread}>
                <div className={uiStyles.rowBetween}>
                  <div className={uiStyles.row}>
                    <Badge variant={typeBadge.variant}>{typeBadge.label}</Badge>
                    {isUnread ? <Badge variant="accent">UNREAD</Badge> : null}
                    <strong>{notification.title}</strong>
                  </div>
                  <span className={uiStyles.metaText}>
                    {formatDateTime(notification.createdAt)}
                  </span>
                </div>

                <p className={uiStyles.mutedText}>{notification.body}</p>

                <div className={uiStyles.row}>
                  {onSelectTarget ? (
                    <Button
                      size="sm"
                      onClick={() =>
                        onSelectTarget(notification.resourceType, notification.resourceId)
                      }
                    >
                      Open {notification.resourceType === 'bug_report' ? 'Bug' : 'Patch'}
                    </Button>
                  ) : null}
                  {isUnread ? (
                    <Button
                      size="sm"
                      onClick={() => void handleMarkOne(notification.id)}
                      disabled={isMutatingThis || isMarkingAll}
                    >
                      {isMutatingThis ? 'Marking...' : 'Mark read'}
                    </Button>
                  ) : (
                    <span className={uiStyles.metaText}>
                      Read {formatDateTime(notification.readAt)}
                    </span>
                  )}
                </div>
              </DataListItem>
            );
          })}
        </DataList>
      )}
    </SectionCard>
  );
}
