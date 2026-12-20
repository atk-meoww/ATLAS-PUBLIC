import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ListJobsQuery, ListJobsResponse, TriggerRepoSyncInput } from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  IndexingJobSummary,
  QueueMetricsSummary,
  SyncTrigger,
  TriggerRepoSyncResponse,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { RealtimeEventsService } from '../collaboration/realtime-events.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import { GITHUB_CLIENT_PORT, type GithubClientPort } from '../github/github-client.service';
import type { GithubSyncLifecycleHook, WebhookPushEligibleEvent } from '../github/github.service';
import {
  DRIVE_JOBS_PORT,
  JOBS_REPOSITORY_PORT,
  type DriveJobsRepositoryPort,
  type JobRepositoryTargetContext,
  type JobsRepositoryPort,
} from './jobs.repository';
import { QUEUE_DISPATCHER_PORT, type QueueDispatcherPort } from './queue-dispatcher';

export class QueueBackpressureError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
    this.name = 'QueueBackpressureError';
  }
}

export interface EnqueueAiAnalysisJobInput {
  workspaceId: string;
  bugReportId: string;
  mode: 'analyze' | 'regenerate';
  targetPatchId?: string;
  actorUserId: string;
  repositoryId?: string | null;
  commitSha?: string | null;
  branch?: string | null;
}

export interface EnqueueAiAnalysisJobResult {
  job: IndexingJobSummary;
  deduplicated: boolean;
}

/**
 * Coordinates repository sync enqueueing, deduplication, backpressure enforcement,
 * pause/resume/cancel controls, queue metrics, and GitHub lifecycle hooks.
 */
@Injectable()
export class JobsService implements GithubSyncLifecycleHook {
  constructor(
    @Inject(JOBS_REPOSITORY_PORT) private readonly repository: JobsRepositoryPort,
    @Inject(QUEUE_DISPATCHER_PORT) private readonly queueDispatcher: QueueDispatcherPort,
    @Inject(GITHUB_CLIENT_PORT) private readonly githubClient: GithubClientPort,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
    @Optional()
    @Inject(DRIVE_JOBS_PORT)
    private readonly driveJobsRepository?: DriveJobsRepositoryPort,
    @Optional()
    @Inject(RealtimeEventsService)
    private readonly realtimeEvents?: RealtimeEventsService,
  ) {}

  private emitRealtimeJobStatus(
    job: IndexingJobSummary,
    bugReportIdOverride?: string | null,
  ): void {
    if (!this.realtimeEvents) {
      return;
    }
    const bugReportId =
      bugReportIdOverride !== undefined
        ? bugReportIdOverride
        : job.jobType === 'AI_ANALYSIS' && job.idempotencyKey.includes(':bug:')
          ? (job.idempotencyKey.split(':')[2] ?? null)
          : null;

    this.realtimeEvents.emitJobStatus({
      workspaceId: job.workspaceId,
      jobId: job.id,
      jobType: job.jobType,
      status: job.status,
      repositoryId: job.repositoryId,
      bugReportId,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      updatedAt: job.updatedAt,
    });
  }

  private assertRepositoryEligible(target: JobRepositoryTargetContext): void {
    if (!target.selected) {
      throw new ForbiddenException('Repository must be explicitly selected before syncing');
    }
    if (target.installationStatus !== 'ACTIVE' || target.integrationStatus !== 'ACTIVE') {
      throw new ConflictException(
        'Cannot sync repository because its GitHub installation or integration is not active',
      );
    }
  }

