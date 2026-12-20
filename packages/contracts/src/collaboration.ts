import { z } from 'zod';
import type {
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  ListCommentsResponse,
  ListNotificationsResponse,
  ListPresenceResponse,
  MarkNotificationsReadResponse,
  PresenceEntry,
  RealtimeBugStatusEvent,
  RealtimeJobStatusEvent,
  RealtimePatchStatusEvent,
  WorkspaceNotificationSummary,
  WorkspaceNotificationType,
} from '@atlas/shared-types';
import {
  bugReportStatusSchema,
  bugSeveritySchema,
  patchProposalStatusSchema,
} from './bug-intelligence';
import { jobStatusSchema, jobTypeSchema } from './jobs';
import { hasDisallowedControlChar } from './path-safety';
import { workspaceRoleSchema } from './workspace';

/**
 * Canonical Socket.IO event names for ATLAS P2-M11 workspace collaboration (/collaboration namespace).
 */
export const ATLAS_SOCKET_EVENTS = {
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
} as const;

export type AtlasSocketEventName = (typeof ATLAS_SOCKET_EVENTS)[keyof typeof ATLAS_SOCKET_EVENTS];

const nonEmptyIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes('\0') && !hasDisallowedControlChar(value, false), {
    message: 'Identifier must not contain null bytes or control characters',
  });

const optionalIdSchema = z.preprocess(
  (value) =>
    value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
  nonEmptyIdSchema.optional(),
);

const commentBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .refine((value) => !value.includes('\0') && !hasDisallowedControlChar(value, true), {
    message: 'Comment body must not contain null bytes or disallowed control characters',
  });

const queryIntWithDefault = (min: number, max: number | undefined, defaultValue: number) => {
  const base =
    max !== undefined
      ? z.coerce.number().int().min(min).max(max)
      : z.coerce.number().int().min(min);
  return z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    base.default(defaultValue),
  );
};

export const collaborationCommentTargetTypeSchema: z.ZodType<CollaborationCommentTargetType> =
  z.enum(['bug_report', 'patch_proposal']);

export const workspaceNotificationTypeSchema: z.ZodType<WorkspaceNotificationType> = z.enum([
  'comment_mention',
  'comment_reply',
  'bug_status_changed',
  'patch_status_changed',
]);

/**
 * REST query schema for listing threaded collaboration comments on a bug report or patch proposal.
 */
export const listCommentsQuerySchema = z.object({
  targetType: collaborationCommentTargetTypeSchema,
  targetId: nonEmptyIdSchema,
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * REST request body schema for creating a threaded collaboration comment.
 */
export const createCommentSchema = z
  .object({
    targetType: collaborationCommentTargetTypeSchema,
    targetId: nonEmptyIdSchema,
    parentCommentId: optionalIdSchema,
    body: commentBodySchema,
    mentionedUserIds: z.array(nonEmptyIdSchema).max(20).optional(),
  })
  .strict();

/**
 * REST query schema for listing workspace notifications for the authenticated user.
 */
export const listNotificationsQuerySchema = z.object({
  unreadOnly: z.preprocess((value) => {
    if (value === '' || value === null || value === undefined) {
      return undefined;
    }
    if (value === true || value === 'true') {
      return true;
    }
    if (value === false || value === 'false') {
      return false;
    }
    return value;
  }, z.boolean().optional()),
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * REST request body schema for marking one or more (or all) workspace notifications as read.
 */
export const markNotificationsReadSchema = z
  .object({
    notificationIds: z.array(nonEmptyIdSchema).min(1).max(100).optional(),
    markAll: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      (data.notificationIds !== undefined && data.notificationIds.length > 0) ||
      data.markAll === true,
    {
      message: 'At least one of notificationIds or markAll: true is required',
    },
  );

/**
 * Socket.IO inbound payload schema for joining a workspace room.
 */
export const socketJoinWorkspaceSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
  })
  .strict();

/**
 * Socket.IO inbound payload schema for leaving a workspace room.
 */
export const socketLeaveWorkspaceSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
  })
  .strict();

/**
 * Socket.IO inbound payload schema for joining a bug report or patch proposal room.
 */
export const socketJoinTargetSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
    targetType: collaborationCommentTargetTypeSchema,
    targetId: nonEmptyIdSchema,
  })
  .strict();

/**
 * Socket.IO inbound payload schema for leaving a bug report or patch proposal room.
 */
export const socketLeaveTargetSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
    targetType: collaborationCommentTargetTypeSchema,
    targetId: nonEmptyIdSchema,
  })
  .strict();

/**
 * Socket.IO inbound payload schema for refreshing presence TTL and active target context.
 */
export const socketPresenceHeartbeatSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
    activeTargetType: collaborationCommentTargetTypeSchema.nullable().optional(),
    activeTargetId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict()
  .refine((data) => (data.activeTargetType == null) === (data.activeTargetId == null), {
    message: 'activeTargetType and activeTargetId must both be null/omitted or both be non-empty',
  });

