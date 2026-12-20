import { z } from 'zod';
import type {
  AntigravityHandoffBugContext,
  AntigravityHandoffBundle,
  AntigravityHandoffDocumentRef,
  AntigravityHandoffFileSlice,
  AntigravityHandoffHypothesis,
  HandoffBundleDetail,
  HandoffBundleStatus,
  HandoffBundleSummary,
  HandoffImportReviewSummary,
  ListHandoffBundlesResponse,
} from '@atlas/shared-types';
import {
  bugObservedEvidenceSchema,
  bugReportStatusSchema,
  bugSeveritySchema,
  patchProposalStatusSchema,
  patchVerificationStatusSchema,
} from './bug-intelligence';
import { codeCitationSchema } from './code-intelligence';
import { documentSourceTagSchema } from './drive';
import { validateRelativeRepoPath } from './path-safety';

export const MAX_HANDOFF_DIFF_BYTES = 524288;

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

export const handoffBundleStatusSchema: z.ZodType<HandoffBundleStatus> = z.enum([
  'exported',
  'imported',
  'approved',
  'rejected',
  'stale',
]);

/**
 * Request body schema for exporting an Antigravity context handoff bundle.
 */
export const exportHandoffBundleSchema = z.object({
  taskId: optionalTrimmedString(128),
  projectId: optionalTrimmedString(128),
  repositoryId: z.string().trim().min(1).max(128),
  bugReportId: optionalTrimmedString(128),
  title: z.string().trim().min(1).max(200),
  objective: z.string().trim().min(1).max(4000),
  query: optionalTrimmedString(1000),
  driveItemIds: z.array(z.string().trim().min(1).max(128)).max(10).optional(),
  maxFileSlices: z.coerce.number().int().min(1).max(20).optional(),
});

/**
 * Query parameter schema for listing workspace Antigravity handoff bundles.
 */
export const listHandoffBundlesQuerySchema = z.object({
  repositoryId: optionalTrimmedString(128),
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    handoffBundleStatusSchema.optional(),
  ),
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * Request body schema for importing a diff and report back from Antigravity into ATLAS.
 * Enforces git SHA format, 512 KiB unified diff bound, and relative-repo path safety on reportedFiles.
 */
export const importHandoffResultSchema = z.object({
  baseCommitSha: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{7,64}$/, {
      message: 'baseCommitSha must be a valid git commit SHA (7-64 hex characters)',
    }),
  summary: z.string().trim().min(1).max(4000),
  reportNotes: optionalTrimmedString(20000),
  unifiedDiff: z
    .string()
    .min(1)
    .max(MAX_HANDOFF_DIFF_BYTES)
    .refine((value) => new TextEncoder().encode(value).length <= MAX_HANDOFF_DIFF_BYTES, {
      message: `unifiedDiff exceeds maximum size of ${MAX_HANDOFF_DIFF_BYTES} bytes`,
    }),
  reportedFiles: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .superRefine((filePath, ctx) => {
          const result = validateRelativeRepoPath(filePath);
          if (!result.valid) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: result.reason,
            });
          }
        }),
    )
    .max(200)
    .optional(),
  verificationStatus: patchVerificationStatusSchema
    .default('not_run')
    .describe(
      'Untrusted importer verification claim mapped solely to importerReportedVerification; authoritative verificationStatus remains not_run on import.',
    ),
  verificationNotes: optionalTrimmedString(4000),
});

/**
 * Request body schema for explicitly approving or rejecting an imported handoff diff review.
 */
export const handoffReviewDecisionSchema = z.object({
  comment: optionalTrimmedString(2000),
});

export const antigravityHandoffFileSliceSchema: z.ZodType<AntigravityHandoffFileSlice> = z
  .object({
    filePath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .superRefine((filePath, ctx) => {
        const result = validateRelativeRepoPath(filePath);
        if (!result.valid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: result.reason,
          });
        }
      }),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    contentHash: z.string().min(1).optional(),
    excerpt: z.string(),
  })
  .refine((slice) => slice.endLine >= slice.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine'],
  });

export const antigravityHandoffDocumentRefSchema: z.ZodType<AntigravityHandoffDocumentRef> =
  z.object({
    driveItemId: z.string().min(1),
    title: z.string().min(1),
    mimeType: z.string().min(1),
    sourceTag: documentSourceTagSchema,
    excerpt: z.string(),
  });

