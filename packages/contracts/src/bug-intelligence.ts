import { z } from 'zod';
import type {
  AnalyzeBugReportResponse,
  BugAnalysisStageTraceSummary,
  BugFindingSummary,
  BugObservedEvidence,
  BugObservedEvidenceKind,
  BugReportDetail,
  BugReportStatus,
  BugReportSummary,
  BugSeverity,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PatchProposalStatus,
  PatchProposalSummary,
  PatchVerificationStatus,
  RegeneratePatchResponse,
} from '@atlas/shared-types';
import { codeCitationSchema } from './code-intelligence';
import { indexingJobSummarySchema } from './jobs';

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (value) =>
      value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
    z.string().trim().min(1).max(max).optional(),
  );

const queryIntWithDefault = (min: number, max: number | undefined, defaultValue: number) => {
  const base =
    max !== undefined
      ? z.coerce.number().int().min(min).max(max)
      : z.coerce.number().int().min(min);
  return z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    base.default(defaultValue),
  );
};

export const bugSeveritySchema: z.ZodType<BugSeverity> = z.enum([
  'critical',
  'high',
  'medium',
  'low',
]);

export const bugReportStatusSchema: z.ZodType<BugReportStatus> = z.enum([
  'open',
  'analyzing',
  'analyzed',
  'needs_more_context',
  'failed',
  'resolved',
]);

export const patchProposalStatusSchema: z.ZodType<PatchProposalStatus> = z.enum([
  'preview',
  'approved',
  'rejected',
  'stale',
]);

export const patchVerificationStatusSchema: z.ZodType<PatchVerificationStatus> = z.enum([
  'not_run',
  'passed',
  'failed',
]);

export const bugObservedEvidenceKindSchema: z.ZodType<BugObservedEvidenceKind> = z.enum([
  'log',
  'stack_frame',
  'test_output',
  'code_excerpt',
]);

/**
 * API request body schema for submitting diagnostic context to create a bug report.
 * Requires at least one diagnostic signal (description, stackTrace, logs, or testFailureOutput).
 */
export const createBugReportSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    repositoryId: optionalTrimmedString(128),
    severity: bugSeveritySchema.default('medium'),
    description: optionalTrimmedString(5000),
    stackTrace: optionalTrimmedString(50000),
    logs: optionalTrimmedString(100000),
    testFailureOutput: optionalTrimmedString(50000),
    metadata: z.record(z.unknown()).optional(),
  })
  .refine(
    (data) => Boolean(data.description || data.stackTrace || data.logs || data.testFailureOutput),
    {
      message:
        'At least one diagnostic signal (description, stackTrace, logs, or testFailureOutput) is required',
    },
  );

/**
 * API query parameter schema for listing workspace bug reports.
 */
export const listBugReportsQuerySchema = z.object({
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    bugReportStatusSchema.optional(),
  ),
  severity: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    bugSeveritySchema.optional(),
  ),
  repositoryId: optionalTrimmedString(128),
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * Directly observed diagnostic evidence item, optionally cited to a retrieved GitHub code chunk.
 */
export const bugObservedEvidenceSchema: z.ZodType<BugObservedEvidence> = z.object({
  kind: bugObservedEvidenceKindSchema,
  summary: z.string().trim().min(1).max(1000),
  excerpt: z.string().trim().min(1).max(4000),
  citation: codeCitationSchema.optional(),
});

/**
 * Ranked hypothesis schema separating hypotheses and confidence from confirmed facts.
 */
export const bugHypothesisSchema = z.object({
  rank: z.number().int().min(1).max(20),
  title: z.string().trim().min(1).max(240),
  hypothesis: z.string().trim().min(1).max(4000),
  confidence: z.number().min(0).max(1),
  supportingEvidence: z.array(z.string().trim().min(1).max(1000)),
  contradictingEvidence: z.array(z.string().trim().min(1).max(1000)),
  verificationStep: z.string().trim().min(1).max(2000),
  citations: z.array(codeCitationSchema),
});

/**
 * Request body schema for explicitly approving or rejecting a patch preview.
 */
export const patchReviewDecisionSchema = z.object({
  comment: optionalTrimmedString(2000),
});

/**
 * Structured unified diff preview emitted by Bug Intelligence AI analysis (never auto-applied).
 */
export const bugAnalysisPatchPreviewSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    summary: z.string().trim().min(1).max(4000),
    unifiedDiff: z.string().min(1).max(100000),
    affectedFiles: z.array(z.string().trim().min(1).max(1024)),
  })
  .strict();

/**
 * Strict structured LLM output schema separating observed evidence, ranked hypotheses,
 * suggested next step, insufficient-context state, and optional patch preview.
 */
