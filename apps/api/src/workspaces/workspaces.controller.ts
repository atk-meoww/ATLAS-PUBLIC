import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  addWorkspaceMemberSchema,
  createProjectSchema,
  createWorkspaceSchema,
  updateWorkspaceMemberRoleSchema,
  updateWorkspaceSchema,
} from '@atlas/contracts';
import type {
  AuditLogEntry,
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from './rbac.guard';
import { Roles } from './roles.decorator';
import { WorkspacesService } from './workspaces.service';

const listAuditLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

function requireMembershipRole(req: WorkspaceAuthorizedRequest): WorkspaceRole {
  if (!req.workspaceMembership?.role) {
    throw new ForbiddenException('Workspace membership is required');
  }
  return req.workspaceMembership.role;
}

@Controller('workspaces')
@UseGuards(SessionGuard)
export class WorkspacesController {
  constructor(@Inject(WorkspacesService) private readonly workspacesService: WorkspacesService) {}

  @Post()
  createWorkspace(
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<WorkspaceSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createWorkspaceSchema, body);
    return this.workspacesService.createWorkspace(actorUserId, input);
  }

  @Get()
  listWorkspaces(@Req() req: WorkspaceAuthorizedRequest): Promise<WorkspaceSummary[]> {
    const actorUserId = requireActorUserId(req);
    return this.workspacesService.listWorkspacesForUser(actorUserId);
  }

  @Get(':workspaceId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<WorkspaceSummary> {
    const actorUserId = requireActorUserId(req);
    return this.workspacesService.getWorkspace(workspaceId, actorUserId);
  }

  @Patch(':workspaceId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  updateWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<WorkspaceSummary> {
    const actorUserId = requireActorUserId(req);
    const callerRole = requireMembershipRole(req);
    const input = parseWithZod(updateWorkspaceSchema, body);
    return this.workspacesService.updateWorkspace(workspaceId, actorUserId, callerRole, input);
  }

  @Get(':workspaceId/members')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listMembers(@Param('workspaceId') workspaceId: string): Promise<WorkspaceMemberSummary[]> {
    return this.workspacesService.listMembers(workspaceId);
  }

  @Post(':workspaceId/members')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  addMember(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<WorkspaceMemberSummary> {
    const actorUserId = requireActorUserId(req);
    const callerRole = requireMembershipRole(req);
    const input = parseWithZod(addWorkspaceMemberSchema, body);
    return this.workspacesService.addMember(workspaceId, actorUserId, callerRole, input);
  }

  @Patch(':workspaceId/members/:memberId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  updateMemberRole(
    @Param('workspaceId') workspaceId: string,
    @Param('memberId') memberId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<WorkspaceMemberSummary> {
    const actorUserId = requireActorUserId(req);
    const callerRole = requireMembershipRole(req);
    const input = parseWithZod(updateWorkspaceMemberRoleSchema, body);
    return this.workspacesService.updateMemberRole(
      workspaceId,
      memberId,
      actorUserId,
      callerRole,
      input,
    );
  }

  @Delete(':workspaceId/members/:memberId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMember(
    @Param('workspaceId') workspaceId: string,
    @Param('memberId') memberId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<void> {
    const actorUserId = requireActorUserId(req);
    const callerRole = requireMembershipRole(req);
    return this.workspacesService.removeMember(workspaceId, memberId, actorUserId, callerRole);
  }

  @Get(':workspaceId/projects')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listProjects(@Param('workspaceId') workspaceId: string): Promise<ProjectSummary[]> {
    return this.workspacesService.listProjects(workspaceId);
  }

  @Post(':workspaceId/projects')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  createProject(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<ProjectSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createProjectSchema, body);
    return this.workspacesService.createProject(workspaceId, actorUserId, input);
  }

  @Get(':workspaceId/projects/:projectId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
  ): Promise<ProjectSummary> {
    return this.workspacesService.getProject(workspaceId, projectId);
  }

  @Delete(':workspaceId/projects/:projectId')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<void> {
    const actorUserId = requireActorUserId(req);
    return this.workspacesService.deleteProject(workspaceId, projectId, actorUserId);
  }

  @Get(':workspaceId/audit-logs')
  @UseGuards(RbacGuard)
  @Roles('OWNER', 'ADMIN')
  listAuditLogs(
    @Param('workspaceId') workspaceId: string,
    @Query('limit') limit?: string,
  ): Promise<AuditLogEntry[]> {
    const parsedQuery = parseWithZod(listAuditLogsQuerySchema, { limit });
    return this.workspacesService.listAuditLogs(workspaceId, parsedQuery.limit);
  }
}
