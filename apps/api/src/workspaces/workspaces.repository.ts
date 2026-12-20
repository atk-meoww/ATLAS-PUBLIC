import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { withSqliteBusyRetry, type PrismaClient } from '@atlas/database';
import type {
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';

export const WORKSPACES_REPOSITORY = Symbol('WORKSPACES_REPOSITORY');

export interface WorkspaceMembershipRecord {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: Date;
}

export interface CreateWorkspaceRecordInput {
  name: string;
  slug: string;
  ownerUserId: string;
}

export interface UpdateWorkspaceRecordInput {
  name?: string;
  slug?: string;
}

export interface AddWorkspaceMemberRecordInput {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface CreateProjectRecordInput {
  workspaceId: string;
  name: string;
  slug: string;
  description: string | null;
}

export interface UserLookupRecord {
  id: string;
  email: string;
  displayName: string;
}

export interface WorkspacesRepository {
  createWorkspace(input: CreateWorkspaceRecordInput): Promise<WorkspaceSummary>;
  listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]>;
  findMembership(workspaceId: string, userId: string): Promise<WorkspaceMembershipRecord | null>;
  getWorkspaceForMember(workspaceId: string, userId: string): Promise<WorkspaceSummary | null>;
  updateWorkspace(
    workspaceId: string,
    callerRole: WorkspaceRole,
    input: UpdateWorkspaceRecordInput,
  ): Promise<WorkspaceSummary | null>;
  listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]>;
  findMemberById(workspaceId: string, memberId: string): Promise<WorkspaceMemberSummary | null>;
  findMemberByUserId(workspaceId: string, userId: string): Promise<WorkspaceMemberSummary | null>;
  findUserByEmail(email: string): Promise<UserLookupRecord | null>;
  addMember(input: AddWorkspaceMemberRecordInput): Promise<WorkspaceMemberSummary>;
  countOwners(workspaceId: string): Promise<number>;
  updateMemberRole(
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberSummary | null>;
  removeMember(workspaceId: string, memberId: string): Promise<boolean>;
  listProjects(workspaceId: string): Promise<ProjectSummary[]>;
  createProject(input: CreateProjectRecordInput): Promise<ProjectSummary>;
  findProjectById(workspaceId: string, projectId: string): Promise<ProjectSummary | null>;
  deleteProject(workspaceId: string, projectId: string): Promise<boolean>;
}

function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function toWorkspaceSummary(
  workspace: { id: string; name: string; slug: string; createdAt: Date; updatedAt: Date },
  role: WorkspaceRole,
): WorkspaceSummary {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    role,
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: workspace.updatedAt.toISOString(),
  };
}

function toWorkspaceMemberSummary(member: {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: Date;
  user: { email: string; displayName: string };
}): WorkspaceMemberSummary {
  return {
    id: member.id,
    workspaceId: member.workspaceId,
    userId: member.userId,
    email: member.user.email,
    displayName: member.user.displayName,
    role: member.role,
    createdAt: member.createdAt.toISOString(),
  };
}

