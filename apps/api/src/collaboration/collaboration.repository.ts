import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  type CollaborationCommentTargetType as PrismaCollaborationCommentTargetType,
  normalizeStringArray,
  type Prisma,
  PrismaClient,
  type WorkspaceNotificationType as PrismaWorkspaceNotificationType,
} from '@atlas/database';
import type {
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  WorkspaceMemberSummary,
  WorkspaceNotificationSummary,
  WorkspaceNotificationType,
} from '@atlas/shared-types';

export const COLLABORATION_REPOSITORY_PORT = Symbol('COLLABORATION_REPOSITORY_PORT');

export interface CreateCollaborationCommentRecordInput {
  workspaceId: string;
  targetType: CollaborationCommentTargetType;
  bugReportId: string | null;
  patchProposalId: string | null;
  parentCommentId: string | null;
  authorUserId: string;
  body: string;
  mentionedUserIds: string[];
}

export interface CreateWorkspaceNotificationRecordInput {
  workspaceId: string;
  recipientUserId: string;
  actorUserId: string | null;
  type: WorkspaceNotificationType;
  title: string;
  body: string;
  resourceType: CollaborationCommentTargetType;
  resourceId: string;
  commentId: string | null;
}

export interface MarkNotificationsReadRecordInput {
  notificationIds?: string[];
  markAll?: boolean;
}

export interface MarkNotificationsReadRecordResult {
  updatedCount: number;
  unreadCount: number;
  updatedIds: string[];
}

export interface BugReportCreatorRecord {
  bugReportId: string;
  title: string;
  createdByUserId: string;
}

export interface CollaborationAuditRecordInput {
  workspaceId: string;
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface CollaborationRepositoryPort {
  targetExistsInWorkspace(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): Promise<boolean>;

  findCommentInTarget(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    commentId: string,
  ): Promise<CollaborationCommentSummary | null>;

  listComments(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    limit: number,
  ): Promise<{ items: CollaborationCommentSummary[]; total: number }>;

  createComment(input: CreateCollaborationCommentRecordInput): Promise<CollaborationCommentSummary>;

  listActiveMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]>;

  createNotifications(
    inputs: CreateWorkspaceNotificationRecordInput[],
  ): Promise<WorkspaceNotificationSummary[]>;

  listNotifications(
    workspaceId: string,
    userId: string,
    unreadOnly: boolean,
    limit: number,
  ): Promise<{ items: WorkspaceNotificationSummary[]; total: number; unreadCount: number }>;

  markNotificationsRead(
    workspaceId: string,
    userId: string,
    input: MarkNotificationsReadRecordInput,
  ): Promise<MarkNotificationsReadRecordResult>;

  findBugReportCreator(
    workspaceId: string,
    bugReportId: string,
  ): Promise<BugReportCreatorRecord | null>;

  recordAuditLog?(input: CollaborationAuditRecordInput): Promise<void>;
}

export function toPrismaCommentTargetType(
  targetType: CollaborationCommentTargetType,
): PrismaCollaborationCommentTargetType {
  return targetType === 'bug_report' ? 'BUG_REPORT' : 'PATCH_PROPOSAL';
}

export function mapPrismaCommentTargetType(
  targetType: PrismaCollaborationCommentTargetType,
): CollaborationCommentTargetType {
  return targetType === 'BUG_REPORT' ? 'bug_report' : 'patch_proposal';
}

export function toPrismaNotificationType(
  type: WorkspaceNotificationType,
): PrismaWorkspaceNotificationType {
  switch (type) {
    case 'comment_mention':
      return 'COMMENT_MENTION';
    case 'comment_reply':
      return 'COMMENT_REPLY';
    case 'bug_status_changed':
      return 'BUG_STATUS_CHANGED';
    case 'patch_status_changed':
      return 'PATCH_STATUS_CHANGED';
  }
}

export function mapPrismaNotificationType(
  type: PrismaWorkspaceNotificationType,
): WorkspaceNotificationType {
  switch (type) {
    case 'COMMENT_MENTION':
      return 'comment_mention';
    case 'COMMENT_REPLY':
      return 'comment_reply';
    case 'BUG_STATUS_CHANGED':
      return 'bug_status_changed';
    case 'PATCH_STATUS_CHANGED':
      return 'patch_status_changed';
  }
}