/**
 * Socket.IO inbound payload schema for creating a threaded comment via realtime socket emit.
 */
export const socketCreateCommentSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
    targetType: collaborationCommentTargetTypeSchema,
    targetId: nonEmptyIdSchema,
    parentCommentId: optionalIdSchema,
    body: commentBodySchema,
    mentionedUserIds: z.array(nonEmptyIdSchema).max(20).optional(),
  })
  .strict();

/**
 * Socket.IO inbound payload schema for marking a single notification as read.
 */
export const socketMarkNotificationReadSchema = z
  .object({
    workspaceId: nonEmptyIdSchema,
    notificationId: nonEmptyIdSchema,
  })
  .strict();

export const presenceEntrySchema: z.ZodType<PresenceEntry> = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  email: z.string().email(),
  role: workspaceRoleSchema,
  status: z.literal('online'),
  activeTargetType: collaborationCommentTargetTypeSchema.nullable().optional(),
  activeTargetId: z.string().min(1).nullable().optional(),
  lastSeenAt: z.string().min(1),
});

export const collaborationCommentAuthorSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  email: z.string().email(),
});

export const collaborationCommentSummarySchema: z.ZodType<CollaborationCommentSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  targetType: collaborationCommentTargetTypeSchema,
  bugReportId: z.string().min(1).nullable(),
  patchProposalId: z.string().min(1).nullable(),
  parentCommentId: z.string().min(1).nullable(),
  author: collaborationCommentAuthorSchema,
  body: z.string().min(1),
  mentionedUserIds: z.array(z.string().min(1)),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const workspaceNotificationSummarySchema: z.ZodType<WorkspaceNotificationSummary> = z.object(
  {
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    recipientUserId: z.string().min(1),
    actorUserId: z.string().min(1).nullable(),
    type: workspaceNotificationTypeSchema,
    title: z.string().min(1),
    body: z.string().min(1),
    resourceType: collaborationCommentTargetTypeSchema,
    resourceId: z.string().min(1),
    commentId: z.string().min(1).nullable(),
    readAt: z.string().min(1).nullable(),
    createdAt: z.string().min(1),
  },
);

export const listPresenceResponseSchema: z.ZodType<ListPresenceResponse> = z.object({
  items: z.array(presenceEntrySchema),
  total: z.number().int().min(0),
});

export const listCommentsResponseSchema: z.ZodType<ListCommentsResponse> = z.object({
  items: z.array(collaborationCommentSummarySchema),
  total: z.number().int().min(0),
});

export const listNotificationsResponseSchema: z.ZodType<ListNotificationsResponse> = z.object({
  items: z.array(workspaceNotificationSummarySchema),
  total: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
});

export const markNotificationsReadResponseSchema: z.ZodType<MarkNotificationsReadResponse> =
  z.object({
    updatedCount: z.number().int().min(0),
    unreadCount: z.number().int().min(0),
  });

export const realtimeJobStatusEventSchema: z.ZodType<RealtimeJobStatusEvent> = z.object({
  workspaceId: z.string().min(1),
  jobId: z.string().min(1),
  jobType: jobTypeSchema,
  status: jobStatusSchema,
  repositoryId: z.string().min(1).nullable(),
  bugReportId: z.string().min(1).nullable(),
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  updatedAt: z.string().min(1),
});

export const realtimeBugStatusEventSchema: z.ZodType<RealtimeBugStatusEvent> = z.object({
  workspaceId: z.string().min(1),
  bugReportId: z.string().min(1),
  status: bugReportStatusSchema,
  severity: bugSeveritySchema,
  insufficientContext: z.boolean(),
  updatedAt: z.string().min(1),
});

export const realtimePatchStatusEventSchema: z.ZodType<RealtimePatchStatusEvent> = z.object({
  workspaceId: z.string().min(1),
  bugReportId: z.string().min(1),
  patchId: z.string().min(1),
  status: patchProposalStatusSchema,
  updatedAt: z.string().min(1),
});

export const collaborationErrorEventSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  event: z.string().min(1).optional(),
});

export type ListCommentsQuery = z.infer<typeof listCommentsQuerySchema>;
export type CreateCommentInput = z.input<typeof createCommentSchema>;
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
export type MarkNotificationsReadInput = z.input<typeof markNotificationsReadSchema>;
export type SocketJoinWorkspaceInput = z.input<typeof socketJoinWorkspaceSchema>;
export type SocketLeaveWorkspaceInput = z.input<typeof socketLeaveWorkspaceSchema>;
export type SocketJoinTargetInput = z.input<typeof socketJoinTargetSchema>;
export type SocketLeaveTargetInput = z.input<typeof socketLeaveTargetSchema>;
export type SocketPresenceHeartbeatInput = z.input<typeof socketPresenceHeartbeatSchema>;
export type SocketCreateCommentInput = z.input<typeof socketCreateCommentSchema>;
export type SocketMarkNotificationReadInput = z.input<typeof socketMarkNotificationReadSchema>;
export type CollaborationErrorEvent = z.infer<typeof collaborationErrorEventSchema>;
