import { z } from 'zod';
import type {
  AiMultiAgentBudgetConfig,
  ListBugReportTracesResponse,
  PlannerOutput,
  RetrieverOutput,
  ReviewerOutput,
} from '@atlas/shared-types';
import {
  bugAnalysisAiOutputSchema,
  bugAnalysisStageTraceSummarySchema,
  bugSeveritySchema,
  multiAgentStageNameSchema,
  multiAgentStageStatusSchema,
} from './bug-intelligence';
import { codeCitationSchema } from './code-intelligence';

export {
  bugAnalysisStageTraceSummarySchema,
  multiAgentStageNameSchema,
  multiAgentStageStatusSchema,
};

export const aiMultiAgentBudgetConfigSchema: z.ZodType<AiMultiAgentBudgetConfig> = z
  .object({
    maxStages: z.number().int().min(1).max(4),
    maxTokens: z.number().int().min(500).max(200000),
    stageTimeoutMs: z.number().int().min(1000).max(120000),
  })
  .strict();

export const plannerInputSchema = z.object({
  bugReportId: z.string().min(1),
  title: z.string().min(1),
  severity: bugSeveritySchema,
  hasTargetRepository: z.boolean(),
  parsedErrorClasses: z.array(z.string()),
  parsedFilePaths: z.array(z.string()),
  parsedSearchTerms: z.array(z.string()),
});

export const plannerOutputSchema: z.ZodType<PlannerOutput> = z
  .object({
    focusAreas: z.array(z.string().trim().min(1).max(300)).min(1).max(8),
    searchQueries: z.array(z.string().trim().min(1).max(300)).min(1).max(6),
    candidateFilePaths: z.array(z.string().trim().min(1).max(500)).max(20),
    targetSymbols: z.array(z.string().trim().min(1).max(200)).max(30),
    rationale: z.string().trim().min(1).max(2000),
  })
  .strict();

export const retrieverInputSchema = z.object({
  workspaceId: z.string().min(1),
  repositoryId: z.string().min(1).nullable(),
  searchQueries: z.array(z.string().trim().min(1).max(300)).max(12),
  candidateFilePaths: z.array(z.string().trim().min(1).max(500)).max(40),
  targetSymbols: z.array(z.string().trim().min(1).max(200)).max(50),
  limit: z.number().int().min(1).max(50),
});

export const retrieverOutputSchema: z.ZodType<RetrieverOutput> = z
  .object({
    authorizedRepoCount: z.number().int().min(0),
    retrievedChunkCount: z.number().int().min(0),
    sources: z.array(z.enum(['lexical', 'semantic', 'structural'])),
    staleContextWarning: z.string().nullable(),
    chunkCitationsPreview: z.array(codeCitationSchema),
  })
  .strict();

export const analystInputSchema = z.object({
  bugReportId: z.string().min(1),
  targetRepository: z
    .object({
      fullName: z.string().min(1),
      branch: z.string().min(1),
      baseCommitSha: z.string().min(1).nullable(),
    })
    .nullable(),
  retrievedChunkCount: z.number().int().min(0),
  planRationale: z.string().min(1),
});

export const analystOutputSchema = bugAnalysisAiOutputSchema;

export const reviewerInputSchema = z.object({
  bugReportId: z.string().min(1),
  baseCommitSha: z.string().min(1).nullable(),
  candidateEvidenceCount: z.number().int().min(0),
  candidateHypothesisCount: z.number().int().min(0),
  hasPatchPreview: z.boolean(),
});

export const reviewerOutputSchema: z.ZodType<ReviewerOutput> = z
  .object({
    approvedForPresentation: z.boolean(),
    downgradedToInsufficientContext: z.boolean(),
    validCitationCount: z.number().int().min(0),
    rejectedCitationCount: z.number().int().min(0),
    downgradedHypothesisRanks: z.array(z.number().int().min(1)),
    patchRejectedReason: z.string().nullable(),
    reviewNotes: z.array(z.string().trim().min(1).max(1000)),
  })
  .strict();

export const listBugReportTracesResponseSchema: z.ZodType<ListBugReportTracesResponse> = z.object({
  items: z.array(bugAnalysisStageTraceSummarySchema),
  total: z.number().int().min(0),
});

export type PlannerInput = z.infer<typeof plannerInputSchema>;
export type RetrieverInput = z.infer<typeof retrieverInputSchema>;
export type AnalystInput = z.infer<typeof analystInputSchema>;
export type AnalystOutput = z.infer<typeof analystOutputSchema>;
export type ReviewerInput = z.infer<typeof reviewerInputSchema>;
