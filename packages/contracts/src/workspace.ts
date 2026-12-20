import { z } from 'zod';
import type {
  AuditLogEntry,
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'Slug must contain lowercase alphanumeric segments separated by hyphens',
  });

/**
 * Workspace RBAC roles aligned with PROCESS.md.
 */
export const workspaceRoleSchema: z.ZodType<WorkspaceRole> = z.enum([
  'OWNER',
  'ADMIN',
  'DEVELOPER',
  'VIEWER',
]);

/**
 * Request schema for creating a workspace. If slug is omitted, the API derives one from name.
 */
export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: slugSchema.optional(),
});

/**
 * Request schema for updating a workspace's mutable metadata.
 */
export const updateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    slug: slugSchema.optional(),
  })
  .refine((data) => data.name !== undefined || data.slug !== undefined, {
    message: 'At least one field (name or slug) must be provided',
  });

/**
 * Request schema for inviting or adding an existing user to a workspace by email.
 */
export const addWorkspaceMemberSchema = z.object({
  email: z.string().trim().email().max(254),
  role: workspaceRoleSchema.default('DEVELOPER'),
});

/**
 * Request schema for updating an existing workspace member's RBAC role.
 */
export const updateWorkspaceMemberRoleSchema = z.object({
  role: workspaceRoleSchema,
});

/**
 * Request schema for creating a project inside a workspace.
 */
export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: slugSchema.optional(),
  description: z.string().trim().max(500).nullable().optional(),
});

export const workspaceSummarySchema: z.ZodType<WorkspaceSummary> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  role: workspaceRoleSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const workspaceMemberSummarySchema: z.ZodType<WorkspaceMemberSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  userId: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1),
  role: workspaceRoleSchema,
  createdAt: z.string().min(1),
});

export const projectSummarySchema: z.ZodType<ProjectSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const auditLogEntrySchema: z.ZodType<AuditLogEntry> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().nullable(),
  actorUserId: z.string().nullable(),
  action: z.string().min(1),
  resourceType: z.string().min(1),
  resourceId: z.string().nullable(),
  metadata: z.record(z.unknown()).nullable(),
  createdAt: z.string().min(1),
});

export type CreateWorkspaceInput = z.input<typeof createWorkspaceSchema>;
export type UpdateWorkspaceInput = z.input<typeof updateWorkspaceSchema>;
export type AddWorkspaceMemberInput = z.input<typeof addWorkspaceMemberSchema>;
export type UpdateWorkspaceMemberRoleInput = z.input<typeof updateWorkspaceMemberRoleSchema>;
export type CreateProjectInput = z.input<typeof createProjectSchema>;
