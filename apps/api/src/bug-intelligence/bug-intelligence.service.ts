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
import {
  AiConfigurationError,
  AiProviderError,
  AiRateLimitError,
  buildBugIntelligencePrompt,
  parseDiagnosticContext,
  redactSensitiveContent,
  redactUnifiedDiffSafely,
  validateCitations,
  validateUnifiedDiff,
  type AiChatProvider,
  type ParsedDiagnosticContext,
} from '@atlas/ai-sdk';
import {
  bugAnalysisAiOutputSchema,
  type CreateBugReportInput,
  type ListBugReportsQuery,
  type ListBugReportsResponse,
  type PatchReviewDecisionInput,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  AnalyzeBugReportResponse,
  BugObservedEvidence,
  BugReportDetail,
  BugReportSummary,
  CodeCitation,
  ListBugReportTracesResponse,
  PatchProposalSummary,
  RegeneratePatchResponse,
} from '@atlas/shared-types';
import { AuditService, sanitizeAuditMetadata } from '../audit/audit.service';
import {
  AI_CHAT_PROVIDER_PORT,
  RetrievalService,
  type RetrievedCodeChunk,
} from '../code-intelligence/retrieval.service';
import { CollaborationService } from '../collaboration/collaboration.service';
import { RealtimeEventsService } from '../collaboration/realtime-events.service';
import { API_LOGGER_TOKEN } from '../common/tokens';
import { JobsService } from '../jobs/jobs.service';
import {
  BUG_INTELLIGENCE_REPOSITORY_PORT,
  type BugIntelligenceRepositoryPort,
  type BugRepositoryPolicyContext,
  type SaveBugAnalysisPatchInput,
} from './bug-intelligence.repository';

const DEFAULT_VERIFICATION_NOTES =
  'Tests were not executed automatically in P0; review diff and verify locally after explicit approval.';

function redactMetadataStrings(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return '[TRUNCATED]';
  }
  if (typeof value === 'string') {
    return redactSensitiveContent(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMetadataStrings(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactMetadataStrings(v, depth + 1);
    }
    return out;
  }
  return value;
}

function toOptionalRedactedString(value: unknown, trim = false): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = trim ? value.trim() : value;
  if (normalized.trim().length === 0) {
    return null;
  }
  return redactSensitiveContent(normalized);
}

function sanitizeDiagnosticMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  const auditSafe = sanitizeAuditMetadata(metadata);
  if (!auditSafe) {
    return null;
  }
  const redacted = redactMetadataStrings(auditSafe);
  if (redacted === null || typeof redacted !== 'object' || Array.isArray(redacted)) {
    return null;
  }
  return redacted as Record<string, unknown>;
}

function buildFallbackObservedEvidence(parsed: ParsedDiagnosticContext): BugObservedEvidence[] {
  const evidence: BugObservedEvidence[] = [];
  for (const err of parsed.errors.slice(0, 5)) {
    const summary = err.errorClass
      ? `Observed ${err.errorClass} in diagnostic input`
      : 'Observed error log entry in diagnostic input';
    evidence.push({
      kind: 'log',
      summary,
      excerpt: redactSensitiveContent(
        err.errorClass ? `${err.errorClass}: ${err.message}` : err.message,
      ),
    });
  }
  for (const frame of parsed.frames.slice(0, 5)) {
    evidence.push({
      kind: 'stack_frame',
      summary: `Stack frame at ${frame.filePath}:${frame.lineNumber}`,
      excerpt: redactSensitiveContent(frame.raw),
    });
  }
  return evidence;
}

function buildBugRetrievalQuery(report: BugReportSummary, parsed: ParsedDiagnosticContext): string {
  const parts: string[] = [report.title];
  if (parsed.searchTerms.length > 0) {
    parts.push(...parsed.searchTerms.slice(0, 20));
  }
  for (const err of parsed.errors.slice(0, 3)) {
    if (err.errorClass) {
      parts.push(err.errorClass);
    }
    parts.push(err.message);
  }
  if (report.description) {
    parts.push(report.description.slice(0, 400));
  }
  return redactSensitiveContent(parts.join(' ').trim());
}

