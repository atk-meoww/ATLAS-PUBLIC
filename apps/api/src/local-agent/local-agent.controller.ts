import {
  Body,
  Controller,
  Delete,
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
  createAllowlistEntrySchema,
  createPairingCodeSchema,
  decideLocalActionSchema,
  listLocalActionsQuerySchema,
  requestLocalActionSchema,
} from '@atlas/contracts';
import type {
  CreatePairingCodeResponse,
  DecideLocalActionResponse,
  ListLocalActionsResponse,
  ListLocalAllowlistResponse,
  ListLocalDevicesResponse,
  LocalAgentActionRequestSummary,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { LocalAgentService } from './local-agent.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/local-agent')
@UseGuards(SessionGuard, RbacGuard)
export class LocalAgentController {
  constructor(@Inject(LocalAgentService) private readonly localAgentService: LocalAgentService) {}

  @Post('pairings')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createPairing(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<CreatePairingCodeResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createPairingCodeSchema, body ?? {});
    return this.localAgentService.createPairing(workspaceId, actorUserId, input);
  }

  @Get('devices')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listDevices(@Param('workspaceId') workspaceId: string): Promise<ListLocalDevicesResponse> {
    return this.localAgentService.listDevices(workspaceId);
  }

  @Post('devices/:deviceId/revoke')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  revokeDevice(
    @Param('workspaceId') workspaceId: string,
    @Param('deviceId') deviceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<LocalDeviceSummary> {
    const actorUserId = requireActorUserId(req);
    return this.localAgentService.revokeDevice(
      workspaceId,
      deviceId,
      actorUserId,
      req.workspaceMembership?.role,
    );
  }

  @Get('devices/:deviceId/allowlist')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listAllowlist(
    @Param('workspaceId') workspaceId: string,
    @Param('deviceId') deviceId: string,
  ): Promise<ListLocalAllowlistResponse> {
    return this.localAgentService.listAllowlist(workspaceId, deviceId);
  }

  @Post('devices/:deviceId/allowlist')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  addAllowlistEntry(
    @Param('workspaceId') workspaceId: string,
    @Param('deviceId') deviceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createAllowlistEntrySchema, body ?? {});
    return this.localAgentService.addAllowlistEntry(workspaceId, deviceId, actorUserId, input);
  }

  @Delete('devices/:deviceId/allowlist/:entryId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  removeAllowlistEntry(
    @Param('workspaceId') workspaceId: string,
    @Param('deviceId') deviceId: string,
    @Param('entryId') entryId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<LocalDirectoryAllowlistSummary> {
    const actorUserId = requireActorUserId(req);
    return this.localAgentService.removeAllowlistEntry(
      workspaceId,
      deviceId,
      entryId,
      actorUserId,
      req.workspaceMembership?.role,
    );
  }

  @Get('actions')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listActions(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListLocalActionsResponse> {
    const query = parseWithZod(listLocalActionsQuerySchema, rawQuery);
    return this.localAgentService.listActions(workspaceId, query);
  }

  @Post('actions')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  requestAction(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<LocalAgentActionRequestSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(requestLocalActionSchema, body ?? {});
    return this.localAgentService.requestAction(workspaceId, actorUserId, input);
  }

  @Post('actions/:actionId/decide')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  decideAction(
    @Param('workspaceId') workspaceId: string,
    @Param('actionId') actionId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DecideLocalActionResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(decideLocalActionSchema, body ?? {});
    return this.localAgentService.decideAction(workspaceId, actionId, actorUserId, input);
  }
}
