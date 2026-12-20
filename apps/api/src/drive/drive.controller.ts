import {
  Body,
  Controller,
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
  browseDriveFilesQuerySchema,
  completeDriveOAuthSchema,
  listDriveChunksQuerySchema,
  listDriveItemsQuerySchema,
  selectDriveItemsSchema,
  startDriveOAuthSchema,
  updateDriveItemSelectionSchema,
} from '@atlas/contracts';
import type {
  DriveBrowseResponse,
  DriveIntegrationSummary,
  DriveItemSummary,
  DriveOAuthStartResponse,
  DriveStatusResponse,
  ListDriveChunksResponse,
  ListDriveItemsResponse,
  TriggerDriveSyncResponse,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import type { WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { RbacGuard } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { DriveService } from './drive.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/drive')
@UseGuards(SessionGuard, RbacGuard)
export class DriveController {
  constructor(@Inject(DriveService) private readonly driveService: DriveService) {}

  @Get('status')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getStatus(@Param('workspaceId') workspaceId: string): Promise<DriveStatusResponse> {
    return this.driveService.getStatus(workspaceId);
  }

  @Post('oauth/start')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  startOAuth(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DriveOAuthStartResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(startDriveOAuthSchema, body ?? {});
    return this.driveService.startOAuth(workspaceId, actorUserId, input);
  }

  @Post('oauth/callback')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  completeOAuthCallback(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DriveIntegrationSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(completeDriveOAuthSchema, body);
    return this.driveService.completeOAuthCallback(workspaceId, actorUserId, input);
  }

  @Get('browse')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  browseFiles(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<DriveBrowseResponse> {
    const query = parseWithZod(browseDriveFilesQuerySchema, rawQuery);
    return this.driveService.browseFiles(workspaceId, query);
  }

  @Get('items')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listItems(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListDriveItemsResponse> {
    const query = parseWithZod(listDriveItemsQuerySchema, rawQuery);
    return this.driveService.listItems(workspaceId, query);
  }

  @Post('items/select')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  selectItems(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DriveItemSummary[]> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(selectDriveItemsSchema, body);
    return this.driveService.selectItems(workspaceId, actorUserId, input);
  }

  @Patch('items/:itemId/selection')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  updateItemSelection(
    @Param('workspaceId') workspaceId: string,
    @Param('itemId') itemId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DriveItemSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(updateDriveItemSelectionSchema, body);
    return this.driveService.updateItemSelection(workspaceId, itemId, actorUserId, input);
  }

  @Post('items/:itemId/sync')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.ACCEPTED)
  syncItem(
    @Param('workspaceId') workspaceId: string,
    @Param('itemId') itemId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<TriggerDriveSyncResponse> {
    const actorUserId = requireActorUserId(req);
    return this.driveService.syncItem(workspaceId, itemId, actorUserId);
  }

  @Get('items/:itemId/chunks')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listItemChunks(
    @Param('workspaceId') workspaceId: string,
    @Param('itemId') itemId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListDriveChunksResponse> {
    const query = parseWithZod(listDriveChunksQuerySchema, rawQuery);
    return this.driveService.listItemChunks(workspaceId, itemId, query);
  }

  @Post('disconnect')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<DriveStatusResponse> {
    const actorUserId = requireActorUserId(req);
    return this.driveService.disconnect(workspaceId, actorUserId);
  }
}