/**
 * Orchestrates workspace-scoped Bug Intelligence ingestion, secret redaction,
 * async AI_ANALYSIS job dispatch, grounded evidence/hypothesis validation,
 * safe preview-only PatchProposal creation, and stale-commit patch review.
 */
@Injectable()
export class BugIntelligenceService {
  constructor(
    @Inject(BUG_INTELLIGENCE_REPOSITORY_PORT)
    private readonly repository: BugIntelligenceRepositoryPort,
    @Inject(RetrievalService) private readonly retrievalService: RetrievalService,
    @Inject(AI_CHAT_PROVIDER_PORT) private readonly chatProvider: AiChatProvider,
    @Inject(JobsService) private readonly jobsService: JobsService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
    @Optional()
    @Inject(RealtimeEventsService)
    private readonly realtimeEvents?: RealtimeEventsService,
    @Optional()
    @Inject(CollaborationService)
    private readonly collaborationService?: CollaborationService,
  ) {}

  private async emitBugStatusUpdate(
    report: BugReportSummary,
    actorUserId: string | null = null,
  ): Promise<void> {
    const event = {
      workspaceId: report.workspaceId,
      bugReportId: report.id,
      status: report.status,
      severity: report.severity,
      insufficientContext: report.insufficientContext,
      updatedAt: report.updatedAt,
    };
    if (this.collaborationService) {
      await this.collaborationService.notifyBugStatusChanged(event, actorUserId);
      return;
    }
    this.realtimeEvents?.emitBugStatus(event);
  }

  private async emitPatchStatusUpdate(
    patch: PatchProposalSummary,
    actorUserId: string | null = null,
  ): Promise<void> {
    const event = {
      workspaceId: patch.workspaceId,
      bugReportId: patch.bugReportId,
      patchId: patch.id,
      status: patch.status,
      updatedAt: patch.updatedAt,
    };
    if (this.collaborationService) {
      await this.collaborationService.notifyPatchStatusChanged(event, actorUserId);
      return;
    }
    this.realtimeEvents?.emitPatchStatus(event);
  }

  private assertRepositoryPolicyEligible(
    context: BugRepositoryPolicyContext | null,
    actionDescription: string,
  ): BugRepositoryPolicyContext {
    if (!context) {
      throw new NotFoundException('GitHub repository not found');
    }
    if (!context.selected) {
      throw new ForbiddenException(
        `Repository must be explicitly selected before ${actionDescription}`,
      );
    }
    if (context.installationStatus !== 'ACTIVE' || context.integrationStatus !== 'ACTIVE') {
      throw new ConflictException(
        `Cannot ${actionDescription} because its GitHub installation or integration is not active`,
      );
    }
    return context;
  }

  async createBugReport(
    workspaceId: string,
    actorUserId: string,
    input: CreateBugReportInput,
  ): Promise<BugReportSummary> {
    let repoPolicy: BugRepositoryPolicyContext | null = null;
    const requestedRepoId =
      typeof input.repositoryId === 'string' && input.repositoryId.trim().length > 0
        ? input.repositoryId.trim()
        : null;
    if (requestedRepoId) {
      const foundRepo = await this.repository.findRepositoryPolicyForWorkspace(
        workspaceId,
        requestedRepoId,
      );
      repoPolicy = this.assertRepositoryPolicyEligible(foundRepo, 'attaching a bug report');
    }

    const sanitizedTitle = redactSensitiveContent(input.title.trim());
    const sanitizedDescription = toOptionalRedactedString(input.description, true);
    const sanitizedStackTrace = toOptionalRedactedString(input.stackTrace);
    const sanitizedLogs = toOptionalRedactedString(input.logs);
    const sanitizedTestFailureOutput = toOptionalRedactedString(input.testFailureOutput);
    const sanitizedMetadata = sanitizeDiagnosticMetadata(input.metadata);

    const report = await this.repository.createBugReport({
      workspaceId,
      repositoryId: repoPolicy?.id ?? null,
      createdByUserId: actorUserId,
      title: sanitizedTitle,
      description: sanitizedDescription,
      stackTrace: sanitizedStackTrace,
      logs: sanitizedLogs,
      testFailureOutput: sanitizedTestFailureOutput,
      metadata: sanitizedMetadata,
      severity: input.severity ?? 'medium',
      baseCommitSha: repoPolicy
        ? (repoPolicy.lastIndexedCommitSha ?? repoPolicy.lastKnownCommitSha)
        : null,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'bug.report.created',
      resourceType: 'bug_report',
      resourceId: report.id,
      metadata: {
        bugReportId: report.id,
        repositoryId: report.repositoryId,
        severity: report.severity,
      },
    });

    await this.emitBugStatusUpdate(report, actorUserId);

    return report;
  }