export const antigravityHandoffHypothesisSchema: z.ZodType<AntigravityHandoffHypothesis> = z.object(
  {
    rank: z.number().int().min(1),
    title: z.string().min(1),
    hypothesis: z.string().min(1),
    confidence: z.number().min(0).max(1),
    supportingEvidence: z.array(z.string()),
    contradictingEvidence: z.array(z.string()),
    verificationStep: z.string().min(1),
    citations: z.array(codeCitationSchema),
  },
);

export const antigravityHandoffBugContextSchema: z.ZodType<AntigravityHandoffBugContext> = z.object(
  {
    bugReportId: z.string().min(1),
    title: z.string().min(1),
    severity: bugSeveritySchema,
    status: bugReportStatusSchema,
    baseCommitSha: z.string().nullable(),
    insufficientContext: z.boolean(),
    staleContextWarning: z.string().nullable(),
    observedEvidence: z.array(bugObservedEvidenceSchema),
    hypotheses: z.array(antigravityHandoffHypothesisSchema),
    suggestedNextStep: z.string().nullable(),
  },
);

export const antigravityHandoffBundleSchema: z.ZodType<AntigravityHandoffBundle> = z.object({
  bundleVersion: z.literal('1.0'),
  taskId: z.string().min(1),
  workspaceId: z.string().min(1),
  project: z
    .object({
      id: z.string().min(1),
      name: z.string().min(1),
      slug: z.string().min(1),
    })
    .nullable(),
  repository: z.object({
    id: z.string().min(1),
    fullName: z.string().min(1),
    owner: z.string().min(1),
    name: z.string().min(1),
  }),
  branch: z.string().min(1),
  commitSha: z.string().min(1),
  objective: z.string().min(1),
  bugReport: antigravityHandoffBugContextSchema.nullable(),
  relevantFileSlices: z.array(antigravityHandoffFileSliceSchema),
  documentReferences: z.array(antigravityHandoffDocumentRefSchema),
  constraints: z.array(z.string()),
  exportedAt: z.string().min(1),
});

export const handoffBundleSummarySchema: z.ZodType<HandoffBundleSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().nullable(),
  repositoryId: z.string().min(1),
  bugReportId: z.string().nullable(),
  createdByUserId: z.string().min(1),
  bundleVersion: z.string().min(1),
  taskId: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  branch: z.string().min(1),
  baseCommitSha: z.string().min(1),
  constraints: z.array(z.string()),
  status: handoffBundleStatusSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const handoffImportReviewSummarySchema: z.ZodType<HandoffImportReviewSummary> = z.object({
  id: z.string().min(1),
  handoffBundleId: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().min(1),
  importedByUserId: z.string().min(1),
  reportedBaseCommitSha: z.string().min(1),
  currentRepoCommitSha: z.string().nullable(),
  isStaleCommit: z.boolean(),
  summary: z.string().min(1),
  reportNotes: z.string().nullable(),
  unifiedDiff: z.string().min(1),
  affectedFiles: z.array(z.string()),
  status: patchProposalStatusSchema,
  verificationStatus: patchVerificationStatusSchema,
  importerReportedVerification: patchVerificationStatusSchema,
  verificationNotes: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  reviewComment: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const handoffBundleDetailSchema: z.ZodType<HandoffBundleDetail> = z.object({
  bundle: handoffBundleSummarySchema,
  bundleJson: antigravityHandoffBundleSchema,
  bundleMarkdown: z.string(),
  importReviews: z.array(handoffImportReviewSummarySchema),
});

export const listHandoffBundlesResponseSchema: z.ZodType<ListHandoffBundlesResponse> = z.object({
  items: z.array(handoffBundleSummarySchema),
  total: z.number().int().min(0),
});

export type ExportHandoffBundleInput = z.input<typeof exportHandoffBundleSchema>;
export type ListHandoffBundlesQuery = z.infer<typeof listHandoffBundlesQuerySchema>;
export type ImportHandoffResultInput = z.input<typeof importHandoffResultSchema>;
export type HandoffReviewDecisionInput = z.input<typeof handoffReviewDecisionSchema>;