function toCollaborationCommentSummary(row: {
  id: string;
  workspaceId: string;
  targetType: PrismaCollaborationCommentTargetType;
  bugReportId: string | null;
  patchProposalId: string | null;
  parentCommentId: string | null;
  authorUserId: string;
  body: string;
  mentionedUserIds: unknown;
  createdAt: Date;
  updatedAt: Date;
  author: {
    id: string;
    displayName: string;
    email: string;
  };
}): CollaborationCommentSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    targetType: mapPrismaCommentTargetType(row.targetType),
    bugReportId: row.bugReportId,
    patchProposalId: row.patchProposalId,
    parentCommentId: row.parentCommentId,
    author: {
      userId: row.author.id,
      displayName: row.author.displayName,
      email: row.author.email,
    },
    body: row.body,
    mentionedUserIds: normalizeStringArray(row.mentionedUserIds),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toWorkspaceNotificationSummary(row: {
  id: string;
  workspaceId: string;
  recipientUserId: string;
  actorUserId: string | null;
  type: PrismaWorkspaceNotificationType;
  title: string;
  body: string;
  resourceType: string;
  resourceId: string;
  commentId: string | null;
  readAt: Date | null;
  createdAt: Date;
}): WorkspaceNotificationSummary {
  const resourceType: CollaborationCommentTargetType =
    row.resourceType === 'patch_proposal' ? 'patch_proposal' : 'bug_report';
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    recipientUserId: row.recipientUserId,
    actorUserId: row.actorUserId,
    type: mapPrismaNotificationType(row.type),
    title: row.title,
    body: row.body,
    resourceType,
    resourceId: row.resourceId,
    commentId: row.commentId,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Workspace-scoped Prisma repository for threaded collaboration comments,
 * member lookups for @mention resolution, and workspace notifications.
 */
export class PrismaCollaborationRepository implements CollaborationRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async targetExistsInWorkspace(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
  ): Promise<boolean> {
    const prisma = this.getClient();
    if (targetType === 'bug_report') {
      const row = await prisma.bugReport.findFirst({
        where: { id: targetId, workspaceId },
        select: { id: true },
      });
      return row !== null;
    }

    const row = await prisma.patchProposal.findFirst({
      where: { id: targetId, workspaceId },
      select: { id: true },
    });
    return row !== null;
  }

  async findCommentInTarget(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    commentId: string,
  ): Promise<CollaborationCommentSummary | null> {
    const row = await this.getClient().collaborationComment.findFirst({
      where: {
        id: commentId,
        workspaceId,
        targetType: toPrismaCommentTargetType(targetType),
        ...(targetType === 'bug_report'
          ? { bugReportId: targetId }
          : { patchProposalId: targetId }),
      },
      include: {
        author: {
          select: { id: true, displayName: true, email: true },
        },
      },
    });
    return row ? toCollaborationCommentSummary(row) : null;
  }

  async listComments(
    workspaceId: string,
    targetType: CollaborationCommentTargetType,
    targetId: string,
    limit: number,
  ): Promise<{ items: CollaborationCommentSummary[]; total: number }> {
    const prisma = this.getClient();
    const where: Prisma.CollaborationCommentWhereInput = {
      workspaceId,
      targetType: toPrismaCommentTargetType(targetType),
      ...(targetType === 'bug_report' ? { bugReportId: targetId } : { patchProposalId: targetId }),
    };

    const [total, rows] = await prisma.$transaction([
      prisma.collaborationComment.count({ where }),
      prisma.collaborationComment.findMany({
        where,
        include: {
          author: {
            select: { id: true, displayName: true, email: true },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      }),
    ]);

    return {
      items: rows.map(toCollaborationCommentSummary),
      total,
    };
  }

  async createComment(
    input: CreateCollaborationCommentRecordInput,
  ): Promise<CollaborationCommentSummary> {
    const row = await this.getClient().collaborationComment.create({
      data: {
        workspaceId: input.workspaceId,
        targetType: toPrismaCommentTargetType(input.targetType),
        bugReportId: input.bugReportId,
        patchProposalId: input.patchProposalId,
        parentCommentId: input.parentCommentId,
        authorUserId: input.authorUserId,
        body: input.body,
        mentionedUserIds: input.mentionedUserIds,
      },
      include: {
        author: {
          select: { id: true, displayName: true, email: true },
        },
      },
    });

    return toCollaborationCommentSummary(row);
  }

  async listActiveMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    const rows = await this.getClient().workspaceMember.findMany({
      where: { workspaceId },
      include: {
        user: {
          select: { email: true, displayName: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      userId: row.userId,
      email: row.user.email,
      displayName: row.user.displayName,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async createNotifications(
    inputs: CreateWorkspaceNotificationRecordInput[],
  ): Promise<WorkspaceNotificationSummary[]> {
    if (inputs.length === 0) {
      return [];
    }

    const prisma = this.getClient();
    const createdRows = await prisma.$transaction(
      inputs.map((item) =>
        prisma.workspaceNotification.create({
          data: {
            workspaceId: item.workspaceId,
            recipientUserId: item.recipientUserId,
            actorUserId: item.actorUserId,
            type: toPrismaNotificationType(item.type),
            title: item.title,
            body: item.body,
            resourceType: item.resourceType,
            resourceId: item.resourceId,
            commentId: item.commentId,
          },
        }),
      ),
    );

    return createdRows.map(toWorkspaceNotificationSummary);
  }

  async listNotifications(
    workspaceId: string,
    userId: string,
    unreadOnly: boolean,
    limit: number,
  ): Promise<{ items: WorkspaceNotificationSummary[]; total: number; unreadCount: number }> {
    const prisma = this.getClient();
    const where: Prisma.WorkspaceNotificationWhereInput = {
      workspaceId,
      recipientUserId: userId,
      ...(unreadOnly ? { readAt: null } : {}),
    };
    const unreadWhere: Prisma.WorkspaceNotificationWhereInput = {
      workspaceId,
      recipientUserId: userId,
      readAt: null,
    };

    const [total, unreadCount, rows] = await prisma.$transaction([
      prisma.workspaceNotification.count({ where }),
      prisma.workspaceNotification.count({ where: unreadWhere }),
      prisma.workspaceNotification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
      }),
    ]);

    return {
      items: rows.map(toWorkspaceNotificationSummary),
      total,
      unreadCount,
    };
  }

  async markNotificationsRead(
    workspaceId: string,
    userId: string,
    input: MarkNotificationsReadRecordInput,
  ): Promise<MarkNotificationsReadRecordResult> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      if (!input.markAll && input.notificationIds && input.notificationIds.length > 0) {
        const requestedIds = Array.from(new Set(input.notificationIds));
        const ownedCount = await tx.workspaceNotification.count({
          where: {
            workspaceId,
            recipientUserId: userId,
            id: { in: requestedIds },
          },
        });
        if (ownedCount !== requestedIds.length) {
          throw new NotFoundException('Notification not found');
        }
      }

      const targetRows = await tx.workspaceNotification.findMany({
        where: {
          workspaceId,
          recipientUserId: userId,
          readAt: null,
          ...(input.markAll ? {} : { id: { in: input.notificationIds ?? [] } }),
        },
        select: { id: true },
      });

      const updatedIds = targetRows.map((row) => row.id);
      if (updatedIds.length > 0) {
        await tx.workspaceNotification.updateMany({
          where: {
            id: { in: updatedIds },
            workspaceId,
            recipientUserId: userId,
            readAt: null,
          },
          data: { readAt: new Date() },
        });
      }

      const unreadCount = await tx.workspaceNotification.count({
        where: {
          workspaceId,
          recipientUserId: userId,
          readAt: null,
        },
      });

      return {
        updatedCount: updatedIds.length,
        unreadCount,
        updatedIds,
      };
    });
  }

  async findBugReportCreator(
    workspaceId: string,
    bugReportId: string,
  ): Promise<BugReportCreatorRecord | null> {
    const row = await this.getClient().bugReport.findFirst({
      where: { id: bugReportId, workspaceId },
      select: { id: true, title: true, createdByUserId: true },
    });
    if (!row) {
      return null;
    }
    return {
      bugReportId: row.id,
      title: row.title,
      createdByUserId: row.createdByUserId,
    };
  }

  async recordAuditLog(input: CollaborationAuditRecordInput): Promise<void> {
    await this.getClient().auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actorUserId: input.actorUserId,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  }
}
