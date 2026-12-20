import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  createCommentSchema,
  listCommentsQuerySchema,
  listNotificationsQuerySchema,
  markNotificationsReadSchema,
} from '@atlas/contracts';
import type {
  CollaborationCommentSummary,
  ListCommentsResponse,
  ListNotificationsResponse,
  ListPresenceResponse,
  MarkNotificationsReadResponse,
} from '@atlas/shared-types';
import type { AuthenticatedContext } from '../auth/auth.service';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { CollaborationService } from './collaboration.service';

function requireAuthContext(req: WorkspaceAuthorizedRequest): AuthenticatedContext {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth;
}

@Controller('workspaces/:workspaceId/collaboration')
@UseGuards(SessionGuard, RbacGuard)
export class CollaborationController {
  constructor(
    @Inject(CollaborationService)
    private readonly collaborationService: CollaborationService,
  ) {}

  @Get('presence')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getPresence(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<ListPresenceResponse> {
    const auth = requireAuthContext(req);
    return this.collaborationService.listPresence(workspaceId, auth.userId);
  }

  @Get('comments')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listComments(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListCommentsResponse> {
    const auth = requireAuthContext(req);
    const query = parseWithZod(listCommentsQuerySchema, rawQuery);
    return this.collaborationService.listComments(workspaceId, auth.userId, query);
  }

  @Post('comments')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createComment(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<CollaborationCommentSummary> {
    const auth = requireAuthContext(req);
    const input = parseWithZod(createCommentSchema, body ?? {});
    return this.collaborationService.createComment(workspaceId, auth, input);
  }

  @Get('notifications')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listNotifications(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListNotificationsResponse> {
    const auth = requireAuthContext(req);
    const query = parseWithZod(listNotificationsQuerySchema, rawQuery);
    return this.collaborationService.listNotifications(workspaceId, auth.userId, query);
  }

  @Post('notifications/read')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  @HttpCode(HttpStatus.OK)
  async markNotificationsRead(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<MarkNotificationsReadResponse> {
    const auth = requireAuthContext(req);
    const input = parseWithZod(markNotificationsReadSchema, body ?? {});
    const result = await this.collaborationService.markNotificationsRead(
      workspaceId,
      auth.userId,
      input,
    );
    return {
      updatedCount: result.updatedCount,
      unreadCount: result.unreadCount,
    };
  }
}