function toProjectSummary(project: {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ProjectSummary {
  return {
    id: project.id,
    workspaceId: project.workspaceId,
    name: project.name,
    slug: project.slug,
    description: project.description,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

/**
 * Prisma-backed workspace, membership, and project repository enforcing workspaceId scoping
 * on every tenant-owned query.
 */
export class PrismaWorkspacesRepository implements WorkspacesRepository {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async createWorkspace(input: CreateWorkspaceRecordInput): Promise<WorkspaceSummary> {
    const prisma = this.getClient();
    try {
      const workspace = await prisma.$transaction(async (tx) => {
        const created = await tx.workspace.create({
          data: {
            name: input.name,
            slug: input.slug,
          },
        });
        await tx.workspaceMember.create({
          data: {
            workspaceId: created.id,
            userId: input.ownerUserId,
            role: 'OWNER',
          },
        });
        return created;
      });
      return toWorkspaceSummary(workspace, 'OWNER');
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('Workspace slug already exists');
      }
      throw error;
    }
  }

  async listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
    const memberships = await this.getClient().workspaceMember.findMany({
      where: { userId },
      include: { workspace: true },
      orderBy: { createdAt: 'desc' },
    });

    return memberships.map((membership) =>
      toWorkspaceSummary(membership.workspace, membership.role),
    );
  }

  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMembershipRecord | null> {
    const membership = await this.getClient().workspaceMember.findUnique({
      where: {
        workspaceId_userId: { workspaceId, userId },
      },
    });
    if (!membership) {
      return null;
    }
    return {
      id: membership.id,
      workspaceId: membership.workspaceId,
      userId: membership.userId,
      role: membership.role,
      createdAt: membership.createdAt,
    };
  }

  async getWorkspaceForMember(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceSummary | null> {
    const membership = await this.getClient().workspaceMember.findUnique({
      where: {
        workspaceId_userId: { workspaceId, userId },
      },
      include: { workspace: true },
    });
    if (!membership) {
      return null;
    }
    return toWorkspaceSummary(membership.workspace, membership.role);
  }

  async updateWorkspace(
    workspaceId: string,
    callerRole: WorkspaceRole,
    input: UpdateWorkspaceRecordInput,
  ): Promise<WorkspaceSummary | null> {
    const prisma = this.getClient();
    try {
      const existing = await prisma.workspace.findUnique({ where: { id: workspaceId } });
      if (!existing) {
        return null;
      }
      const updated = await prisma.workspace.update({
        where: { id: workspaceId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
        },
      });
      return toWorkspaceSummary(updated, callerRole);
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('Workspace slug already exists');
      }
      throw error;
    }
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    const rows = await this.getClient().workspaceMember.findMany({
      where: { workspaceId },
      include: { user: { select: { email: true, displayName: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toWorkspaceMemberSummary);
  }

  async findMemberById(
    workspaceId: string,
    memberId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    const row = await this.getClient().workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: { select: { email: true, displayName: true } } },
    });
    return row ? toWorkspaceMemberSummary(row) : null;
  }

  async findMemberByUserId(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceMemberSummary | null> {
    const row = await this.getClient().workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      include: { user: { select: { email: true, displayName: true } } },
    });
    return row ? toWorkspaceMemberSummary(row) : null;
  }

  async findUserByEmail(email: string): Promise<UserLookupRecord | null> {
    return this.getClient().user.findUnique({
      where: { email },
      select: { id: true, email: true, displayName: true },
    });
  }

  async addMember(input: AddWorkspaceMemberRecordInput): Promise<WorkspaceMemberSummary> {
    try {
      const row = await this.getClient().workspaceMember.create({
        data: {
          workspaceId: input.workspaceId,
          userId: input.userId,
          role: input.role,
        },
        include: { user: { select: { email: true, displayName: true } } },
      });
      return toWorkspaceMemberSummary(row);
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('User is already a member of this workspace');
      }
      throw error;
    }
  }

  countOwners(workspaceId: string): Promise<number> {
    return this.getClient().workspaceMember.count({
      where: { workspaceId, role: 'OWNER' },
    });
  }

  async updateMemberRole(
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberSummary | null> {
    const prisma = this.getClient();
    return withSqliteBusyRetry(() =>
      prisma.$transaction(async (tx) => {
        const lockResult = await tx.workspace.updateMany({
          where: { id: workspaceId },
          data: { updatedAt: new Date() },
        });
        if (lockResult.count === 0) {
          return null;
        }

        const existing = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId },
          include: { user: { select: { email: true, displayName: true } } },
        });
        if (!existing) {
          return null;
        }

        if (existing.role === 'OWNER' && role !== 'OWNER') {
          const ownerCount = await tx.workspaceMember.count({
            where: { workspaceId, role: 'OWNER' },
          });
          if (ownerCount <= 1) {
            throw new ConflictException('Cannot demote the last workspace owner');
          }
        }

        const result = await tx.workspaceMember.updateMany({
          where: { id: memberId, workspaceId },
          data: { role },
        });
        if (result.count === 0) {
          throw new NotFoundException('Workspace member not found');
        }

        const updated = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId },
          include: { user: { select: { email: true, displayName: true } } },
        });
        return updated ? toWorkspaceMemberSummary(updated) : null;
      }),
    );
  }

  async removeMember(workspaceId: string, memberId: string): Promise<boolean> {
    const prisma = this.getClient();
    return withSqliteBusyRetry(() =>
      prisma.$transaction(async (tx) => {
        const lockResult = await tx.workspace.updateMany({
          where: { id: workspaceId },
          data: { updatedAt: new Date() },
        });
        if (lockResult.count === 0) {
          return false;
        }

        const existing = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId },
        });
        if (!existing) {
          return false;
        }

        if (existing.role === 'OWNER') {
          const ownerCount = await tx.workspaceMember.count({
            where: { workspaceId, role: 'OWNER' },
          });
          if (ownerCount <= 1) {
            throw new ConflictException('Cannot remove the last workspace owner');
          }
        }

        const deleted = await tx.workspaceMember.deleteMany({
          where: { id: memberId, workspaceId },
        });
        return deleted.count > 0;
      }),
    );
  }

  async listProjects(workspaceId: string): Promise<ProjectSummary[]> {
    const rows = await this.getClient().project.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toProjectSummary);
  }

  async createProject(input: CreateProjectRecordInput): Promise<ProjectSummary> {
    try {
      const row = await this.getClient().project.create({
        data: {
          workspaceId: input.workspaceId,
          name: input.name,
          slug: input.slug,
          description: input.description,
        },
      });
      return toProjectSummary(row);
    } catch (error) {
      if (isPrismaUniqueError(error)) {
        throw new ConflictException('Project slug already exists in this workspace');
      }
      throw error;
    }
  }

  async findProjectById(workspaceId: string, projectId: string): Promise<ProjectSummary | null> {
    const row = await this.getClient().project.findFirst({
      where: { id: projectId, workspaceId },
    });
    return row ? toProjectSummary(row) : null;
  }

  async deleteProject(workspaceId: string, projectId: string): Promise<boolean> {
    const deleted = await this.getClient().project.deleteMany({
      where: { id: projectId, workspaceId },
    });
    return deleted.count > 0;
  }
}
