import { randomUUID } from 'node:crypto';
import {
  AiConfigurationError,
  AiProviderError,
  AiRateLimitError,
  buildBugIntelligencePrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  redactSensitiveContent,
  redactUnifiedDiffSafely,
  validateCitations,
  validateUnifiedDiff,
  type AiChatProvider,
  type BugPromptTargetRepository,
  type ParsedDiagnosticContext,
  type RetrievedChunkReference,
} from '@atlas/ai-sdk';
import {
  analystInputSchema,
  bugAnalysisAiOutputSchema,
  plannerInputSchema,
  plannerOutputSchema,
  retrieverInputSchema,
  retrieverOutputSchema,
  reviewerInputSchema,
  reviewerOutputSchema,
  type AiAnalysisJobPayload,
  type BugAnalysisAiOutput,
} from '@atlas/contracts';
import { redactString, redactValue, type AtlasLogger } from '@atlas/logger';
import type {
  AiMultiAgentBudgetConfig,
  BugObservedEvidence,
  BugSeverity,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PlannerOutput,
  RetrieverOutput,
  ReviewerOutput,
} from '@atlas/shared-types';
import { JobTimeoutError } from '../indexing/backoff';
import type {
  BugAnalysisAuthorizedRepo,
  BugAnalysisCodeChunkRecord,
  BugAnalysisContextState,
  StagedBugFinding,
  StagedPatchProposal,
} from './bug-analysis-runner';

export const MULTI_AGENT_TOKEN_BUDGET_WARNING = 'Multi-agent token budget reached';
const MIN_STRUCTURED_GENERATION_TOKENS = 50;

export interface StagedStageTrace {
  runId: string;
  stageOrder: number;
  stageName: MultiAgentStageName;
  status: MultiAgentStageStatus;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  inputSummary: Record<string, unknown>;
  outputSummary: Record<string, unknown>;
  validationWarnings: string[];
}

export interface PipelineRetrievalResult {
  chunks: BugAnalysisCodeChunkRecord[];
  authorizedRepos: BugAnalysisAuthorizedRepo[];
  staleContextWarning: string | null;
  sources: Array<'lexical' | 'semantic' | 'structural'>;
}

export interface MultiAgentPipelineParams {
  payload: AiAnalysisJobPayload;
  initialState: BugAnalysisContextState;
  parsedDiagnostics: ParsedDiagnosticContext;
  budget: AiMultiAgentBudgetConfig;
  chatProvider?: AiChatProvider;
  logger?: AtlasLogger;
  abortSignal?: AbortSignal;
  leaseOwner?: string;
  patchVerificationNotes: string;
  nowFn: () => Date;
  assertSafePoint: () => Promise<BugAnalysisContextState>;
  hasAuthorizedChunksPrecheck: (repositoryId: string | null) => Promise<{
    authorizedRepos: BugAnalysisAuthorizedRepo[];
    hasChunks: boolean;
  }>;
  retrieveAuthorizedChunks: (plan: PlannerOutput) => Promise<PipelineRetrievalResult>;
  buildFallbackObservedEvidence: () => BugObservedEvidence[];
}

export interface MultiAgentPipelineResult {
  runId: string;
  status: 'ANALYZED' | 'NEEDS_MORE_CONTEXT';
  severity: BugSeverity;
  baseCommitSha: string | null;
  observedEvidence: BugObservedEvidence[];
  suggestedNextStep: string;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  retrievedChunkCount: number;
  findings: StagedBugFinding[];
  patchProposal: StagedPatchProposal | null;
  stageTraces: StagedStageTrace[];
  llmCalled: boolean;
}

class StageTimeoutError extends Error {
  constructor(stageName: MultiAgentStageName, timeoutMs: number) {
    super(`Multi-agent stage "${stageName}" exceeded ${timeoutMs}ms timeout`);
    this.name = 'StageTimeoutError';
  }
}

function deepRedactTraceValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return redactString(redactSensitiveContent(value));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactTraceValue(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    result[k] = deepRedactTraceValue(v, seen);
  }
  return result;
}

export function redactStageSummaryRecord(record: Record<string, unknown>): Record<string, unknown> {
  const firstPass = redactValue(record) as Record<string, unknown>;
  return deepRedactTraceValue(firstPass) as Record<string, unknown>;
}

function redactWarnings(warnings: readonly string[]): string[] {
  return warnings
    .map((warning) => redactString(redactSensitiveContent(warning)).trim().slice(0, 1000))
    .filter((warning) => warning.length > 0);
}

