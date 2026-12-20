import { randomBytes } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type {
  AddWorkspaceMemberInput,
  CreateProjectInput,
  CreateWorkspaceInput,
  UpdateWorkspaceInput,
  UpdateWorkspaceMemberRoleInput,
} from '@atlas/contracts';
import type {
  AuditLogEntry,
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { RealtimeEventsService } from '../collaboration/realtime-events.service';
import { WORKSPACES_REPOSITORY, type WorkspacesRepository } from './workspaces.repository';

function deriveSlug(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52);
  return base.length > 0 ? base : 'workspace';
}

function appendRandomSuffix(baseSlug: string): string {
  const suffix = randomBytes(3).toString('hex');
  return `${baseSlug.slice(0, 57)}-${suffix}`;
}

/**
 * Workspace, membership, RBAC, project, and workspace audit-log application service.
 * All workspace-scoped queries pass explicit `workspaceId` for tenant isolation.
 */
@Injectable()
export class WorkspacesService {
  constructor(
    @Inject(WORKSPACES_REPOSITORY) private readonly repository: WorkspacesRepository,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Optional()
    @Inject(RealtimeEventsService)
    private readonly realtimeEvents?: RealtimeEventsService,
  ) {}

  async createWorkspace(
    actorUserId: string,
    input: CreateWorkspaceInput,
  ): Promise<WorkspaceSummary> {
    const name = input.name.trim();
    const explicitSlug = input.slug?.trim();
    const initialSlug = explicitSlug ?? deriveSlug(name);

    let workspace: WorkspaceSummary;
    try {
      workspace = await this.repository.createWorkspace({
        name,
        slug: initialSlug,
        ownerUserId: actorUserId,
      });
    } catch (error) {
      if (!explicitSlug && error instanceof ConflictException) {
        workspace = await this.repository.createWorkspace({
          name,
          slug: appendRandomSuffix(initialSlug),
          ownerUserId: actorUserId,
        });
      } else {
        throw error;
      }
    }

    await this.auditService.record({
      workspaceId: workspace.id,
      actorUserId,
      action: 'workspace.created',
      resourceType: 'workspace',
      resourceId: workspace.id,
      metadata: { slug: workspace.slug },
    });

    return workspace;
  }

  listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    return this.repository.listWorkspacesForUser(userId);
  }

  async getWorkspace(workspaceId: string, userId: string): Promise<WorkspaceSummary> {
    const workspace = await this.repository.getWorkspaceForMember(workspaceId, userId);
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }
    return workspace;
  }

  async updateWorkspace(
    workspaceId: string,
    actorUserId: string,
    callerRole: WorkspaceRole,
    input: UpdateWorkspaceInput,
  ): Promise<WorkspaceSummary> {
    const updated = await this.repository.updateWorkspace(workspaceId, callerRole, {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.slug !== undefined ? { slug: input.slug.trim() } : {}),
    });
    if (!updated) {
      throw new NotFoundException('Workspace not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'workspace.updated',
      resourceType: 'workspace',
      resourceId: workspaceId,
      metadata: {
        updatedFields: Object.keys(input),
      },
    });

    return updated;
  }

  listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    return this.repository.listMembers(workspaceId);
  }

  async addMember(
    workspaceId: string,
    actorUserId: string,
    callerRole: WorkspaceRole,
    input: AddWorkspaceMemberInput,
  ): Promise<WorkspaceMemberSummary> {
    const targetRole: WorkspaceRole = input.role ?? 'DEVELOPER';
    if (targetRole === 'OWNER' && callerRole !== 'OWNER') {
      throw new ForbiddenException('Only workspace owners can grant the OWNER role');
    }

    const email = input.email.trim().toLowerCase();
    const user = await this.repository.findUserByEmail(email);
    if (!user) {
      throw new NotFoundException('User with the specified email was not found');
    }

    const existingMember = await this.repository.findMemberByUserId(workspaceId, user.id);
    if (existingMember) {
      throw new ConflictException('User is already a member of this workspace');
    }

    const member = await this.repository.addMember({
      workspaceId,
      userId: user.id,
      role: targetRole,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'workspace.member.added',
      resourceType: 'workspace_member',
      resourceId: member.id,
      metadata: { targetUserId: member.userId, role: member.role },
    });

    return member;
  }

  async updateMemberRole(
    workspaceId: string,
    memberId: string,
    actorUserId: string,
    callerRole: WorkspaceRole,
    input: UpdateWorkspaceMemberRoleInput,
  ): Promise<WorkspaceMemberSummary> {
    const targetMember = await this.repository.findMemberById(workspaceId, memberId);
    if (!targetMember) {
      throw new NotFoundException('Workspace member not found');
    }

    if ((targetMember.role === 'OWNER' || input.role === 'OWNER') && callerRole !== 'OWNER') {
      throw new ForbiddenException('Only workspace owners can modify or assign the OWNER role');
    }

    if (targetMember.role === 'OWNER' && input.role !== 'OWNER') {
      const ownerCount = await this.repository.countOwners(workspaceId);
      if (ownerCount <= 1) {
        throw new ConflictException('Cannot demote the last workspace owner');
      }
    }

    const updated = await this.repository.updateMemberRole(workspaceId, memberId, input.role);
    if (!updated) {
      throw new NotFoundException('Workspace member not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'workspace.member.role_updated',
      resourceType: 'workspace_member',
      resourceId: memberId,
      metadata: {
        targetUserId: updated.userId,
        previousRole: targetMember.role,
        nextRole: updated.role,
      },
    });

    if (this.realtimeEvents && updated.role !== targetMember.role) {
      try {
        await this.realtimeEvents.evictWorkspaceUser(
          workspaceId,
          updated.userId,
          'Workspace role was updated; rejoin to refresh permissions',
        );
      } catch {
      }
    }

    return updated;
  }

  async removeMember(
    workspaceId: string,
    memberId: string,
    actorUserId: string,
    callerRole: WorkspaceRole,
  ): Promise<void> {
    const targetMember = await this.repository.findMemberById(workspaceId, memberId);
    if (!targetMember) {
      throw new NotFoundException('Workspace member not found');
    }

    if (targetMember.role === 'OWNER') {
      if (callerRole !== 'OWNER') {
        throw new ForbiddenException('Only workspace owners can remove an OWNER');
      }
      const ownerCount = await this.repository.countOwners(workspaceId);
      if (ownerCount <= 1) {
        throw new ConflictException('Cannot remove the last workspace owner');
      }
    }

    const removed = await this.repository.removeMember(workspaceId, memberId);
    if (!removed) {
      throw new NotFoundException('Workspace member not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'workspace.member.removed',
      resourceType: 'workspace_member',
      resourceId: memberId,
      metadata: {
        targetUserId: targetMember.userId,
        role: targetMember.role,
      },
    });

    if (this.realtimeEvents) {
      try {
        await this.realtimeEvents.evictWorkspaceUser(
          workspaceId,
          targetMember.userId,
          'Workspace membership was removed',
        );
      } catch {
      }
    }
  }

  listProjects(workspaceId: string): Promise<ProjectSummary[]> {
    return this.repository.listProjects(workspaceId);
  }

  async createProject(
    workspaceId: string,
    actorUserId: string,
    input: CreateProjectInput,
  ): Promise<ProjectSummary> {
    const name = input.name.trim();
    const explicitSlug = input.slug?.trim();
    const initialSlug = explicitSlug ?? deriveSlug(name);
    const description =
      input.description === undefined || input.description === null
        ? null
        : input.description.trim() || null;

    let project: ProjectSummary;
    try {
      project = await this.repository.createProject({
        workspaceId,
        name,
        slug: initialSlug,
        description,
      });
    } catch (error) {
      if (!explicitSlug && error instanceof ConflictException) {
        project = await this.repository.createProject({
          workspaceId,
          name,
          slug: appendRandomSuffix(initialSlug),
          description,
        });
      } else {
        throw error;
      }
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'project.created',
      resourceType: 'project',
      resourceId: project.id,
      metadata: { slug: project.slug },
    });

    return project;
  }

  async getProject(workspaceId: string, projectId: string): Promise<ProjectSummary> {
    const project = await this.repository.findProjectById(workspaceId, projectId);
    if (!project) {
      throw new NotFoundException('Project not found');
    }
    return project;
  }

  async deleteProject(workspaceId: string, projectId: string, actorUserId: string): Promise<void> {
    const existing = await this.repository.findProjectById(workspaceId, projectId);
    if (!existing) {
      throw new NotFoundException('Project not found');
    }

    const deleted = await this.repository.deleteProject(workspaceId, projectId);
    if (!deleted) {
      throw new NotFoundException('Project not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'project.deleted',
      resourceType: 'project',
      resourceId: projectId,
      metadata: { slug: existing.slug },
    });
  }

  listAuditLogs(workspaceId: string, limit = 50): Promise<AuditLogEntry[]> {
    return this.auditService.listWorkspaceLogs(workspaceId, limit);
  }
}