  listBugReports(workspaceId: string, query: ListBugReportsQuery): Promise<ListBugReportsResponse> {
    return this.repository.listBugReports(workspaceId, query);
  }

  async getBugReport(workspaceId: string, reportId: string): Promise<BugReportDetail> {
    const detail = await this.repository.getBugReportDetail(workspaceId, reportId);
    if (!detail) {
      throw new NotFoundException('Bug report not found');
    }
    return detail;
  }

  async listBugReportTraces(
    workspaceId: string,
    reportId: string,
  ): Promise<ListBugReportTracesResponse> {
    const traces = await this.repository.listBugReportTraces(workspaceId, reportId);
    if (!traces) {
      throw new NotFoundException('Bug report not found');
    }
    return {
      items: traces,
      total: traces.length,
    };
  }

  async analyzeBugReport(
    workspaceId: string,
    reportId: string,
    actorUserId: string,
  ): Promise<AnalyzeBugReportResponse> {
    const report = await this.repository.getBugReportById(workspaceId, reportId);
    if (!report) {
      throw new NotFoundException('Bug report not found');
    }

    let repoPolicy: BugRepositoryPolicyContext | null = null;
    if (report.repositoryId) {
      const foundRepo = await this.repository.findRepositoryPolicyForWorkspace(
        workspaceId,
        report.repositoryId,
      );
      repoPolicy = this.assertRepositoryPolicyEligible(foundRepo, 'analyzing a bug report');
    }

    const expectedAnalyzeKey = `${workspaceId}:bug:${reportId}:analyze:latest:AI_ANALYSIS`;
    const activeJob = await this.repository.findActiveAiAnalysisJob(workspaceId, reportId);
    if (activeJob) {
      if (activeJob.idempotencyKey === expectedAnalyzeKey) {
        const enqueueResult = await this.jobsService.enqueueAiAnalysisJob({
          workspaceId,
          bugReportId: reportId,
          mode: 'analyze',
          actorUserId,
          repositoryId: report.repositoryId,
          commitSha: repoPolicy
            ? (repoPolicy.lastIndexedCommitSha ?? repoPolicy.lastKnownCommitSha)
            : null,
          branch: repoPolicy?.defaultBranch ?? null,
        });
        return {
          report,
          job: enqueueResult.job,
          deduplicated: enqueueResult.deduplicated,
        };
      }
      throw new ConflictException('Bug report analysis is already in progress');
    }

    if (report.status === 'analyzing') {
      throw new ConflictException('Bug report analysis is already in progress');
    }

    const marked = await this.repository.markBugReportAnalyzing(workspaceId, reportId);
    if (!marked) {
      throw new NotFoundException('Bug report not found');
    }

    let enqueueResult;
    try {
      enqueueResult = await this.jobsService.enqueueAiAnalysisJob({
        workspaceId,
        bugReportId: reportId,
        mode: 'analyze',
        actorUserId,
        repositoryId: report.repositoryId,
        commitSha: repoPolicy
          ? (repoPolicy.lastIndexedCommitSha ?? repoPolicy.lastKnownCommitSha)
          : null,
        branch: repoPolicy?.defaultBranch ?? null,
      });
    } catch (error) {
      await this.repository.restoreBugReportStatus(workspaceId, reportId, marked.previousStatus);
      throw error;
    }

    if (!enqueueResult.deduplicated) {
      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'bug.analysis.queued',
        resourceType: 'bug_report',
        resourceId: reportId,
        metadata: {
          bugReportId: reportId,
          jobId: enqueueResult.job.id,
          repositoryId: report.repositoryId,
        },
      });
    }

    await this.emitBugStatusUpdate(marked.report, actorUserId);

    return {
      report: marked.report,
      job: enqueueResult.job,
      deduplicated: enqueueResult.deduplicated,
    };
  }

  private async resolveSinglePatchTarget(
    workspaceId: string,
    explicitRepoPolicy: BugRepositoryPolicyContext | null,
    retrievedChunks: readonly RetrievedCodeChunk[],
    validatedCitations: readonly CodeCitation[],
  ): Promise<{ repositoryId: string; branch: string; baseCommitSha: string } | null> {
    if (explicitRepoPolicy) {
      const commitSha =
        explicitRepoPolicy.lastIndexedCommitSha ?? explicitRepoPolicy.lastKnownCommitSha;
      if (!commitSha) {
        return null;
      }
      return {
        repositoryId: explicitRepoPolicy.id,
        branch: explicitRepoPolicy.defaultBranch,
        baseCommitSha: commitSha,
      };
    }

    const distinctRepoIds = new Set(retrievedChunks.map((chunk) => chunk.repositoryId));
    if (distinctRepoIds.size !== 1) {
      return null;
    }

    const onlyRepoId = Array.from(distinctRepoIds)[0];
    if (!onlyRepoId) {
      return null;
    }

    const foundRepo = await this.repository.findRepositoryPolicyForWorkspace(
      workspaceId,
      onlyRepoId,
    );
    if (
      !foundRepo ||
      !foundRepo.selected ||
      foundRepo.installationStatus !== 'ACTIVE' ||
      foundRepo.integrationStatus !== 'ACTIVE'
    ) {
      return null;
    }

    const commitSha = foundRepo.lastIndexedCommitSha ?? foundRepo.lastKnownCommitSha;
    if (!commitSha) {
      return null;
    }

    if (validatedCitations.some((citation) => citation.repository !== foundRepo.fullName)) {
      return null;
    }

    return {
      repositoryId: foundRepo.id,
      branch: foundRepo.defaultBranch,
      baseCommitSha: commitSha,
    };
  }

  /**
   * Executes the grounded Bug Intelligence analysis pipeline against authorized indexed GitHub
   * chunks, validating all evidence & hypothesis citations and patch unified diff safety.
   */
  async executeBugAnalysis(
    workspaceId: string,
    reportId: string,
    actorUserId: string,
    options?: { targetPatchId?: string },
  ): Promise<BugReportDetail> {
    const detail = await this.repository.getBugReportDetail(workspaceId, reportId);
    if (!detail) {
      throw new NotFoundException('Bug report not found');
    }

    const report = detail.report;
    let explicitRepoPolicy: BugRepositoryPolicyContext | null = null;
    if (report.repositoryId) {
      const foundRepo = await this.repository.findRepositoryPolicyForWorkspace(
        workspaceId,
        report.repositoryId,
      );
      explicitRepoPolicy = this.assertRepositoryPolicyEligible(foundRepo, 'analyzing a bug report');
    }

    const parsedDiagnostics = parseDiagnosticContext({
      title: report.title,
      description: report.description,
      stackTrace: report.stackTrace,
      logs: report.logs,
      testFailureOutput: report.testFailureOutput,
    });

    const retrievalQuery = buildBugRetrievalQuery(report, parsedDiagnostics);
    const retrieval = await this.retrievalService.retrieve(workspaceId, {
      query: retrievalQuery,
      repositoryId: report.repositoryId ?? undefined,
      limit: 12,
    });

    if (retrieval.chunks.length === 0) {
      const fallbackEvidence = buildFallbackObservedEvidence(parsedDiagnostics);
      const suggestedNextStep =
        retrieval.authorizedRepoCount === 0
          ? 'Select and index an authorized GitHub repository in this workspace, then re-run bug analysis.'
          : 'No matching indexed code chunks were found for this diagnostic report. Index the relevant repository or attach the target repository and stack trace, then re-run analysis.';

      const saved = await this.repository.saveAnalysisResult({
        workspaceId,
        bugReportId: report.id,
        severity: report.severity,
        status: 'needs_more_context',
        baseCommitSha: explicitRepoPolicy
          ? (explicitRepoPolicy.lastIndexedCommitSha ?? explicitRepoPolicy.lastKnownCommitSha)
          : null,
        observedEvidence: fallbackEvidence,
        suggestedNextStep,
        insufficientContext: true,
        staleContextWarning: retrieval.staleContextWarning,
        findings: [],
        patchProposal: null,
        supersedePatchId: options?.targetPatchId,
      });

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'bug.report.analyzed',
        resourceType: 'bug_report',
        resourceId: report.id,
        metadata: {
          bugReportId: report.id,
          status: saved.report.status,
          insufficientContext: true,
          findingCount: 0,
          patchCreated: false,
        },
      });

      await this.emitBugStatusUpdate(saved.report, actorUserId);

      return saved;
    }

    const prompt = buildBugIntelligencePrompt({
      title: report.title,
      severity: report.severity,
      description: report.description,
      stackTrace: report.stackTrace,
      logs: report.logs,
      testFailureOutput: report.testFailureOutput,
      metadata: report.metadata,
      parsedDiagnostics,
      chunks: retrieval.chunks.map((chunk) => ({
        repositoryFullName: chunk.repositoryFullName,
        branch: chunk.branch,
        commitSha: chunk.commitSha,
        filePath: chunk.filePath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        content: chunk.content,
      })),
      targetRepository: explicitRepoPolicy
        ? {
            repositoryFullName: explicitRepoPolicy.fullName,
            branch: explicitRepoPolicy.defaultBranch,
            baseCommitSha:
              explicitRepoPolicy.lastIndexedCommitSha ?? explicitRepoPolicy.lastKnownCommitSha,
          }
        : null,
    });

    let aiOutput;
    try {
      const generation = await this.chatProvider.generateStructured({
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        schema: bugAnalysisAiOutputSchema,
        temperature: 0,
      });
      aiOutput = generation.data;
    } catch (error) {
      if (error instanceof AiConfigurationError) {
        throw new ServiceUnavailableException(error.message);
      }
      if (error instanceof AiRateLimitError) {
        throw new HttpException(
          'AI provider rate limit exceeded; retry shortly',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (error instanceof AiProviderError) {
        this.logger?.error(
          {
            workspaceId,
            bugReportId: report.id,
            provider: error.provider,
            statusCode: error.statusCode ?? null,
          },
          'AI provider failed during Bug Intelligence analysis',
        );
        throw new ServiceUnavailableException('AI provider failed to analyze bug report');
      }
      throw error;
    }

    const allValidCitations: CodeCitation[] = [];
    const validatedEvidence: BugObservedEvidence[] = [];

    for (const item of aiOutput.observedEvidence) {
      const safeSummary = redactSensitiveContent(item.summary);
      let safeExcerpt = redactSensitiveContent(item.excerpt);
      if (item.citation) {
        const citationForValidation =
          item.kind === 'code_excerpt' && item.citation.excerpt === undefined
            ? { ...item.citation, excerpt: item.excerpt }
            : item.citation;
        const citationCheck = validateCitations([citationForValidation], retrieval.chunks);
        const validCitation = citationCheck.validCitations[0];
        if (item.kind === 'code_excerpt' && !validCitation) {
          continue;
        }
        if (validCitation) {
          if (item.kind === 'code_excerpt') {
            if (item.citation.excerpt !== undefined && item.citation.excerpt !== item.excerpt) {
              const excerptCheck = validateCitations(
                [{ ...item.citation, excerpt: item.excerpt }],
                retrieval.chunks,
              );
              safeExcerpt =
                excerptCheck.validCitations[0]?.excerpt ?? validCitation.excerpt ?? safeExcerpt;
            } else {
              safeExcerpt = validCitation.excerpt ?? safeExcerpt;
            }
          }
          allValidCitations.push(validCitation);
          validatedEvidence.push({
            kind: item.kind,
            summary: safeSummary,
            excerpt: safeExcerpt,
            citation: validCitation,
          });
          continue;
        }
      } else if (item.kind === 'code_excerpt') {
        continue;
      }

      validatedEvidence.push({
        kind: item.kind,
        summary: safeSummary,
        excerpt: safeExcerpt,
      });
    }

    const validatedFindings = aiOutput.hypotheses.map((hypothesis, index) => {
      const citationCheck = validateCitations(hypothesis.citations, retrieval.chunks);
      allValidCitations.push(...citationCheck.validCitations);
      return {
        rank: Number.isInteger(hypothesis.rank) ? hypothesis.rank : index + 1,
        title: redactSensitiveContent(hypothesis.title),
        hypothesis: redactSensitiveContent(hypothesis.hypothesis),
        confidence: hypothesis.confidence,
        supportingEvidence: hypothesis.supportingEvidence.map((entry) =>
          redactSensitiveContent(entry),
        ),
        contradictingEvidence: hypothesis.contradictingEvidence.map((entry) =>
          redactSensitiveContent(entry),
        ),
        verificationStep: redactSensitiveContent(hypothesis.verificationStep),
        citations: citationCheck.validCitations,
      };
    });

    const resolvedTarget = await this.resolveSinglePatchTarget(
      workspaceId,
      explicitRepoPolicy,
      retrieval.chunks,
      allValidCitations,
    );

    const hasValidCodeCitation =
      validatedEvidence.some((item) => item.citation !== undefined) ||
      validatedFindings.some((finding) => finding.citations.length > 0);

    let insufficientContext = aiOutput.insufficientContext;
    if (!hasValidCodeCitation) {
      insufficientContext = true;
    }
    if (explicitRepoPolicy && !resolvedTarget) {
      insufficientContext = true;
    }

    let patchProposal: SaveBugAnalysisPatchInput | null = null;
    if (aiOutput.patchPreview && !insufficientContext && resolvedTarget) {
      const diffCheck = validateUnifiedDiff(aiOutput.patchPreview.unifiedDiff);
      const redactedDiffCheck = diffCheck.valid
        ? redactUnifiedDiffSafely(diffCheck.normalizedDiff)
        : diffCheck;
      if (redactedDiffCheck.valid) {
        patchProposal = {
          repositoryId: resolvedTarget.repositoryId,
          baseCommitSha: resolvedTarget.baseCommitSha,
          targetBranch: resolvedTarget.branch,
          title: redactSensitiveContent(aiOutput.patchPreview.title),
          summary: redactSensitiveContent(aiOutput.patchPreview.summary),
          unifiedDiff: redactedDiffCheck.normalizedDiff,
          affectedFiles: redactedDiffCheck.affectedFiles,
          verificationNotes: DEFAULT_VERIFICATION_NOTES,
        };
      } else {
        this.logger?.warn(
          {
            workspaceId,
            bugReportId: report.id,
            reason: redactedDiffCheck.reason,
          },
          'Dropped unsafe or invalid unified diff from AI bug analysis output',
        );
      }
    }

    const saved = await this.repository.saveAnalysisResult({
      workspaceId,
      bugReportId: report.id,
      severity: aiOutput.severity,
      status: insufficientContext ? 'needs_more_context' : 'analyzed',
      baseCommitSha:
        resolvedTarget?.baseCommitSha ??
        (explicitRepoPolicy
          ? (explicitRepoPolicy.lastIndexedCommitSha ?? explicitRepoPolicy.lastKnownCommitSha)
          : null),
      observedEvidence: validatedEvidence,
      suggestedNextStep: redactSensitiveContent(aiOutput.suggestedNextStep),
      insufficientContext,
      staleContextWarning: retrieval.staleContextWarning,
      findings: validatedFindings,
      patchProposal,
      supersedePatchId: options?.targetPatchId,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'bug.report.analyzed',
      resourceType: 'bug_report',
      resourceId: report.id,
      metadata: {
        bugReportId: report.id,
        status: saved.report.status,
        insufficientContext,
        findingCount: saved.findings.length,
        patchCreated: patchProposal !== null,
      },
    });

    await this.emitBugStatusUpdate(saved.report, actorUserId);

    return saved;
  }

  async approvePatch(
    workspaceId: string,
    patchId: string,
    actorUserId: string,
    input: PatchReviewDecisionInput = {},
  ): Promise<PatchProposalSummary> {
    const found = await this.repository.findPatchForWorkspace(workspaceId, patchId);
    if (!found) {
      throw new NotFoundException('Patch proposal not found');
    }

    this.assertRepositoryPolicyEligible(found.repository, 'approving a patch proposal');

    if (found.patch.status !== 'preview') {
      throw new ConflictException(
        `Cannot approve patch proposal in ${found.patch.status.toUpperCase()} state`,
      );
    }

    const { lastKnownCommitSha, lastIndexedCommitSha } = found.repository;
    const baseCommitSha = found.patch.baseCommitSha;
    const bothCommitShasMissing = lastKnownCommitSha === null && lastIndexedCommitSha === null;
    const lastKnownChanged = lastKnownCommitSha !== null && lastKnownCommitSha !== baseCommitSha;
    const lastIndexedChanged =
      lastIndexedCommitSha !== null && lastIndexedCommitSha !== baseCommitSha;

    if (bothCommitShasMissing || lastKnownChanged || lastIndexedChanged) {
      const stalePatch = await this.repository.markPatchStale(workspaceId, patchId);
      if (stalePatch) {
        await this.emitPatchStatusUpdate(stalePatch, actorUserId);
      }
      throw new ConflictException(
        'Base commit SHA has changed; regenerate or rebase patch proposal before approving',
      );
    }

    const comment = toOptionalRedactedString(input.comment, true);
    const approved = await this.repository.approvePatch({
      workspaceId,
      patchId,
      actorUserId,
      comment,
      now: new Date(),
    });
    if (!approved) {
      throw new ConflictException(
        'Patch proposal is no longer in PREVIEW state and cannot be approved',
      );
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'bug.patch.approved',
      resourceType: 'patch_proposal',
      resourceId: approved.id,
      metadata: {
        patchId: approved.id,
        bugReportId: approved.bugReportId,
        repositoryId: approved.repositoryId,
        baseCommitSha: approved.baseCommitSha,
      },
    });

    await this.emitPatchStatusUpdate(approved, actorUserId);

    return approved;
  }

  async rejectPatch(
    workspaceId: string,
    patchId: string,
    actorUserId: string,
    input: PatchReviewDecisionInput = {},
  ): Promise<PatchProposalSummary> {
    const found = await this.repository.findPatchForWorkspace(workspaceId, patchId);
    if (!found) {
      throw new NotFoundException('Patch proposal not found');
    }

    if (found.patch.status !== 'preview') {
      throw new ConflictException(
        `Cannot reject patch proposal in ${found.patch.status.toUpperCase()} state`,
      );
    }

    const comment = toOptionalRedactedString(input.comment, true);
    const rejected = await this.repository.rejectPatch({
      workspaceId,
      patchId,
      actorUserId,
      comment,
      now: new Date(),
    });
    if (!rejected) {
      throw new ConflictException(
        'Patch proposal is no longer in PREVIEW state and cannot be rejected',
      );
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'bug.patch.rejected',
      resourceType: 'patch_proposal',
      resourceId: rejected.id,
      metadata: {
        patchId: rejected.id,
        bugReportId: rejected.bugReportId,
        repositoryId: rejected.repositoryId,
      },
    });

    await this.emitPatchStatusUpdate(rejected, actorUserId);

    return rejected;
  }

  async regeneratePatch(
    workspaceId: string,
    patchId: string,
    actorUserId: string,
  ): Promise<RegeneratePatchResponse> {
    const found = await this.repository.findPatchForWorkspace(workspaceId, patchId);
    if (!found) {
      throw new NotFoundException('Patch proposal not found');
    }

    const repoPolicy = this.assertRepositoryPolicyEligible(
      found.repository,
      'regenerating a patch proposal',
    );

    const report = await this.repository.getBugReportById(workspaceId, found.patch.bugReportId);
    if (!report) {
      throw new NotFoundException('Bug report not found');
    }

    const expectedRegenKey = `${workspaceId}:bug:${found.patch.bugReportId}:regenerate:${found.patch.id}:AI_ANALYSIS`;
    const activeJob = await this.repository.findActiveAiAnalysisJob(
      workspaceId,
      found.patch.bugReportId,
    );
    if (activeJob) {
      if (activeJob.idempotencyKey === expectedRegenKey) {
        const enqueueResult = await this.jobsService.enqueueAiAnalysisJob({
          workspaceId,
          bugReportId: found.patch.bugReportId,
          mode: 'regenerate',
          targetPatchId: found.patch.id,
          actorUserId,
          repositoryId: found.patch.repositoryId,
          commitSha: repoPolicy.lastIndexedCommitSha ?? repoPolicy.lastKnownCommitSha,
          branch: repoPolicy.defaultBranch,
        });
        return {
          patch: found.patch,
          job: enqueueResult.job,
          deduplicated: enqueueResult.deduplicated,
        };
      }
      throw new ConflictException('Bug report analysis is already in progress');
    }

    if (report.status === 'analyzing') {
      throw new ConflictException('Bug report analysis is already in progress');
    }

    const started = await this.repository.markPatchStaleAndStartRegeneration(workspaceId, patchId);
    if (!started) {
      throw new NotFoundException('Patch proposal not found');
    }

    let enqueueResult;
    try {
      enqueueResult = await this.jobsService.enqueueAiAnalysisJob({
        workspaceId,
        bugReportId: started.patch.bugReportId,
        mode: 'regenerate',
        targetPatchId: started.patch.id,
        actorUserId,
        repositoryId: started.patch.repositoryId,
        commitSha: repoPolicy.lastIndexedCommitSha ?? repoPolicy.lastKnownCommitSha,
        branch: repoPolicy.defaultBranch,
      });
    } catch (error) {
      await this.repository.revertPatchRegenerationStart(
        workspaceId,
        started.patch.id,
        started.previousPatchStatus,
        started.patch.bugReportId,
        started.previousReportStatus,
      );
      throw error;
    }

    if (!enqueueResult.deduplicated) {
      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'bug.patch.regeneration_requested',
        resourceType: 'patch_proposal',
        resourceId: started.patch.id,
        metadata: {
          patchId: started.patch.id,
          bugReportId: started.patch.bugReportId,
          repositoryId: started.patch.repositoryId,
          jobId: enqueueResult.job.id,
        },
      });
    }

    await this.emitPatchStatusUpdate(started.patch, actorUserId);
    this.realtimeEvents?.emitBugStatus({
      workspaceId,
      bugReportId: report.id,
      status: 'analyzing',
      severity: report.severity,
      insufficientContext: report.insufficientContext,
      updatedAt: new Date().toISOString(),
    });

    return {
      patch: started.patch,
      job: enqueueResult.job,
      deduplicated: enqueueResult.deduplicated,
    };
  }
}
