import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  type OnModuleInit,
} from '@nestjs/common';
import type { z } from 'zod';
import { redactSensitiveContent } from '@atlas/ai-sdk';
import {
  createCommentSchema,
  type ListCommentsQuery,
  type ListNotificationsQuery,
  type MarkNotificationsReadInput,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  ListCommentsResponse,
  ListNotificationsResponse,
  ListPresenceResponse,
  MarkNotificationsReadResponse,
  PatchProposalStatus,
  RealtimeBugStatusEvent,
  WorkspaceMemberSummary,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import type { AuthenticatedContext } from '../auth/auth.service';
import { API_LOGGER_TOKEN } from '../common/tokens';
import {
  WORKSPACES_REPOSITORY,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from '../workspaces/workspaces.repository';
import {
  COLLABORATION_REPOSITORY_PORT,
  type CollaborationRepositoryPort,
  type CreateWorkspaceNotificationRecordInput,
} from './collaboration.repository';
import { PRESENCE_STORE_PORT, type PresenceStorePort } from './presence.store';
import { CollaborationRateLimiter } from './rate-limiter';
import { RealtimeEventsService } from './realtime-events.service';

const MENTION_REGEX = /(?:^|[\s([>,])@([A-Za-z0-9._+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)/g;

function slugifyDisplayName(displayName: string): string {
  return displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function compactDisplayName(displayName: string): string {
  return displayName.trim().toLowerCase().replace(/\s+/g, '');
}

function addUniqueOrAmbiguous(
  map: Map<string, WorkspaceMemberSummary | 'AMBIGUOUS'>,
  key: string,
  member: WorkspaceMemberSummary,
): void {
  if (!key) {
    return;
  }
  const existing = map.get(key);
  if (!existing) {
    map.set(key, member);
    return;
  }
  if (existing !== 'AMBIGUOUS' && existing.userId !== member.userId) {
    map.set(key, 'AMBIGUOUS');
  }
}

function resolveWorkspaceMentions(
  redactedBody: string,
  explicitMentionedUserIds: readonly string[] | undefined,
  activeMembers: readonly WorkspaceMemberSummary[],
): string[] {
  const byUserId = new Map<string, WorkspaceMemberSummary>();
  const byEmailLower = new Map<string, WorkspaceMemberSummary>();
  const byLocalPartLower = new Map<string, WorkspaceMemberSummary | 'AMBIGUOUS'>();
  const byDisplaySlugLower = new Map<string, WorkspaceMemberSummary | 'AMBIGUOUS'>();
  const byDisplayCompactLower = new Map<string, WorkspaceMemberSummary | 'AMBIGUOUS'>();

  for (const member of activeMembers) {
    byUserId.set(member.userId, member);
    const emailLower = member.email.trim().toLowerCase();
    byEmailLower.set(emailLower, member);
    const atIdx = emailLower.indexOf('@');
    if (atIdx > 0) {
      addUniqueOrAmbiguous(byLocalPartLower, emailLower.slice(0, atIdx), member);
    }
    addUniqueOrAmbiguous(byDisplaySlugLower, slugifyDisplayName(member.displayName), member);
    addUniqueOrAmbiguous(byDisplayCompactLower, compactDisplayName(member.displayName), member);
  }

  const resolvedIds = new Set<string>();

  if (explicitMentionedUserIds) {
    for (const candidateId of explicitMentionedUserIds) {
      if (byUserId.has(candidateId)) {
        resolvedIds.add(candidateId);
      }
    }
  }

  const resolveSingleToken = (rawToken: string): WorkspaceMemberSummary | null => {
    const byId = byUserId.get(rawToken);
    if (byId) {
      return byId;
    }

    const lower = rawToken.toLowerCase();
    const byEmail = byEmailLower.get(lower);
    if (byEmail) {
      return byEmail;
    }

    const byLocal = byLocalPartLower.get(lower);
    if (byLocal && byLocal !== 'AMBIGUOUS') {
      return byLocal;
    }

    const bySlug = byDisplaySlugLower.get(lower);
    if (bySlug && bySlug !== 'AMBIGUOUS') {
      return bySlug;
    }

    const byCompact = byDisplayCompactLower.get(lower);
    if (byCompact && byCompact !== 'AMBIGUOUS') {
      return byCompact;
    }

    return null;
  };

  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = MENTION_REGEX.exec(redactedBody);
  while (match !== null) {
    const rawToken = match[1];
    if (rawToken) {
      const matched =
        resolveSingleToken(rawToken) ?? resolveSingleToken(rawToken.replace(/[.,;:!?]+$/, ''));
      if (matched) {
        resolvedIds.add(matched.userId);
      }
    }
    match = MENTION_REGEX.exec(redactedBody);
  }

  return Array.from(resolvedIds);
}

/**
 * Coordinates workspace-scoped collaboration: presence, secret-redacted threaded
 * comments, scoped @mention resolution, notifications, RBAC, and rate limiting.
 */
@Injectable()
export class CollaborationService implements OnModuleInit {
  constructor(
    @Inject(COLLABORATION_REPOSITORY_PORT)
    private readonly repository: CollaborationRepositoryPort,
    @Inject(WORKSPACES_REPOSITORY)
    private readonly workspacesRepository: WorkspacesRepository,
    @Inject(PRESENCE_STORE_PORT)
    private readonly presenceStore: PresenceStorePort,
    @Inject(CollaborationRateLimiter)
    private readonly rateLimiter: CollaborationRateLimiter,
    @Inject(RealtimeEventsService)
    private readonly realtimeEvents: RealtimeEventsService,
    @Inject(AuditService)
    private readonly auditService: AuditService,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  onModuleInit(): void {
    this.realtimeEvents.setBugStatusTerminalHook(async (event) => {
      await this.persistBugTerminalNotification(event, null);
    });
  }

  async assertMembership(workspaceId: string, userId: string): Promise<WorkspaceMembershipRecord> {
    const membership = await this.workspacesRepository.findMembership(workspaceId, userId);
    if (!membership) {
      throw new ForbiddenException('You do not have access to this workspace');
    }
    return membership;
  }

  async assertTargetInWorkspace(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): Promise<void> {
    const exists = await this.repository.targetExistsInWorkspace(workspaceId, targetType, targetId);
    if (!exists) {
      throw new NotFoundException(
        targetType === 'bug_report' ? 'Bug report not found' : 'Patch proposal not found',
      );
    }
  }

  async listPresence(workspaceId: string, userId: string): Promise<ListPresenceResponse> {
    await this.assertMembership(workspaceId, userId);
    const items = await this.presenceStore.getOnlineUsers(workspaceId);
    return {
      items,
      total: items.length,
    };
  }

  async recordHeartbeat(
    workspaceId: string,
    auth: AuthenticatedContext,
    socketId: string,
    input: {
      activeTargetType?: CollaborationCommentTargetType | null;
      activeTargetId?: string | null;
    },
  ): Promise<ListPresenceResponse> {
    const membership = await this.assertMembership(workspaceId, auth.userId);
    const activeTargetType = input.activeTargetType ?? null;
    const activeTargetId = input.activeTargetId ?? null;

    if ((activeTargetType === null) !== (activeTargetId === null)) {
      throw new ForbiddenException(
        'activeTargetType and activeTargetId must both be null or both be provided',
      );
    }

    if (activeTargetType !== null && activeTargetId !== null) {
      await this.assertTargetInWorkspace(workspaceId, activeTargetType, activeTargetId);
    }

    await this.presenceStore.upsert({
      workspaceId,
      userId: auth.userId,
      socketId,
      displayName: auth.displayName,
      email: auth.email,
      role: membership.role,
      activeTargetType,
      activeTargetId,
    });

    const items = await this.presenceStore.getOnlineUsers(workspaceId);
    this.realtimeEvents.emitPresenceState(workspaceId, items);

    return {
      items,
      total: items.length,
    };
  }

  async listComments(
    workspaceId: string,
    userId: string,
    query: ListCommentsQuery,
  ): Promise<ListCommentsResponse> {
    await this.assertMembership(workspaceId, userId);
    await this.assertTargetInWorkspace(workspaceId, query.targetType, query.targetId);
    return this.repository.listComments(workspaceId, query.targetType, query.targetId, query.limit);
  }

  async createComment(
    workspaceId: string,
    auth: AuthenticatedContext,
    input: z.output<typeof createCommentSchema>,
  ): Promise<CollaborationCommentSummary> {
    const membership = await this.assertMembership(workspaceId, auth.userId);
    if (membership.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot post collaboration comments or mentions');
    }

    const rateLimit = this.rateLimiter.consumeCommentCreate(workspaceId, auth.userId);
    if (!rateLimit.allowed) {
      throw new HttpException(
        'Comment creation rate limit exceeded; retry shortly',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.assertTargetInWorkspace(workspaceId, input.targetType, input.targetId);

    const parentComment = input.parentCommentId
      ? await this.repository.findCommentInTarget(
          workspaceId,
          input.targetType,
          input.targetId,
          input.parentCommentId,
        )
      : null;

    if (input.parentCommentId && !parentComment) {
      throw new NotFoundException('Parent comment not found');
    }

    const redactedBody = redactSensitiveContent(input.body.trim());
    const activeMembers = await this.repository.listActiveMembers(workspaceId);
    const activeMemberIds = new Set(activeMembers.map((member) => member.userId));
    const mentionedUserIds = resolveWorkspaceMentions(
      redactedBody,
      input.mentionedUserIds,
      activeMembers,
    );

    const comment = await this.repository.createComment({
      workspaceId,
      targetType: input.targetType,
      bugReportId: input.targetType === 'bug_report' ? input.targetId : null,
      patchProposalId: input.targetType === 'patch_proposal' ? input.targetId : null,
      parentCommentId: input.parentCommentId ?? null,
      authorUserId: auth.userId,
      body: redactedBody,
      mentionedUserIds,
    });

    const notificationInputs: CreateWorkspaceNotificationRecordInput[] = [];
    const notifiedMentionRecipients = new Set<string>();
    const previewBody = redactedBody.slice(0, 240);

    for (const recipientUserId of mentionedUserIds) {
      if (recipientUserId === auth.userId || !activeMemberIds.has(recipientUserId)) {
        continue;
      }
      notifiedMentionRecipients.add(recipientUserId);
      notificationInputs.push({
        workspaceId,
        recipientUserId,
        actorUserId: auth.userId,
        type: 'comment_mention',
        title: `${auth.displayName} mentioned you`,
        body: previewBody,
        resourceType: input.targetType,
        resourceId: input.targetId,
        commentId: comment.id,
      });
    }

    if (
      parentComment &&
      parentComment.author.userId !== auth.userId &&
      !notifiedMentionRecipients.has(parentComment.author.userId) &&
      activeMemberIds.has(parentComment.author.userId)
    ) {
      notificationInputs.push({
        workspaceId,
        recipientUserId: parentComment.author.userId,
        actorUserId: auth.userId,
        type: 'comment_reply',
        title: `${auth.displayName} replied to your comment`,
        body: previewBody,
        resourceType: input.targetType,
        resourceId: input.targetId,
        commentId: comment.id,
      });
    }

    if (notificationInputs.length > 0) {
      const createdNotifications = await this.repository.createNotifications(notificationInputs);
      for (const notification of createdNotifications) {
        this.realtimeEvents.emitNotificationCreated(notification);
      }
    }

    this.realtimeEvents.emitCommentCreated(comment);

    await this.auditService.record({
      workspaceId,
      actorUserId: auth.userId,
      action: 'collaboration.comment.created',
      resourceType: 'collaboration_comment',
      resourceId: comment.id,
      metadata: {
        targetType: input.targetType,
        targetId: input.targetId,
        parentCommentId: input.parentCommentId ?? null,
        mentionCount: comment.mentionedUserIds.length,
      },
    });

    return comment;
  }

  async listNotifications(
    workspaceId: string,
    userId: string,
    query: ListNotificationsQuery,
  ): Promise<ListNotificationsResponse> {
    await this.assertMembership(workspaceId, userId);
    return this.repository.listNotifications(
      workspaceId,
      userId,
      query.unreadOnly ?? false,
      query.limit,
    );
  }

  async markNotificationsRead(
    workspaceId: string,
    userId: string,
    input: MarkNotificationsReadInput,
  ): Promise<MarkNotificationsReadResponse & { notificationIds: string[] }> {
    await this.assertMembership(workspaceId, userId);
    const result = await this.repository.markNotificationsRead(workspaceId, userId, input);

    this.realtimeEvents.emitNotificationUpdated(workspaceId, userId, {
      workspaceId,
      notificationIds: result.updatedIds,
      updatedCount: result.updatedCount,
      unreadCount: result.unreadCount,
    });

    return {
      updatedCount: result.updatedCount,
      unreadCount: result.unreadCount,
      notificationIds: result.updatedIds,
    };
  }

  private async persistBugTerminalNotification(
    event: RealtimeBugStatusEvent,
    actorUserId: string | null,
  ): Promise<void> {
    if (
      event.status !== 'analyzed' &&
      event.status !== 'needs_more_context' &&
      event.status !== 'failed'
    ) {
      return;
    }

    const creator = await this.repository.findBugReportCreator(
      event.workspaceId,
      event.bugReportId,
    );
    if (!creator) {
      return;
    }

    const membership = await this.workspacesRepository.findMembership(
      event.workspaceId,
      creator.createdByUserId,
    );
    if (!membership) {
      return;
    }

    const created = await this.repository.createNotifications([
      {
        workspaceId: event.workspaceId,
        recipientUserId: creator.createdByUserId,
        actorUserId,
        type: 'bug_status_changed',
        title: `Bug analysis ${event.status.replace(/_/g, ' ')}`,
        body: redactSensitiveContent(`Bug report "${creator.title}" is now ${event.status}.`).slice(
          0,
          240,
        ),
        resourceType: 'bug_report',
        resourceId: event.bugReportId,
        commentId: null,
      },
    ]);

    for (const notification of created) {
      this.realtimeEvents.emitNotificationCreated(notification);
    }
  }

  async notifyBugStatusChanged(
    event: RealtimeBugStatusEvent,
    actorUserId: string | null = null,
  ): Promise<void> {
    this.realtimeEvents.emitBugStatus(event);
    try {
      await this.persistBugTerminalNotification(event, actorUserId);
    } catch (error) {
      this.logger?.warn(
        {
          workspaceId: event.workspaceId,
          bugReportId: event.bugReportId,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'Failed to persist bug status notification',
      );
    }
  }

  async notifyPatchStatusChanged(
    event: {
      workspaceId: string;
      bugReportId: string;
      patchId: string;
      status: PatchProposalStatus;
      updatedAt: string;
    },
    actorUserId: string | null = null,
  ): Promise<void> {
    this.realtimeEvents.emitPatchStatus(event);

    if (event.status !== 'approved' && event.status !== 'rejected' && event.status !== 'stale') {
      return;
    }

    try {
      const creator = await this.repository.findBugReportCreator(
        event.workspaceId,
        event.bugReportId,
      );
      if (!creator || creator.createdByUserId === actorUserId) {
        return;
      }

      const membership = await this.workspacesRepository.findMembership(
        event.workspaceId,
        creator.createdByUserId,
      );
      if (!membership) {
        return;
      }

      const created = await this.repository.createNotifications([
        {
          workspaceId: event.workspaceId,
          recipientUserId: creator.createdByUserId,
          actorUserId,
          type: 'patch_status_changed',
          title: `Patch proposal ${event.status}`,
          body: redactSensitiveContent(
            `Patch proposal on "${creator.title}" transitioned to ${event.status}.`,
          ).slice(0, 240),
          resourceType: 'patch_proposal',
          resourceId: event.patchId,
          commentId: null,
        },
      ]);

      for (const notification of created) {
        this.realtimeEvents.emitNotificationCreated(notification);
      }
    } catch (error) {
      this.logger?.warn(
        {
          workspaceId: event.workspaceId,
          patchId: event.patchId,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'Failed to persist patch status notification',
      );
    }
  }
}
