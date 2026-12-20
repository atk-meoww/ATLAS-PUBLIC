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
  confirmVirtualLabBridgedSchema,
  createVirtualLabActionSchema,
  createVirtualLabPlanSchema,
  createVirtualLabSnapshotSchema,
  decideVirtualLabActionSchema,
  listVirtualLabActionsQuerySchema,
  listVirtualLabPlansQuerySchema,
} from '@atlas/contracts';
import type {
  DecideVirtualLabActionResponse,
  KaliOfficialGuidanceResponse,
  ListVirtualLabActionsResponse,
  ListVirtualLabPlansResponse,
  ListVirtualLabSnapshotsResponse,
  VirtualLabActionRequestSummary,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { VirtualLabService } from './virtual-lab.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/virtual-lab')
@UseGuards(SessionGuard, RbacGuard)
export class VirtualLabController {
  constructor(@Inject(VirtualLabService) private readonly virtualLabService: VirtualLabService) {}

  @Get('kali-guidance')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getKaliGuidance(): KaliOfficialGuidanceResponse {
    return this.virtualLabService.getKaliGuidance();
  }

  @Get('plans')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listPlans(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListVirtualLabPlansResponse> {
    const query = parseWithZod(listVirtualLabPlansQuerySchema, rawQuery);
    return this.virtualLabService.listPlans(workspaceId, query);
  }

  @Post('plans')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createPlan(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VirtualLabVmPlanSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createVirtualLabPlanSchema, body ?? {});
    return this.virtualLabService.createPlan(workspaceId, actorUserId, input);
  }

  @Get('plans/:planId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getPlan(
    @Param('workspaceId') workspaceId: string,
    @Param('planId') planId: string,
  ): Promise<VirtualLabVmPlanDetail> {
    return this.virtualLabService.getPlan(workspaceId, planId);
  }

  @Post('plans/:planId/network/confirm-bridged')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  confirmBridged(
    @Param('workspaceId') workspaceId: string,
    @Param('planId') planId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VirtualLabVmPlanSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(confirmVirtualLabBridgedSchema, body ?? {});
    return this.virtualLabService.confirmBridged(workspaceId, planId, actorUserId, input);
  }

  @Get('plans/:planId/snapshots')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listSnapshots(
    @Param('workspaceId') workspaceId: string,
    @Param('planId') planId: string,
  ): Promise<ListVirtualLabSnapshotsResponse> {
    return this.virtualLabService.listSnapshots(workspaceId, planId);
  }

  @Post('plans/:planId/snapshots')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createSnapshot(
    @Param('workspaceId') workspaceId: string,
    @Param('planId') planId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VirtualLabSnapshotSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createVirtualLabSnapshotSchema, body ?? {});
    return this.virtualLabService.createSnapshot(workspaceId, planId, actorUserId, input);
  }

  @Get('actions')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listActions(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListVirtualLabActionsResponse> {
    const query = parseWithZod(listVirtualLabActionsQuerySchema, rawQuery);
    return this.virtualLabService.listActions(workspaceId, query);
  }

  @Post('actions')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createAction(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VirtualLabActionRequestSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createVirtualLabActionSchema, body ?? {});
    return this.virtualLabService.createAction(workspaceId, actorUserId, input);
  }

  @Post('actions/:actionId/decide')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  decideAction(
    @Param('workspaceId') workspaceId: string,
    @Param('actionId') actionId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<DecideVirtualLabActionResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(decideVirtualLabActionSchema, body ?? {});
    return this.virtualLabService.decideAction(workspaceId, actionId, actorUserId, input);
  }
}
