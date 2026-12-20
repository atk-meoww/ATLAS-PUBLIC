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
  createBugReportSchema,
  listBugReportsQuerySchema,
  patchReviewDecisionSchema,
  type ListBugReportsResponse,
} from '@atlas/contracts';
import type {
  AnalyzeBugReportResponse,
  BugReportDetail,
  BugReportSummary,
  ListBugReportTracesResponse,
  PatchProposalSummary,
  RegeneratePatchResponse,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { BugIntelligenceService } from './bug-intelligence.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/bug-intelligence')
@UseGuards(SessionGuard, RbacGuard)
export class BugIntelligenceController {
  constructor(
    @Inject(BugIntelligenceService)
    private readonly bugIntelligenceService: BugIntelligenceService,
  ) {}

  @Post('reports')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  createBugReport(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<BugReportSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(createBugReportSchema, body ?? {});
    return this.bugIntelligenceService.createBugReport(workspaceId, actorUserId, input);
  }

  @Get('reports')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listBugReports(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListBugReportsResponse> {
    const query = parseWithZod(listBugReportsQuerySchema, rawQuery);
    return this.bugIntelligenceService.listBugReports(workspaceId, query);
  }

  @Get('reports/:reportId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getBugReport(
    @Param('workspaceId') workspaceId: string,
    @Param('reportId') reportId: string,
  ): Promise<BugReportDetail> {
    return this.bugIntelligenceService.getBugReport(workspaceId, reportId);
  }

  @Get('reports/:reportId/traces')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listBugReportTraces(
    @Param('workspaceId') workspaceId: string,
    @Param('reportId') reportId: string,
  ): Promise<ListBugReportTracesResponse> {
    return this.bugIntelligenceService.listBugReportTraces(workspaceId, reportId);
  }

  @Post('reports/:reportId/analyze')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.ACCEPTED)
  analyzeBugReport(
    @Param('workspaceId') workspaceId: string,
    @Param('reportId') reportId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<AnalyzeBugReportResponse> {
    const actorUserId = requireActorUserId(req);
    return this.bugIntelligenceService.analyzeBugReport(workspaceId, reportId, actorUserId);
  }

  @Post('patches/:patchId/approve')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  approvePatch(
    @Param('workspaceId') workspaceId: string,
    @Param('patchId') patchId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<PatchProposalSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(patchReviewDecisionSchema, body ?? {});
    return this.bugIntelligenceService.approvePatch(workspaceId, patchId, actorUserId, input);
  }

  @Post('patches/:patchId/reject')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  rejectPatch(
    @Param('workspaceId') workspaceId: string,
    @Param('patchId') patchId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<PatchProposalSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(patchReviewDecisionSchema, body ?? {});
    return this.bugIntelligenceService.rejectPatch(workspaceId, patchId, actorUserId, input);
  }

  @Post('patches/:patchId/regenerate')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.ACCEPTED)
  regeneratePatch(
    @Param('workspaceId') workspaceId: string,
    @Param('patchId') patchId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<RegeneratePatchResponse> {
    const actorUserId = requireActorUserId(req);
    return this.bugIntelligenceService.regeneratePatch(workspaceId, patchId, actorUserId);
  }
}