export const bugAnalysisAiOutputSchema = z
  .object({
    severity: bugSeveritySchema,
    observedEvidence: z.array(bugObservedEvidenceSchema),
    hypotheses: z.array(bugHypothesisSchema),
    suggestedNextStep: z.string().trim().min(1).max(4000),
    insufficientContext: z.boolean(),
    patchPreview: bugAnalysisPatchPreviewSchema.nullable().optional(),
  })
  .strict();

export const bugFindingSummarySchema: z.ZodType<BugFindingSummary> = z.object({
  id: z.string().min(1),
  bugReportId: z.string().min(1),
  workspaceId: z.string().min(1),
  rank: z.number().int().min(1),
  title: z.string().min(1),
  hypothesis: z.string().min(1),
  confidence: z.number().min(0).max(1),
  supportingEvidence: z.array(z.string()),
  contradictingEvidence: z.array(z.string()),
  verificationStep: z.string().min(1),
  citations: z.array(codeCitationSchema),
  createdAt: z.string().min(1),
});

export const patchProposalSummarySchema: z.ZodType<PatchProposalSummary> = z.object({
  id: z.string().min(1),
  bugReportId: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().min(1),
  baseCommitSha: z.string().min(1),
  targetBranch: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  unifiedDiff: z.string().min(1),
  affectedFiles: z.array(z.string()),
  status: patchProposalStatusSchema,
  verificationStatus: patchVerificationStatusSchema,
  verificationNotes: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  reviewComment: z.string().nullable(),
  supersededById: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const bugReportSummarySchema: z.ZodType<BugReportSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().nullable(),
  createdByUserId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullable(),
  stackTrace: z.string().nullable(),
  logs: z.string().nullable(),
  testFailureOutput: z.string().nullable(),
  metadata: z.record(z.unknown()).nullable(),
  severity: bugSeveritySchema,
  status: bugReportStatusSchema,
  baseCommitSha: z.string().nullable(),
  observedEvidence: z.array(bugObservedEvidenceSchema),
  suggestedNextStep: z.string().nullable(),
  insufficientContext: z.boolean(),
  staleContextWarning: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const multiAgentStageNameSchema: z.ZodType<MultiAgentStageName> = z.enum([
  'planner',
  'retriever',
  'analyst',
  'reviewer',
]);

export const multiAgentStageStatusSchema: z.ZodType<MultiAgentStageStatus> = z.enum([
  'completed',
  'skipped',
  'failed',
  'downgraded',
]);

export const bugAnalysisStageTraceSummarySchema: z.ZodType<BugAnalysisStageTraceSummary> = z.object(
  {
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    bugReportId: z.string().min(1),
    indexingJobId: z.string().min(1).nullable(),
    runId: z.string().min(1),
    stageOrder: z.number().int().min(1).max(4),
    stageName: multiAgentStageNameSchema,
    status: multiAgentStageStatusSchema,
    model: z.string().nullable(),
    promptTokens: z.number().int().min(0).nullable(),
    completionTokens: z.number().int().min(0).nullable(),
    durationMs: z.number().int().min(0),
    inputSummary: z.record(z.unknown()),
    outputSummary: z.record(z.unknown()),
    validationWarnings: z.array(z.string()),
    createdAt: z.string().min(1),
  },
);

export const bugReportDetailSchema: z.ZodType<BugReportDetail> = z.object({
  report: bugReportSummarySchema,
  findings: z.array(bugFindingSummarySchema),
  patchProposals: z.array(patchProposalSummarySchema),
  latestJob: indexingJobSummarySchema.nullable(),
  stageTraces: z.array(bugAnalysisStageTraceSummarySchema).optional().default([]),
});

export const listBugReportsResponseSchema = z.object({
  items: z.array(bugReportSummarySchema),
  total: z.number().int().min(0),
});

export const analyzeBugReportResponseSchema: z.ZodType<AnalyzeBugReportResponse> = z.object({
  report: bugReportSummarySchema,
  job: indexingJobSummarySchema,
  deduplicated: z.boolean(),
});

export const regeneratePatchResponseSchema: z.ZodType<RegeneratePatchResponse> = z.object({
  patch: patchProposalSummarySchema,
  job: indexingJobSummarySchema,
  deduplicated: z.boolean(),
});

export type CreateBugReportInput = z.input<typeof createBugReportSchema>;
export type ListBugReportsQuery = z.infer<typeof listBugReportsQuerySchema>;
export type BugHypothesis = z.infer<typeof bugHypothesisSchema>;
export type PatchReviewDecisionInput = z.input<typeof patchReviewDecisionSchema>;
export type BugAnalysisPatchPreview = z.infer<typeof bugAnalysisPatchPreviewSchema>;
export type BugAnalysisAiOutput = z.infer<typeof bugAnalysisAiOutputSchema>;
export type ListBugReportsResponse = z.infer<typeof listBugReportsResponseSchema>;