  async triggerRepoSync(
    workspaceId: string,
    repositoryId: string,
    actorUserId: string | null,
    input: TriggerRepoSyncInput = {},
    trigger: SyncTrigger = 'MANUAL',
  ): Promise<TriggerRepoSyncResponse> {
    const target = await this.repository.findRepositoryTargetContext(workspaceId, repositoryId);
    if (!target) {
      throw new NotFoundException('GitHub repository not found');
    }

    this.assertRepositoryEligible(target);

    const branch = input.branch?.trim() || target.defaultBranch;
    let targetCommitSha = input.commitSha?.trim();

    if (!targetCommitSha) {
      const installToken = await this.githubClient.createInstallationAccessToken(
        target.installationExternalId,
      );
      targetCommitSha = await this.githubClient.getBranchHeadCommit(
        installToken.token,
        target.owner,
        target.name,
        branch,
      );
    }

    const idempotencyKey = `${workspaceId}:${repositoryId}:${targetCommitSha}:REPO_SYNC`;

    const existingActive = await this.repository.findActiveJobByIdempotencyKey(
      workspaceId,
      idempotencyKey,
    );
    if (existingActive && existingActive.syncRun) {
      return {
        job: existingActive.job,
        syncRun: existingActive.syncRun,
        deduplicated: true,
      };
    }

    const depths = await this.repository.getQueueDepthCounts(workspaceId);
    if (depths.workspaceActive >= this.env.queueLimits.maxQueueDepthPerWorkspace) {
      throw new QueueBackpressureError(
        `Workspace queue depth limit (${this.env.queueLimits.maxQueueDepthPerWorkspace}) reached; wait for active jobs to finish`,
      );
    }
    if (depths.globalActive >= this.env.queueLimits.maxQueueDepthGlobal) {
      throw new QueueBackpressureError(
        `Global queue depth limit (${this.env.queueLimits.maxQueueDepthGlobal}) reached; try again shortly`,
      );
    }

    const maxAttempts = this.env.queueLimits.maxJobRetries + 1;
    const created = await this.repository.createOrReuseRepoSyncJob({
      workspaceId,
      repositoryId,
      installationRecordId: target.installationRecordId,
      trigger,
      branch,
      baseCommitSha: target.lastIndexedCommitSha,
      targetCommitSha,
      idempotencyKey,
      maxAttempts,
      initialLog: {
        timestamp: new Date().toISOString(),
        level: 'info',
        event: 'job_queued',
        message: `Queued ${trigger} REPO_SYNC for ${target.fullName}@${branch} (${targetCommitSha.slice(0, 7)})`,
      },
    });

    if (!created.deduplicated) {
      try {
        await this.queueDispatcher.dispatchRepoSync(created.job, {
          indexingJobId: created.job.id,
          syncRunId: created.syncRun.id,
          workspaceId,
          repositoryId,
          installationId: target.installationRecordId,
          trigger,
          branch,
          baseCommitSha: target.lastIndexedCommitSha,
          targetCommitSha,
        });
      } catch (error) {
        const rolledBack = await this.repository.rollbackUndispatchedSyncRun(
          workspaceId,
          created.syncRun.id,
          created.job.id,
        );
        if (!rolledBack) {
          this.logger?.warn(
            {
              workspaceId,
              jobId: created.job.id,
              syncRunId: created.syncRun.id,
            },
            'Skipped rollback of IndexingJob because it is no longer undispatched',
          );
        }
        throw error;
      }

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'jobs.sync.triggered',
        resourceType: 'indexing_job',
        resourceId: created.job.id,
        metadata: {
          repositoryId,
          syncRunId: created.syncRun.id,
          trigger,
          branch,
          targetCommitSha,
        },
      });

