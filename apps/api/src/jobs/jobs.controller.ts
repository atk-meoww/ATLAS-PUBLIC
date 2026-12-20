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
  listJobsQuerySchema,
  triggerRepoSyncSchema,
  type ListJobsResponse,
} from '@atlas/contracts';
import type {
  IndexingJobSummary,
  QueueMetricsSummary,
  TriggerRepoSyncResponse,
} from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { JobsService } from './jobs.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId')
@UseGuards(SessionGuard, RbacGuard)
export class JobsController {
  constructor(@Inject(JobsService) private readonly jobsService: JobsService) {}

  @Post('repositories/:repositoryId/sync')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.ACCEPTED)
  triggerRepoSync(
    @Param('workspaceId') workspaceId: string,
    @Param('repositoryId') repositoryId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<TriggerRepoSyncResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(triggerRepoSyncSchema, body ?? {});
    return this.jobsService.triggerRepoSync(
      workspaceId,
      repositoryId,
      actorUserId,
      input,
      'MANUAL',
    );
  }

  @Get('jobs')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listJobs(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<ListJobsResponse> {
    const query = parseWithZod(listJobsQuerySchema, rawQuery);
    return this.jobsService.listJobs(workspaceId, query);
  }

  @Get('jobs/metrics')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getQueueMetrics(@Param('workspaceId') workspaceId: string): Promise<QueueMetricsSummary> {
    return this.jobsService.getQueueMetrics(workspaceId);
  }

  @Get('jobs/:jobId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
  ): Promise<IndexingJobSummary> {
    return this.jobsService.getJob(workspaceId, jobId);
  }

  @Post('jobs/:jobId/pause')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  pauseJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<IndexingJobSummary> {
    const actorUserId = requireActorUserId(req);
    return this.jobsService.pauseJob(workspaceId, jobId, actorUserId);
  }

  @Post('jobs/:jobId/resume')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  resumeJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<IndexingJobSummary> {
    const actorUserId = requireActorUserId(req);
    return this.jobsService.resumeJob(workspaceId, jobId, actorUserId);
  }

  @Post('jobs/:jobId/cancel')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER')
  @HttpCode(HttpStatus.OK)
  cancelJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: WorkspaceAuthorizedRequest,
  ): Promise<IndexingJobSummary> {
    const actorUserId = requireActorUserId(req);
    return this.jobsService.cancelJob(workspaceId, jobId, actorUserId);
  }
}
