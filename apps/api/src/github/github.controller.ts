import {
  Body,
  Controller,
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
import {
  completeGithubOAuthSchema,
  disconnectGithubSchema,
  linkGithubInstallationSchema,
  listGithubRepositoriesQuerySchema,
  startGithubOAuthSchema,
  updateRepositorySelectionSchema,
  updateRepositorySyncPolicySchema,
} from '@atlas/contracts';
import type {
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  GithubStatusResponse,
  PaginatedResponse,
  RepositorySyncPolicySummary,
  WorkspaceRole,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import type { WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { RbacGuard } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { GithubService } from './github.service';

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

@Controller('workspaces/:workspaceId/github')
@UseGuards(SessionGuard, RbacGuard)
export class GithubController {
  constructor(@Inject(GithubService) private readonly githubService: GithubService) {}

  @Get('status')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getStatus(@Param('workspaceId') workspaceId: string): Promise<GithubStatusResponse> {
    return this.githubService.getStatus(workspaceId);
  }

  @Post('oauth/start')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  startOAuth(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<GithubOAuthStartResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(startGithubOAuthSchema, body ?? {});
    return this.githubService.startOAuth(workspaceId, actorUserId, input);
  }

  @Post('oauth/callback')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  completeOAuthCallback(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<GithubIntegrationSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(completeGithubOAuthSchema, body);
    return this.githubService.completeOAuthCallback(workspaceId, actorUserId, input);
  }

  @Post('installations')
  @Roles('OWNER', 'ADMIN')
  linkInstallation(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<GithubInstallationSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(linkGithubInstallationSchema, body);
    return this.githubService.linkInstallation(workspaceId, actorUserId, input);
  }

  @Get('repositories')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listRepositories(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<PaginatedResponse<GithubRepositorySummary>> {
    const callerRole = requireMembershipRole(req);
    const query = parseWithZod(listGithubRepositoriesQuerySchema, rawQuery);
    return this.githubService.listRepositories(workspaceId, callerRole, query);
  }

  @Patch('repositories/:repositoryId/selection')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  updateRepositorySelection(
    @Param('workspaceId') workspaceId: string,
    @Param('repositoryId') repositoryId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<GithubRepositorySummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(updateRepositorySelectionSchema, body);
    return this.githubService.updateRepositorySelection(
      workspaceId,
      repositoryId,
      actorUserId,
      input,
    );
  }

  @Patch('repositories/:repositoryId/sync-policy')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  updateRepositorySyncPolicy(
    @Param('workspaceId') workspaceId: string,
    @Param('repositoryId') repositoryId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<RepositorySyncPolicySummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(updateRepositorySyncPolicySchema, body);
    return this.githubService.updateRepositorySyncPolicy(
      workspaceId,
      repositoryId,
      actorUserId,
      input,
    );
  }

  @Post('disconnect')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<GithubStatusResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(disconnectGithubSchema, body ?? {});
    return this.githubService.disconnect(workspaceId, actorUserId, input);
  }
}