      this.emitRealtimeJobStatus(created.job, null);
    }

    return created;
  }

  async enqueueAiAnalysisJob(
    input: EnqueueAiAnalysisJobInput,
  ): Promise<EnqueueAiAnalysisJobResult> {
    const idempotencyKey = `${input.workspaceId}:bug:${input.bugReportId}:${input.mode}:${input.targetPatchId ?? 'latest'}:AI_ANALYSIS`;

    const existingActive = await this.repository.findActiveJobByIdempotencyKey(
      input.workspaceId,
      idempotencyKey,
    );
    if (existingActive) {
      return {
        job: existingActive.job,
        deduplicated: true,
      };
    }

    const depths = await this.repository.getQueueDepthCounts(input.workspaceId);
    if (depths.workspaceActive >= this.env.queueLimits.maxQueueDepthPerWorkspace) {
      throw new QueueBackpressureError(
        `Workspace queue depth limit (${this.env.queueLimits.maxQueueDepthPerWorkspace}) reached; wait for active jobs to finish`,
      );
    }
    if (depths.globalActive >= this.env.queueLimits.maxQueueDepthGlobal) {
      throw new QueueBackpressureError(
        `Global queue depth limit (${this.env.queueLimits.maxQueueDepthGlobal}) reached; try again shortly`,
      );
    }

    const maxAttempts = this.env.queueLimits.maxJobRetries + 1;
    const created = await this.repository.createOrReuseAiAnalysisJob({
      workspaceId: input.workspaceId,
      bugReportId: input.bugReportId,
      repositoryId: input.repositoryId ?? null,
      commitSha: input.commitSha ?? null,
      branch: input.branch ?? null,
      idempotencyKey,
      maxAttempts,
      initialLog: {
        timestamp: new Date().toISOString(),
        level: 'info',
        event: 'job_queued',
        message: `Queued AI_ANALYSIS (${input.mode}) for bug report ${input.bugReportId}`,
      },
    });

    if (!created.deduplicated) {
      try {
        await this.queueDispatcher.dispatchAiAnalysis(created.job, {
          indexingJobId: created.job.id,
          workspaceId: input.workspaceId,
          bugReportId: input.bugReportId,
          mode: input.mode,
          ...(input.targetPatchId ? { targetPatchId: input.targetPatchId } : {}),
          actorUserId: input.actorUserId,
        });
      } catch (error) {
        const rolledBack = await this.repository.rollbackUndispatchedAiAnalysisJob(
          input.workspaceId,
          created.job.id,
        );
        if (!rolledBack) {
          this.logger?.warn(
            {
              workspaceId: input.workspaceId,
              jobId: created.job.id,
              bugReportId: input.bugReportId,
            },
            'Skipped rollback of AI_ANALYSIS IndexingJob because it is no longer undispatched',
          );
        }
        throw error;
      }

      await this.auditService.record({
        workspaceId: input.workspaceId,
        actorUserId: input.actorUserId,
        action: 'jobs.ai_analysis.queued',
        resourceType: 'indexing_job',
        resourceId: created.job.id,
        metadata: {
          bugReportId: input.bugReportId,
          mode: input.mode,
          targetPatchId: input.targetPatchId ?? null,
          repositoryId: input.repositoryId ?? null,
        },
      });

      this.emitRealtimeJobStatus(created.job, input.bugReportId);
    }

    return created;
  }

  async listJobs(workspaceId: string, query: ListJobsQuery): Promise<ListJobsResponse> {
    return this.repository.listJobs(workspaceId, query);
  }

  async getJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
    const job = await this.repository.getJobById(workspaceId, jobId);
    if (!job) {
      throw new NotFoundException('Indexing job not found');
    }
    return job;
  }

  async getQueueMetrics(workspaceId: string): Promise<QueueMetricsSummary> {
    return this.repository.getQueueMetrics(workspaceId, this.env.queueLimits);
  }

  async pauseJob(
    workspaceId: string,
    jobId: string,
    actorUserId: string,
  ): Promise<IndexingJobSummary> {
    const updated = await this.repository.pauseJob(workspaceId, jobId, {
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'job_pause_requested',
      message: 'Pause requested by workspace member.',
    });
    if (!updated) {
      throw new NotFoundException('Indexing job not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'jobs.paused',
      resourceType: 'indexing_job',
      resourceId: updated.id,
      metadata: {
        status: updated.status,
        pauseRequested: updated.pauseRequested,
      },
    });

    this.emitRealtimeJobStatus(updated);

    return updated;
  }

  async resumeJob(
    workspaceId: string,
    jobId: string,
    actorUserId: string,
  ): Promise<IndexingJobSummary> {
    const existing = await this.repository.getJobWithSyncRun(workspaceId, jobId);
    if (!existing) {
      throw new NotFoundException('Indexing job not found');
    }

    if (existing.job.status !== 'PAUSED') {
      throw new ConflictException(
        `Only PAUSED jobs can be resumed (current: ${existing.job.status})`,
      );
    }

    if (existing.job.repositoryId) {
      const target = await this.repository.findRepositoryTargetContext(
        workspaceId,
        existing.job.repositoryId,
      );
      if (!target) {
        throw new NotFoundException('GitHub repository not found');
      }
      this.assertRepositoryEligible(target);
    }

    if (
      existing.job.jobType !== 'REPO_SYNC' &&
      existing.job.jobType !== 'CODE_INDEX' &&
      existing.job.jobType !== 'AI_ANALYSIS' &&
      existing.job.jobType !== 'DRIVE_SYNC'
    ) {
      throw new ConflictException(`Cannot resume job of type ${existing.job.jobType}`);
    }

    if (existing.job.jobType === 'DRIVE_SYNC') {
      if (!existing.job.driveItemId) {
        throw new ConflictException(
          'Cannot resume DRIVE_SYNC job without an associated Google Drive item',
        );
      }
      const driveRepo =
        this.driveJobsRepository ??
        (typeof this.repository.findDriveItemTargetContext === 'function'
          ? {
              findDriveItemTargetContext: this.repository.findDriveItemTargetContext.bind(
                this.repository,
              ),
            }
          : undefined);
      if (driveRepo) {
        const driveTarget = await driveRepo.findDriveItemTargetContext(
          workspaceId,
          existing.job.driveItemId,
        );
        if (!driveTarget) {
          throw new NotFoundException('Google Drive item not found');
        }
        if (!driveTarget.selected) {
          throw new ForbiddenException(
            'Google Drive item must be explicitly selected before syncing',
          );
        }
        if (driveTarget.integrationStatus !== 'ACTIVE') {
          throw new ConflictException(
            'Cannot sync Google Drive item because Google Drive integration is not active',
          );
        }
      }
    }

    if (
      existing.job.jobType === 'REPO_SYNC' &&
      (!existing.syncRun ||
        !existing.job.repositoryId ||
        !existing.job.commitSha ||
        !existing.job.branch)
    ) {
      throw new ConflictException(
        `Cannot resume job of type ${existing.job.jobType} without an associated sync run`,
      );
    }

    const prepared = await this.repository.prepareResumeJob(workspaceId, jobId, {
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'job_resumed',
      message: 'Job resumed and re-dispatched.',
    });
    if (!prepared) {
      throw new NotFoundException('Indexing job not found');
    }

    try {
      if (prepared.job.jobType === 'CODE_INDEX') {
        await this.queueDispatcher.resumeCodeIndexJob(prepared.job, prepared.previousBullmqJobId);
      } else if (prepared.job.jobType === 'AI_ANALYSIS') {
        await this.queueDispatcher.resumeAiAnalysisJob(prepared.job, prepared.previousBullmqJobId);
      } else if (prepared.job.jobType === 'DRIVE_SYNC') {
        if (!this.queueDispatcher.resumeDriveSyncJob) {
          throw new ServiceUnavailableException('Drive sync queue dispatcher is not configured');
        }
        await this.queueDispatcher.resumeDriveSyncJob(prepared.job, prepared.previousBullmqJobId);
      } else {
        if (
          !prepared.syncRun ||
          !prepared.job.repositoryId ||
          !prepared.job.commitSha ||
          !prepared.job.branch
        ) {
          throw new ConflictException(
            `Cannot resume job of type ${prepared.job.jobType} without an associated sync run`,
          );
        }
        await this.queueDispatcher.dispatchRepoSync(prepared.job, {
          indexingJobId: prepared.job.id,
          syncRunId: prepared.syncRun.id,
          workspaceId,
          repositoryId: prepared.job.repositoryId,
          installationId: prepared.syncRun.installationId,
          trigger: prepared.syncRun.trigger,
          branch: prepared.job.branch,
          baseCommitSha: prepared.syncRun.baseCommitSha,
          targetCommitSha: prepared.job.commitSha,
        });
      }
    } catch (error) {
      await this.repository.revertFailedResume(
        workspaceId,
        jobId,
        prepared.previousGeneration,
        prepared.previousBullmqJobId,
      );
      throw error;
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'jobs.resumed',
      resourceType: 'indexing_job',
      resourceId: prepared.job.id,
      metadata: {
        dispatchGeneration: prepared.job.dispatchGeneration,
        bullmqJobId: prepared.job.bullmqJobId,
      },
    });

    this.emitRealtimeJobStatus(prepared.job);

    return prepared.job;
  }

  async cancelJob(
    workspaceId: string,
    jobId: string,
    actorUserId: string,
  ): Promise<IndexingJobSummary> {
    const updated = await this.repository.cancelJob(workspaceId, jobId, new Date(), {
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'job_cancel_requested',
      message: 'Cancellation requested by workspace member.',
    });
    if (!updated) {
      throw new NotFoundException('Indexing job not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'jobs.cancelled',
      resourceType: 'indexing_job',
      resourceId: updated.id,
      metadata: {
        status: updated.status,
        cancelRequested: updated.cancelRequested,
      },
    });

    this.emitRealtimeJobStatus(updated);

    return updated;
  }

  async onRepositoryDeselected(workspaceId: string, repositoryId: string): Promise<void> {
    const result = await this.repository.cancelJobsForRepository(
      workspaceId,
      repositoryId,
      new Date(),
    );
    this.logger?.info(
      {
        workspaceId,
        repositoryId,
        cancelledCount: result.cancelledCount,
        cancelRequestedCount: result.cancelRequestedCount,
      },
      'Halted sync jobs after repository deselection',
    );
  }

  async onIntegrationDisconnected(workspaceId: string, installationId?: string): Promise<void> {
    const result = await this.repository.cancelJobsForWorkspaceOrInstallation(
      workspaceId,
      installationId,
      new Date(),
    );
    this.logger?.info(
      {
        workspaceId,
        installationId: installationId ?? null,
        cancelledCount: result.cancelledCount,
        cancelRequestedCount: result.cancelRequestedCount,
      },
      'Halted sync jobs after GitHub integration/installation disconnect or revocation',
    );
  }

  async onWebhookPushEligible(event: WebhookPushEligibleEvent): Promise<void> {
    await this.triggerRepoSync(
      event.workspaceId,
      event.repositoryId,
      null,
      {
        branch: event.branch,
        commitSha: event.commitSha,
      },
      'WEBHOOK',
    );
  }
}
