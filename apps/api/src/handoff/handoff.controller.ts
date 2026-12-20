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
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  exportHandoffBundleSchema,
  handoffReviewDecisionSchema,
  importHandoffResultSchema,
  listHandoffBundlesQuerySchema,
} from '@atlas/contracts';
import type {
  AntigravityHandoffBundle,
  HandoffBundleDetail,
  HandoffImportReviewSummary,
  ListHandoffBundlesResponse,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { HandoffService } from './handoff.service';

interface ExportResponseLike {
  setHeader: (name: string, value: string) => unknown;
}

const exportHandoffFormatQuerySchema = z.object({
  format: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.enum(['json', 'markdown']).default('json'),
  ),
});

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/handoff')
@UseGuards(SessionGuard, RbacGuard)
export class HandoffController {
  constructor(@Inject(HandoffService) private readonly handoffService: HandoffService) {}

  @Post('bundles')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  exportBundle(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<HandoffBundleDetail> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(exportHandoffBundleSchema, body ?? {});
    return this.handoffService.exportBundle(workspaceId, actorUserId, input);
  }

  @Get('bundles')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listBundles(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListHandoffBundlesResponse> {
    const query = parseWithZod(listHandoffBundlesQuerySchema, rawQuery);
    return this.handoffService.listBundles(workspaceId, query);
  }

  @Get('bundles/:bundleId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getBundle(
    @Param('workspaceId') workspaceId: string,
    @Param('bundleId') bundleId: string,
  ): Promise<HandoffBundleDetail> {
    return this.handoffService.getBundle(workspaceId, bundleId);
  }

  @Get('bundles/:bundleId/export')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  async exportBundleFile(
    @Param('workspaceId') workspaceId: string,
    @Param('bundleId') bundleId: string,
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: ExportResponseLike,
  ): Promise<AntigravityHandoffBundle | string> {
    const query = parseWithZod(exportHandoffFormatQuerySchema, rawQuery);
    const detail = await this.handoffService.getBundle(workspaceId, bundleId);

    if (query.format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      return detail.bundleMarkdown;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return detail.bundleJson;
  }

  @Post('bundles/:bundleId/import')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.CREATED)
  importResult(
    @Param('workspaceId') workspaceId: string,
    @Param('bundleId') bundleId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<HandoffImportReviewSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(importHandoffResultSchema, body ?? {});
    return this.handoffService.importResult(workspaceId, bundleId, actorUserId, input);
  }

  @Post('imports/:importId/approve')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  approveImport(
    @Param('workspaceId') workspaceId: string,
    @Param('importId') importId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<HandoffImportReviewSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(handoffReviewDecisionSchema, body ?? {});
    return this.handoffService.approveImport(workspaceId, importId, actorUserId, input);
  }

  @Post('imports/:importId/reject')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  rejectImport(
    @Param('workspaceId') workspaceId: string,
    @Param('importId') importId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<HandoffImportReviewSummary> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(handoffReviewDecisionSchema, body ?? {});
    return this.handoffService.rejectImport(workspaceId, importId, actorUserId, input);
  }
}