async function runWithStageTimeout<T>(
  stageName: MultiAgentStageName,
  timeoutMs: number,
  parentAbortSignal: AbortSignal | undefined,
  fn: (stageSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentAbortSignal?.aborted) {
    throw parentAbortSignal.reason instanceof Error
      ? parentAbortSignal.reason
      : new JobTimeoutError('Job execution exceeded configured timeout');
  }

  const boundedTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  const stageController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;

  try {
    const abortOrTimeoutPromise = new Promise<never>((_resolve, reject) => {
      onParentAbort = () => {
        const parentReason =
          parentAbortSignal?.reason instanceof Error
            ? parentAbortSignal.reason
            : new JobTimeoutError('Job execution exceeded configured timeout');
        stageController.abort(parentReason);
        reject(parentReason);
      };

      if (parentAbortSignal) {
        parentAbortSignal.addEventListener('abort', onParentAbort, { once: true });
      }

      timer = setTimeout(() => {
        const timeoutErr = new StageTimeoutError(stageName, boundedTimeoutMs);
        stageController.abort(timeoutErr);
        reject(timeoutErr);
      }, boundedTimeoutMs);
    });

    return await Promise.race([fn(stageController.signal), abortOrTimeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (parentAbortSignal && onParentAbort) {
      parentAbortSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

function dedupeStrings(values: readonly string[], limit: number, maxLength: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = redactSensitiveContent(raw).trim().slice(0, maxLength);
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(trimmed);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

export function buildDeterministicPlannerOutput(
  bugReport: BugAnalysisContextState['bugReport'],
  parsedDiagnostics: ParsedDiagnosticContext,
): PlannerOutput {
  const focusAreas = dedupeStrings(
    [
      ...parsedDiagnostics.errors.map((err) =>
        err.errorClass ? `${err.errorClass}: ${err.message}` : err.message,
      ),
      ...parsedDiagnostics.filePaths.map((path) => `Inspect ${path}`),
      bugReport.title,
    ],
    8,
    300,
  );
  if (focusAreas.length === 0) {
    focusAreas.push('Analyze reported diagnostic symptoms');
  }

  const searchQueries = dedupeStrings(
    [
      bugReport.title,
      ...parsedDiagnostics.errors.map((err) => `${err.errorClass ?? ''} ${err.message}`.trim()),
      ...parsedDiagnostics.filePaths,
      parsedDiagnostics.searchTerms.slice(0, 8).join(' '),
    ],
    6,
    300,
  );
  if (searchQueries.length === 0) {
    searchQueries.push(bugReport.title.slice(0, 300) || 'diagnostic error');
  }

  const candidateFilePaths = dedupeStrings(parsedDiagnostics.filePaths, 20, 500);
  const targetSymbols = dedupeStrings(
    parsedDiagnostics.searchTerms.filter((term) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(term)),
    30,
    200,
  );

  const rationale =
    candidateFilePaths.length > 0
      ? `Targeted retrieval plan derived from ${candidateFilePaths.length} diagnostic file path(s) and ${targetSymbols.length} symbol/error term(s).`
      : `Keyword and diagnostic retrieval plan derived from bug title and ${parsedDiagnostics.errors.length} parsed error signature(s).`;

  return {
    focusAreas,
    searchQueries,
    candidateFilePaths,
    targetSymbols,
    rationale,
  };
}

function resolvePromptTargetRepository(
  initialState: BugAnalysisContextState,
  authorizedRepos: readonly BugAnalysisAuthorizedRepo[],
  retrievedChunks: readonly BugAnalysisCodeChunkRecord[],
): BugPromptTargetRepository | null {
  if (initialState.targetRepository) {
    return {
      repositoryFullName: initialState.targetRepository.fullName,
      branch: initialState.targetRepository.defaultBranch,
      baseCommitSha:
        initialState.targetRepository.lastIndexedCommitSha ??
        initialState.targetRepository.lastKnownCommitSha,
    };
  }

  const distinctRepoIds = new Set(retrievedChunks.map((chunk) => chunk.repositoryId));
  if (distinctRepoIds.size === 1) {
    const singleRepoId = Array.from(distinctRepoIds)[0];
    const matchedRepo = authorizedRepos.find((repo) => repo.id === singleRepoId);
    if (matchedRepo) {
      return {
        repositoryFullName: matchedRepo.fullName,
        branch: matchedRepo.defaultBranch,
        baseCommitSha: matchedRepo.lastIndexedCommitSha ?? matchedRepo.lastKnownCommitSha,
      };
    }
  }

  return null;
}

function resolveSinglePatchTarget(params: {
  initialState: BugAnalysisContextState;
  authorizedRepos: readonly BugAnalysisAuthorizedRepo[];
  retrievedChunks: readonly BugAnalysisCodeChunkRecord[];
  validatedObservedEvidence: readonly BugObservedEvidence[];
  validatedFindings: readonly StagedBugFinding[];
}): {
  resolvedPatchTarget: {
    repositoryId: string;
    repositoryFullName: string;
    baseCommitSha: string;
    targetBranch: string;
  } | null;
  missingCommitSha: boolean;
} {
  const {
    initialState,
    authorizedRepos,
    retrievedChunks,
    validatedObservedEvidence,
    validatedFindings,
  } = params;

  if (initialState.bugReport.repositoryId !== null && initialState.targetRepository) {
    const targetCommitSha =
      initialState.targetRepository.lastIndexedCommitSha ??
      initialState.targetRepository.lastKnownCommitSha;
    if (!targetCommitSha) {
      return { resolvedPatchTarget: null, missingCommitSha: true };
    }
    return {
      resolvedPatchTarget: {
        repositoryId: initialState.targetRepository.id,
        repositoryFullName: initialState.targetRepository.fullName,
        baseCommitSha: targetCommitSha,
        targetBranch: initialState.targetRepository.defaultBranch,
      },
      missingCommitSha: false,
    };
  }

  const distinctRetrievedRepoIds = new Set(retrievedChunks.map((c) => c.repositoryId));
  if (initialState.bugReport.repositoryId === null && distinctRetrievedRepoIds.size === 1) {
    const singleRepoId = Array.from(distinctRetrievedRepoIds)[0];
    const matchedRepo = authorizedRepos.find((repo) => repo.id === singleRepoId);
    if (matchedRepo) {
      const citedRepoNames = new Set<string>();
      for (const evidence of validatedObservedEvidence) {
        if (evidence.citation) {
          citedRepoNames.add(evidence.citation.repository);
        }
      }
      for (const finding of validatedFindings) {
        for (const citation of finding.citations) {
          citedRepoNames.add(citation.repository);
        }
      }

      const allCitationsMatchSingleRepo =
        citedRepoNames.size === 0 ||
        (citedRepoNames.size === 1 && citedRepoNames.has(matchedRepo.fullName));
      const targetCommitSha = matchedRepo.lastIndexedCommitSha ?? matchedRepo.lastKnownCommitSha;

      if (allCitationsMatchSingleRepo && targetCommitSha) {
        return {
          resolvedPatchTarget: {
            repositoryId: matchedRepo.id,
            repositoryFullName: matchedRepo.fullName,
            baseCommitSha: targetCommitSha,
            targetBranch: matchedRepo.defaultBranch,
          },
          missingCommitSha: false,
        };
      }
    }
  }

  return { resolvedPatchTarget: null, missingCommitSha: false };
}

/**
 * Executes the bounded 4-stage multi-agent bug analysis pipeline in strict order:
 * 1. planner -> 2. retriever -> 3. analyst -> 4. reviewer
 * Zero tool/shell/file-write/Local-Agent execution; patches remain PREVIEW + NOT_RUN.
 */
export async function executeMultiAgentBugAnalysisPipeline(
  params: MultiAgentPipelineParams,
): Promise<MultiAgentPipelineResult> {
  const runId = randomUUID();
  const {
    payload,
    initialState,
    parsedDiagnostics,
    budget,
    chatProvider,
    logger,
    abortSignal,
    patchVerificationNotes,
    nowFn,
  } = params;
  const { bugReport } = initialState;

  const stageTraces: StagedStageTrace[] = [];
  let tokensUsed = 0;
  let llmCalled = false;

  const buildZeroContextInsufficientResult = (
    retrieval: PipelineRetrievalResult,
    suggestedNextStep: string,
  ): MultiAgentPipelineResult => {
    const fallbackCommitSha = initialState.targetRepository
      ? (initialState.targetRepository.lastIndexedCommitSha ??
        initialState.targetRepository.lastKnownCommitSha)
      : retrieval.authorizedRepos.length === 1
        ? (retrieval.authorizedRepos[0]!.lastIndexedCommitSha ??
          retrieval.authorizedRepos[0]!.lastKnownCommitSha)
        : null;

    return {
      runId,
      status: 'NEEDS_MORE_CONTEXT',
      severity: bugReport.severity,
      baseCommitSha: fallbackCommitSha,
      observedEvidence: params.buildFallbackObservedEvidence(),
      suggestedNextStep,
      insufficientContext: true,
      staleContextWarning: retrieval.staleContextWarning,
      retrievedChunkCount: retrieval.chunks.length,
      findings: [],
      patchProposal: null,
      stageTraces,
      llmCalled,
    };
  };

  const plannerStartedAt = nowFn().getTime();
  const plannerInput = plannerInputSchema.parse({
    bugReportId: payload.bugReportId,
    title: redactSensitiveContent(bugReport.title).slice(0, 300) || 'Bug Report',
    severity: bugReport.severity,
    hasTargetRepository: initialState.targetRepository !== null,
    parsedErrorClasses: parsedDiagnostics.errors
      .map((err) => err.errorClass)
      .filter((value): value is string => Boolean(value)),
    parsedFilePaths: parsedDiagnostics.filePaths.slice(0, 20),
    parsedSearchTerms: parsedDiagnostics.searchTerms.slice(0, 30),
  });

  const baselinePlan = buildDeterministicPlannerOutput(bugReport, parsedDiagnostics);
  let activePlan: PlannerOutput = baselinePlan;
  let plannerStatus: MultiAgentStageStatus = 'completed';
  let plannerModel: string | null = null;
  let plannerPromptTokens: number | null = null;
  let plannerCompletionTokens: number | null = null;
  const plannerWarnings: string[] = [];

  const precheck = await params.hasAuthorizedChunksPrecheck(bugReport.repositoryId);
  if (precheck.authorizedRepos.length === 0 || !precheck.hasChunks) {
    plannerWarnings.push(
      'No authorized indexed GitHub chunks detected in pre-check; skipped LLM planner call.',
    );
  } else if (budget.maxStages >= 1 && chatProvider) {
    const remainingTokens = budget.maxTokens - tokensUsed;
    if (remainingTokens <= 0) {
      plannerWarnings.push(MULTI_AGENT_TOKEN_BUDGET_WARNING);
    } else {
      const plannerPrompt = buildPlannerPrompt({
        bugReportId: payload.bugReportId,
        title: bugReport.title,
        severity: bugReport.severity,
        description: bugReport.description,
        stackTrace: bugReport.stackTrace,
        logs: bugReport.logs,
        testFailureOutput: bugReport.testFailureOutput,
        metadata: bugReport.metadata,
        parsedDiagnostics,
        targetRepository: resolvePromptTargetRepository(initialState, precheck.authorizedRepos, []),
      });

      try {
        const plannerGen = await runWithStageTimeout(
          'planner',
          budget.stageTimeoutMs,
          abortSignal,
          (stageSignal) =>
            chatProvider.generateStructured({
              systemPrompt: plannerPrompt.systemPrompt,
              userPrompt: plannerPrompt.userPrompt,
              schema: plannerOutputSchema,
              maxTokens: Math.min(1024, remainingTokens),
              temperature: 0,
              signal: stageSignal,
            }),
        );

        llmCalled = true;
        plannerModel = plannerGen.model ?? chatProvider.model;
        plannerPromptTokens = plannerGen.usage?.inputTokens ?? null;
        plannerCompletionTokens = plannerGen.usage?.outputTokens ?? null;
        tokensUsed += (plannerPromptTokens ?? 0) + (plannerCompletionTokens ?? 0);

        const parsedPlan = plannerOutputSchema.safeParse(plannerGen.data);
        if (parsedPlan.success) {
          activePlan = {
            focusAreas: dedupeStrings(parsedPlan.data.focusAreas, 8, 300),
            searchQueries: dedupeStrings(parsedPlan.data.searchQueries, 6, 300),
            candidateFilePaths: dedupeStrings(parsedPlan.data.candidateFilePaths, 20, 500),
            targetSymbols: dedupeStrings(parsedPlan.data.targetSymbols, 30, 200),
            rationale: redactSensitiveContent(parsedPlan.data.rationale).slice(0, 2000),
          };
          if (activePlan.focusAreas.length === 0) {
            activePlan.focusAreas = baselinePlan.focusAreas;
          }
          if (activePlan.searchQueries.length === 0) {
            activePlan.searchQueries = baselinePlan.searchQueries;
          }
        } else {
          plannerWarnings.push(
            'Planner LLM output did not match plannerOutputSchema; fell back to deterministic retrieval plan.',
          );
        }
      } catch (error) {
        if (
          abortSignal?.aborted ||
          error instanceof AiConfigurationError ||
          error instanceof AiRateLimitError ||
          error instanceof JobTimeoutError ||
          (error instanceof AiProviderError && !error.retryable)
        ) {
          if (abortSignal?.aborted && !(error instanceof JobTimeoutError)) {
            throw abortSignal.reason instanceof Error
              ? abortSignal.reason
              : new JobTimeoutError('Job execution exceeded configured timeout');
          }
          throw error;
        }
        if (error instanceof StageTimeoutError) {
          plannerStatus = 'failed';
          plannerWarnings.push(
            'Planner stage exceeded stageTimeoutMs; fell back to deterministic retrieval plan.',
          );
        } else {
          plannerStatus = 'failed';
          const msg = error instanceof Error ? error.message : String(error);
          plannerWarnings.push(
            `Planner LLM call failed (${redactString(msg)}); fell back to deterministic retrieval plan.`,
          );
        }
      }
    }
  }

  stageTraces.push({
    runId,
    stageOrder: 1,
    stageName: 'planner',
    status: plannerStatus,
    model: plannerModel,
    promptTokens: plannerPromptTokens,
    completionTokens: plannerCompletionTokens,
    durationMs: Math.max(0, nowFn().getTime() - plannerStartedAt),
    inputSummary: redactStageSummaryRecord(plannerInput),
    outputSummary: redactStageSummaryRecord(activePlan as unknown as Record<string, unknown>),
    validationWarnings: redactWarnings(plannerWarnings),
  });

  await params.assertSafePoint();

  const retrieverStartedAt = nowFn().getTime();
  const retrieverInput = retrieverInputSchema.parse({
    workspaceId: payload.workspaceId,
    repositoryId: bugReport.repositoryId,
    searchQueries: activePlan.searchQueries.slice(0, 12),
    candidateFilePaths: activePlan.candidateFilePaths.slice(0, 40),
    targetSymbols: activePlan.targetSymbols.slice(0, 50),
    limit: 12,
  });

  if (budget.maxStages < 2) {
    const emptyRetrieval: PipelineRetrievalResult = {
      chunks: [],
      authorizedRepos: precheck.authorizedRepos,
      staleContextWarning: null,
      sources: [],
    };
    stageTraces.push(
      {
        runId,
        stageOrder: 2,
        stageName: 'retriever',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord(retrieverInput),
        outputSummary: redactStageSummaryRecord({
          authorizedRepoCount: precheck.authorizedRepos.length,
          retrievedChunkCount: 0,
          sources: [],
          staleContextWarning: null,
          chunkCitationsPreview: [],
        }),
        validationWarnings: [`Skipped due to AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}`],
      },
      {
        runId,
        stageOrder: 3,
        stageName: 'analyst',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({ bugReportId: payload.bugReportId }),
        outputSummary: redactStageSummaryRecord({ skipped: true }),
        validationWarnings: [`Skipped due to AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}`],
      },
      {
        runId,
        stageOrder: 4,
        stageName: 'reviewer',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({ bugReportId: payload.bugReportId }),
        outputSummary: redactStageSummaryRecord({ skipped: true }),
        validationWarnings: [`Skipped due to AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}`],
      },
    );
    return buildZeroContextInsufficientResult(
      emptyRetrieval,
      `Multi-agent pipeline stopped after stage ${budget.maxStages} (AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}). Increase stage budget to complete full diagnosis.`,
    );
  }

  const retrieval = await params.retrieveAuthorizedChunks(activePlan);
  const retrieverOutput: RetrieverOutput = retrieverOutputSchema.parse({
    authorizedRepoCount: retrieval.authorizedRepos.length,
    retrievedChunkCount: retrieval.chunks.length,
    sources: retrieval.sources,
    staleContextWarning: retrieval.staleContextWarning,
    chunkCitationsPreview: retrieval.chunks.slice(0, 6).map((chunk) => ({
      repository: chunk.repositoryFullName,
      branch: chunk.branch,
      commitSha: chunk.commitSha,
      filePath: chunk.filePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
    })),
  });

  stageTraces.push({
    runId,
    stageOrder: 2,
    stageName: 'retriever',
    status: 'completed',
    model: null,
    promptTokens: null,
    completionTokens: null,
    durationMs: Math.max(0, nowFn().getTime() - retrieverStartedAt),
    inputSummary: redactStageSummaryRecord(retrieverInput),
    outputSummary: redactStageSummaryRecord(retrieverOutput as unknown as Record<string, unknown>),
    validationWarnings: retrieval.staleContextWarning
      ? redactWarnings([retrieval.staleContextWarning])
      : [],
  });

  await params.assertSafePoint();

  if (retrieval.chunks.length === 0) {
    const suggestedNextStep =
      retrieval.authorizedRepos.length === 0
        ? 'Not enough indexed code context: no selected and active GitHub repositories exist in this workspace. Select and index a repository, then re-run analysis.'
        : parsedDiagnostics.filePaths.length > 0
          ? `Not enough indexed code context matched the diagnostics (referenced paths: ${parsedDiagnostics.filePaths.slice(0, 5).join(', ')}). Select and index the relevant repository or sync the latest commit, then re-run analysis.`
          : 'Not enough indexed code context matched the bug report diagnostics. Index the relevant repository or provide stack traces, file paths, or symbol names before re-analyzing.';

    stageTraces.push(
      {
        runId,
        stageOrder: 3,
        stageName: 'analyst',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({
          bugReportId: payload.bugReportId,
          retrievedChunkCount: 0,
        }),
        outputSummary: redactStageSummaryRecord({
          skipped: true,
          reason: 'Zero authorized GitHub code chunks retrieved',
        }),
        validationWarnings: ['Skipped analyst LLM stage because zero code chunks were retrieved.'],
      },
      {
        runId,
        stageOrder: 4,
        stageName: 'reviewer',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({
          bugReportId: payload.bugReportId,
          retrievedChunkCount: 0,
        }),
        outputSummary: redactStageSummaryRecord({
          approvedForPresentation: true,
          downgradedToInsufficientContext: true,
          validCitationCount: 0,
          rejectedCitationCount: 0,
          downgradedHypothesisRanks: [],
          patchRejectedReason: null,
          reviewNotes: [
            'Zero chunks retrieved; committed honest NEEDS_MORE_CONTEXT without LLM calls.',
          ],
        }),
        validationWarnings: ['Skipped reviewer LLM stage because zero code chunks were retrieved.'],
      },
    );

    return buildZeroContextInsufficientResult(retrieval, suggestedNextStep);
  }

  const promptTargetRepo = resolvePromptTargetRepository(
    initialState,
    retrieval.authorizedRepos,
    retrieval.chunks,
  );

  const analystInput = analystInputSchema.parse({
    bugReportId: payload.bugReportId,
    targetRepository: promptTargetRepo
      ? {
          fullName: promptTargetRepo.repositoryFullName,
          branch: promptTargetRepo.branch,
          baseCommitSha: promptTargetRepo.baseCommitSha,
        }
      : null,
    retrievedChunkCount: retrieval.chunks.length,
    planRationale: activePlan.rationale || 'Diagnostic retrieval plan',
  });

  if (budget.maxStages < 3) {
    stageTraces.push(
      {
        runId,
        stageOrder: 3,
        stageName: 'analyst',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord(analystInput),
        outputSummary: redactStageSummaryRecord({ skipped: true }),
        validationWarnings: [`Skipped due to AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}`],
      },
      {
        runId,
        stageOrder: 4,
        stageName: 'reviewer',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({ bugReportId: payload.bugReportId }),
        outputSummary: redactStageSummaryRecord({ skipped: true }),
        validationWarnings: [`Skipped due to AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}`],
      },
    );
    return buildZeroContextInsufficientResult(
      retrieval,
      `Multi-agent pipeline stopped after stage ${budget.maxStages} (AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}). Increase stage budget to run analyst and reviewer.`,
    );
  }

  if (!chatProvider) {
    throw new AiConfigurationError(
      'AI chat provider is not configured for Bug Intelligence analysis',
    );
  }

  const remainingTokensForAnalyst = budget.maxTokens - tokensUsed;
  if (remainingTokensForAnalyst < MIN_STRUCTURED_GENERATION_TOKENS) {
    stageTraces.push(
      {
        runId,
        stageOrder: 3,
        stageName: 'analyst',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord(analystInput),
        outputSummary: redactStageSummaryRecord({ skipped: true }),
        validationWarnings: [MULTI_AGENT_TOKEN_BUDGET_WARNING],
      },
      {
        runId,
        stageOrder: 4,
        stageName: 'reviewer',
        status: 'skipped',
        model: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: 0,
        inputSummary: redactStageSummaryRecord({ bugReportId: payload.bugReportId }),
        outputSummary: redactStageSummaryRecord({
          downgradedToInsufficientContext: true,
          reviewNotes: [MULTI_AGENT_TOKEN_BUDGET_WARNING],
        }),
        validationWarnings: [MULTI_AGENT_TOKEN_BUDGET_WARNING],
      },
    );
    return buildZeroContextInsufficientResult(
      retrieval,
      `${MULTI_AGENT_TOKEN_BUDGET_WARNING} before analyst synthesis. Increase AI_MULTI_AGENT_MAX_TOKENS or narrow diagnostic context.`,
    );
  }

  const analystStartedAt = nowFn().getTime();
  const analystPrompt = buildBugIntelligencePrompt({
    title: bugReport.title,
    severity: bugReport.severity,
    description: bugReport.description,
    stackTrace: bugReport.stackTrace,
    logs: bugReport.logs,
    testFailureOutput: bugReport.testFailureOutput,
    metadata: bugReport.metadata,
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
    targetRepository: promptTargetRepo,
  });

  let analystRawOutput: BugAnalysisAiOutput;
  let analystModel: string | null = null;
  let analystPromptTokens: number | null = null;
  let analystCompletionTokens: number | null = null;

  try {
    const analystGen = await runWithStageTimeout(
      'analyst',
      budget.stageTimeoutMs,
      abortSignal,
      (stageSignal) =>
        chatProvider.generateStructured({
          systemPrompt: analystPrompt.systemPrompt,
          userPrompt: analystPrompt.userPrompt,
          schema: bugAnalysisAiOutputSchema,
          maxTokens: remainingTokensForAnalyst,
          temperature: 0,
          signal: stageSignal,
        }),
    );

    llmCalled = true;
    analystModel = analystGen.model ?? chatProvider.model;
    analystPromptTokens = analystGen.usage?.inputTokens ?? null;
    analystCompletionTokens = analystGen.usage?.outputTokens ?? null;
    tokensUsed += (analystPromptTokens ?? 0) + (analystCompletionTokens ?? 0);

    const parsedAnalyst = bugAnalysisAiOutputSchema.safeParse(analystGen.data);
    if (!parsedAnalyst.success) {
      throw new AiProviderError(
        `Analyst output failed schema validation: ${parsedAnalyst.error.message}`,
        {
          provider: chatProvider.providerName,
          retryable: false,
        },
      );
    }
    analystRawOutput = parsedAnalyst.data;
  } catch (error) {
    if (error instanceof StageTimeoutError) {
      throw new JobTimeoutError(error.message);
    }
    throw error;
  }

  stageTraces.push({
    runId,
    stageOrder: 3,
    stageName: 'analyst',
    status: 'completed',
    model: analystModel,
    promptTokens: analystPromptTokens,
    completionTokens: analystCompletionTokens,
    durationMs: Math.max(0, nowFn().getTime() - analystStartedAt),
    inputSummary: redactStageSummaryRecord(analystInput),
    outputSummary: redactStageSummaryRecord({
      severity: analystRawOutput.severity,
      observedEvidenceCount: analystRawOutput.observedEvidence.length,
      hypothesesCount: analystRawOutput.hypotheses.length,
      insufficientContext: analystRawOutput.insufficientContext,
      hasPatchPreview: Boolean(analystRawOutput.patchPreview),
    }),
    validationWarnings: [],
  });

  await params.assertSafePoint();

  const reviewerStartedAt = nowFn().getTime();
  const retrievedChunkRefs: RetrievedChunkReference[] = retrieval.chunks.map((chunk) => ({
    repositoryFullName: chunk.repositoryFullName,
    branch: chunk.branch,
    commitSha: chunk.commitSha,
    filePath: chunk.filePath,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    content: chunk.content,
  }));

  const reviewerWarnings: string[] = [];
  let validCitationCount = 0;
  let rejectedCitationCount = 0;

  const validatedObservedEvidence: BugObservedEvidence[] = [];
  for (const item of analystRawOutput.observedEvidence) {
    const safeSummary = redactSensitiveContent(item.summary);
    let safeExcerpt = redactSensitiveContent(item.excerpt);
    if (item.citation) {
      const citationForValidation =
        item.kind === 'code_excerpt' && item.citation.excerpt === undefined
          ? { ...item.citation, excerpt: item.excerpt }
          : item.citation;
      const citationCheck = validateCitations([citationForValidation], retrievedChunkRefs);
      const validCitation = citationCheck.validCitations[0];
      if (validCitation) {
        if (item.kind === 'code_excerpt') {
          if (item.citation.excerpt !== undefined && item.citation.excerpt !== item.excerpt) {
            const excerptCheck = validateCitations(
              [{ ...item.citation, excerpt: item.excerpt }],
              retrievedChunkRefs,
            );
            safeExcerpt =
              excerptCheck.validCitations[0]?.excerpt ?? validCitation.excerpt ?? safeExcerpt;
          } else {
            safeExcerpt = validCitation.excerpt ?? safeExcerpt;
          }
        }
        validCitationCount += 1;
        validatedObservedEvidence.push({
          kind: item.kind,
          summary: safeSummary,
          excerpt: safeExcerpt,
          citation: validCitation,
        });
        continue;
      }

      rejectedCitationCount += 1;
      if (item.kind === 'code_excerpt') {
        reviewerWarnings.push(
          'Dropped observedEvidence code_excerpt item with ungrounded or fabricated citation.',
        );
        continue;
      }
      reviewerWarnings.push(`Stripped invalid citation from observedEvidence ${item.kind} item.`);
    } else if (item.kind === 'code_excerpt') {
      rejectedCitationCount += 1;
      reviewerWarnings.push('Dropped observedEvidence code_excerpt item missing code citation.');
      continue;
    }

    validatedObservedEvidence.push({
      kind: item.kind,
      summary: safeSummary,
      excerpt: safeExcerpt,
    });
  }

  const downgradedHypothesisRanks: number[] = [];
  const sortedHypotheses = [...analystRawOutput.hypotheses].sort((a, b) => a.rank - b.rank);
  const validatedFindings: StagedBugFinding[] = sortedHypotheses.map((hypothesis, index) => {
    const rank =
      Number.isInteger(hypothesis.rank) && hypothesis.rank >= 1 ? hypothesis.rank : index + 1;
    const citationCheck = validateCitations(hypothesis.citations, retrievedChunkRefs);
    validCitationCount += citationCheck.validCitations.length;
    rejectedCitationCount += citationCheck.invalidCount;

    let confidence = Math.max(0, Math.min(1, hypothesis.confidence));
    if (citationCheck.validCitations.length === 0) {
      confidence = Math.min(confidence, 0.35);
      downgradedHypothesisRanks.push(rank);
      reviewerWarnings.push(
        `Hypothesis #${rank} downgraded (confidence capped at 0.35): no valid code citations.`,
      );
    }

    return {
      rank,
      title: redactSensitiveContent(hypothesis.title),
      hypothesis: redactSensitiveContent(hypothesis.hypothesis),
      confidence,
      supportingEvidence: hypothesis.supportingEvidence.map((item) => redactSensitiveContent(item)),
      contradictingEvidence: hypothesis.contradictingEvidence.map((item) =>
        redactSensitiveContent(item),
      ),
      verificationStep: redactSensitiveContent(hypothesis.verificationStep),
      citations: citationCheck.validCitations,
    };
  });

  const hasValidCodeCitation =
    validatedObservedEvidence.some((item) => item.citation !== undefined) ||
    validatedFindings.some((finding) => finding.citations.length > 0);

  let finalInsufficientContext = analystRawOutput.insufficientContext;
  if (!finalInsufficientContext && !hasValidCodeCitation) {
    finalInsufficientContext = true;
    reviewerWarnings.push(
      'Downgraded to NEEDS_MORE_CONTEXT: zero valid code citations across evidence and hypotheses.',
    );
  }

  const { resolvedPatchTarget, missingCommitSha } = resolveSinglePatchTarget({
    initialState,
    authorizedRepos: retrieval.authorizedRepos,
    retrievedChunks: retrieval.chunks,
    validatedObservedEvidence,
    validatedFindings,
  });

  if (missingCommitSha) {
    finalInsufficientContext = true;
    reviewerWarnings.push(
      'Downgraded to NEEDS_MORE_CONTEXT: target repository has no indexed or known commit SHA.',
    );
  }

  let safeSuggestedNextStep = redactSensitiveContent(analystRawOutput.suggestedNextStep);
  let stagedPatch: StagedPatchProposal | null = null;
  let patchRejectedReason: string | null = null;

  if (analystRawOutput.patchPreview) {
    if (finalInsufficientContext) {
      patchRejectedReason = 'Insufficient grounded context for patch preview';
      reviewerWarnings.push(
        'Patch preview omitted because analysis was downgraded to insufficient context.',
      );
    } else if (!resolvedPatchTarget) {
      patchRejectedReason = 'No single unambiguous authorized target repository with baseCommitSha';
      reviewerWarnings.push(
        'Patch preview omitted because target repository or base commit SHA is ambiguous/unavailable.',
      );
    } else {
      const diffCheck = validateUnifiedDiff(analystRawOutput.patchPreview.unifiedDiff);
      const redactedDiffCheck = diffCheck.valid
        ? redactUnifiedDiffSafely(diffCheck.normalizedDiff)
        : diffCheck;
      if (redactedDiffCheck.valid && redactedDiffCheck.affectedFiles.length > 0) {
        stagedPatch = {
          repositoryId: resolvedPatchTarget.repositoryId,
          baseCommitSha: resolvedPatchTarget.baseCommitSha,
          targetBranch: resolvedPatchTarget.targetBranch,
          title: redactSensitiveContent(analystRawOutput.patchPreview.title),
          summary: redactSensitiveContent(analystRawOutput.patchPreview.summary),
          unifiedDiff: redactedDiffCheck.normalizedDiff,
          affectedFiles: redactedDiffCheck.affectedFiles,
          verificationNotes: patchVerificationNotes,
        };
      } else {
        const reason = redactedDiffCheck.valid
          ? 'Diff affected zero repository files'
          : redactedDiffCheck.reason;
        patchRejectedReason = reason;
        logger?.warn(
          {
            workspaceId: payload.workspaceId,
            bugReportId: payload.bugReportId,
            reason,
          },
          'Rejected unsafe AI patch preview unifiedDiff',
        );
        safeSuggestedNextStep = `${safeSuggestedNextStep}\n\n[Patch preview omitted: generated diff failed safety validation (${reason}).]`;
        reviewerWarnings.push(`Patch preview rejected: ${reason}`);
      }
    }
  }

  const reportBaseCommitSha =
    resolvedPatchTarget?.baseCommitSha ??
    initialState.targetRepository?.lastIndexedCommitSha ??
    initialState.targetRepository?.lastKnownCommitSha ??
    null;

  const reviewerInput = reviewerInputSchema.parse({
    bugReportId: payload.bugReportId,
    baseCommitSha: reportBaseCommitSha,
    candidateEvidenceCount: validatedObservedEvidence.length,
    candidateHypothesisCount: validatedFindings.length,
    hasPatchPreview: Boolean(analystRawOutput.patchPreview),
  });

  const programmaticDowngraded =
    downgradedHypothesisRanks.length > 0 ||
    rejectedCitationCount > 0 ||
    patchRejectedReason !== null ||
    (finalInsufficientContext && !analystRawOutput.insufficientContext);

  const baselineReviewerOutput: ReviewerOutput = {
    approvedForPresentation: !finalInsufficientContext && validCitationCount > 0,
    downgradedToInsufficientContext: finalInsufficientContext,
    validCitationCount,
    rejectedCitationCount,
    downgradedHypothesisRanks,
    patchRejectedReason,
    reviewNotes:
      reviewerWarnings.length > 0
        ? [...reviewerWarnings]
        : ['Programmatic citation and diff validation passed.'],
  };

  let finalReviewerOutput: ReviewerOutput = baselineReviewerOutput;
  let reviewerStatus: MultiAgentStageStatus = programmaticDowngraded ? 'downgraded' : 'completed';
  let reviewerModel: string | null = null;
  let reviewerPromptTokens: number | null = null;
  let reviewerCompletionTokens: number | null = null;

  if (budget.maxStages < 4) {
    if (!programmaticDowngraded) {
      reviewerStatus = 'skipped';
    }
    reviewerWarnings.push(
      `Optional LLM reviewer pass skipped (AI_MULTI_AGENT_MAX_STAGES=${budget.maxStages}); programmatic verification enforced.`,
    );
  } else {
    const remainingTokensForReviewer = budget.maxTokens - tokensUsed;
    if (remainingTokensForReviewer <= 0) {
      reviewerWarnings.push(MULTI_AGENT_TOKEN_BUDGET_WARNING);
      finalReviewerOutput = {
        ...baselineReviewerOutput,
        reviewNotes: [...baselineReviewerOutput.reviewNotes, MULTI_AGENT_TOKEN_BUDGET_WARNING],
      };
    } else {
      const reviewerPrompt = buildReviewerPrompt({
        bugReportId: payload.bugReportId,
        title: bugReport.title,
        baseCommitSha: reportBaseCommitSha,
        analystOutput: analystRawOutput,
        validCitationCount,
        rejectedCitationCount,
        downgradedHypothesisRanks,
        patchRejectedReason,
        chunks: retrieval.chunks.map((chunk) => ({
          repositoryFullName: chunk.repositoryFullName,
          branch: chunk.branch,
          commitSha: chunk.commitSha,
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          content: chunk.content,
        })),
      });

      try {
        const reviewerGen = await runWithStageTimeout(
          'reviewer',
          budget.stageTimeoutMs,
          abortSignal,
          (stageSignal) =>
            chatProvider.generateStructured({
              systemPrompt: reviewerPrompt.systemPrompt,
              userPrompt: reviewerPrompt.userPrompt,
              schema: reviewerOutputSchema,
              maxTokens: Math.min(1024, remainingTokensForReviewer),
              temperature: 0,
              signal: stageSignal,
            }),
        );

        reviewerModel = reviewerGen.model ?? chatProvider.model;
        reviewerPromptTokens = reviewerGen.usage?.inputTokens ?? null;
        reviewerCompletionTokens = reviewerGen.usage?.outputTokens ?? null;
        tokensUsed += (reviewerPromptTokens ?? 0) + (reviewerCompletionTokens ?? 0);

        const parsedReviewer = reviewerOutputSchema.safeParse(reviewerGen.data);
        if (parsedReviewer.success) {
          const llmPatchRejectedReason = parsedReviewer.data.patchRejectedReason?.trim() || null;
          const llmExtraDowngradedRanks = parsedReviewer.data.downgradedHypothesisRanks.filter(
            (rank) => !downgradedHypothesisRanks.includes(rank),
          );
          const mergedDowngradedRanks = Array.from(
            new Set([
              ...downgradedHypothesisRanks,
              ...parsedReviewer.data.downgradedHypothesisRanks,
            ]),
          ).sort((a, b) => a - b);

          if (llmExtraDowngradedRanks.length > 0) {
            const extraRankSet = new Set(llmExtraDowngradedRanks);
            for (const finding of validatedFindings) {
              if (extraRankSet.has(finding.rank)) {
                finding.confidence = Math.min(finding.confidence, 0.35);
              }
            }
            reviewerStatus = 'downgraded';
            reviewerWarnings.push(
              `Reviewer LLM downgraded hypothesis rank(s) [${llmExtraDowngradedRanks.join(', ')}] (confidence capped at 0.35).`,
            );
          }

          const llmRejectedPatch =
            Boolean(llmPatchRejectedReason) ||
            parsedReviewer.data.approvedForPresentation === false;
          if (llmRejectedPatch && stagedPatch) {
            const reason =
              llmPatchRejectedReason ?? 'Reviewer LLM did not approve patch for presentation';
            stagedPatch = null;
            safeSuggestedNextStep = `${safeSuggestedNextStep}\n\n[Patch preview omitted: ${redactSensitiveContent(reason)}.]`;
            reviewerStatus = 'downgraded';
            reviewerWarnings.push(`Reviewer LLM rejected patch preview: ${reason}`);
          } else if (llmPatchRejectedReason && !patchRejectedReason) {
            reviewerStatus = 'downgraded';
            reviewerWarnings.push(`Reviewer LLM noted patch rejection: ${llmPatchRejectedReason}`);
          }

          const mergedInsufficient =
            finalInsufficientContext || parsedReviewer.data.downgradedToInsufficientContext;

          if (mergedInsufficient && !finalInsufficientContext) {
            finalInsufficientContext = true;
            stagedPatch = null;
            reviewerStatus = 'downgraded';
            reviewerWarnings.push('Reviewer LLM stage downgraded analysis to NEEDS_MORE_CONTEXT.');
          }

          finalReviewerOutput = {
            approvedForPresentation:
              baselineReviewerOutput.approvedForPresentation &&
              parsedReviewer.data.approvedForPresentation &&
              !mergedInsufficient,
            downgradedToInsufficientContext: mergedInsufficient,
            validCitationCount,
            rejectedCitationCount,
            downgradedHypothesisRanks: mergedDowngradedRanks,
            patchRejectedReason: patchRejectedReason ?? llmPatchRejectedReason,
            reviewNotes: dedupeStrings(
              [...baselineReviewerOutput.reviewNotes, ...parsedReviewer.data.reviewNotes],
              10,
              1000,
            ),
          };
        } else {
          reviewerWarnings.push(
            'Reviewer LLM output did not match reviewerOutputSchema; programmatic verification enforced.',
          );
        }
      } catch (error) {
        if (
          abortSignal?.aborted ||
          error instanceof AiConfigurationError ||
          error instanceof AiRateLimitError ||
          error instanceof JobTimeoutError ||
          (error instanceof AiProviderError && !error.retryable)
        ) {
          if (abortSignal?.aborted && !(error instanceof JobTimeoutError)) {
            throw abortSignal.reason instanceof Error
              ? abortSignal.reason
              : new JobTimeoutError('Job execution exceeded configured timeout');
          }
          throw error;
        }
        if (error instanceof StageTimeoutError) {
          reviewerWarnings.push(
            'Reviewer LLM stage exceeded stageTimeoutMs; programmatic verification enforced.',
          );
        } else {
          const msg = error instanceof Error ? error.message : String(error);
          reviewerWarnings.push(
            `Reviewer LLM stage failed (${redactString(msg)}); programmatic verification enforced.`,
          );
        }
      }
    }
  }

  stageTraces.push({
    runId,
    stageOrder: 4,
    stageName: 'reviewer',
    status: reviewerStatus,
    model: reviewerModel,
    promptTokens: reviewerPromptTokens,
    completionTokens: reviewerCompletionTokens,
    durationMs: Math.max(0, nowFn().getTime() - reviewerStartedAt),
    inputSummary: redactStageSummaryRecord(reviewerInput),
    outputSummary: redactStageSummaryRecord(
      finalReviewerOutput as unknown as Record<string, unknown>,
    ),
    validationWarnings: redactWarnings(reviewerWarnings),
  });

  const finalStatus: 'ANALYZED' | 'NEEDS_MORE_CONTEXT' = finalInsufficientContext
    ? 'NEEDS_MORE_CONTEXT'
    : 'ANALYZED';

  return {
    runId,
    status: finalStatus,
    severity: analystRawOutput.severity,
    baseCommitSha: reportBaseCommitSha,
    observedEvidence: validatedObservedEvidence,
    suggestedNextStep: safeSuggestedNextStep,
    insufficientContext: finalInsufficientContext,
    staleContextWarning: retrieval.staleContextWarning,
    retrievedChunkCount: retrieval.chunks.length,
    findings: validatedFindings,
    patchProposal: stagedPatch,
    stageTraces,
    llmCalled,
  };
}
