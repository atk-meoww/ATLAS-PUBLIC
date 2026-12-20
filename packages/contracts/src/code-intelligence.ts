import { z } from 'zod';
import type {
  CodeAskResponse,
  CodeCitation,
  CodeSearchHit,
  CodeSearchResponse,
  ConversationSummary,
  MessageRole,
  MessageSummary,
} from '@atlas/shared-types';

const optionalQueryString = (max: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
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

export const messageRoleSchema: z.ZodType<MessageRole> = z.enum(['user', 'assistant', 'system']);

/**
 * Structured provenance citation referencing a retrieved GitHub repository chunk.
 */
export const codeCitationSchema: z.ZodType<CodeCitation> = z
  .object({
    repository: z.string().trim().min(1).max(255),
    branch: z.string().trim().min(1).max(255),
    commitSha: z.string().trim().min(1).max(64),
    filePath: z.string().trim().min(1).max(1024),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    excerpt: z.string().max(4000).optional(),
  })
  .refine((citation) => citation.endLine >= citation.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine'],
  });

/**
 * API request body schema for asking a grounded Code Intelligence question.
 */
export const askCodeQuestionSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  conversationId: z.string().trim().min(1).max(128).optional(),
  repositoryId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

/**
 * API query parameter schema for hybrid code search within selected workspace repositories.
 */
export const codeSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(500),
  repositoryId: optionalQueryString(128),
  limit: queryIntWithDefault(1, 50, 10),
});

export const codeSearchHitSchema: z.ZodType<CodeSearchHit> = z
  .object({
    chunkId: z.string().min(1),
    repositoryId: z.string().min(1),
    repository: z.string().min(1),
    branch: z.string().min(1),
    commitSha: z.string().min(1),
    filePath: z.string().min(1),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    excerpt: z.string(),
    score: z.number().nonnegative(),
    symbols: z.array(z.string()),
    matchSources: z.array(z.enum(['lexical', 'semantic', 'structural'])).min(1),
  })
  .refine((hit) => hit.endLine >= hit.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine'],
  });

export const codeSearchResponseSchema: z.ZodType<CodeSearchResponse> = z.object({
  query: z.string().min(1),
  repositoryId: z.string().nullable(),
  hits: z.array(codeSearchHitSchema),
  total: z.number().int().min(0),
  staleContextWarning: z.string().nullable(),
});

export const messageSummarySchema: z.ZodType<MessageSummary> = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  workspaceId: z.string().min(1),
  role: messageRoleSchema,
  content: z.string(),
  citations: z.array(codeCitationSchema),
  insufficientContext: z.boolean(),
  staleContextWarning: z.string().nullable(),
  model: z.string().nullable(),
  indexVersion: z.string().nullable(),
  createdAt: z.string().min(1),
});

export const conversationSummarySchema: z.ZodType<ConversationSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  userId: z.string().min(1),
  repositoryId: z.string().nullable(),
  title: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const conversationDetailResponseSchema = z.object({
  conversation: conversationSummarySchema,
  messages: z.array(messageSummarySchema),
});

export const listConversationsResponseSchema = z.object({
  items: z.array(conversationSummarySchema),
  total: z.number().int().min(0),
});

export const codeAskResponseSchema: z.ZodType<CodeAskResponse> = z.object({
  conversation: conversationSummarySchema,
  message: messageSummarySchema,
  answer: z.string().min(1),
  citations: z.array(codeCitationSchema),
  insufficientContext: z.boolean(),
  staleContextWarning: z.string().nullable(),
  retrievedChunkCount: z.number().int().min(0),
});

/**
 * Structured JSON output schema enforced on LLM responses for Code Intelligence Q&A.
 */
export const aiCodeAnswerPayloadSchema = z.object({
  answer: z.string().trim().min(1),
  citations: z.array(codeCitationSchema),
  insufficientContext: z.boolean(),
  missingContextReason: z.string().trim().min(1).max(1000).nullable().optional(),
});

export type AskCodeQuestionInput = z.input<typeof askCodeQuestionSchema>;
export type CodeSearchQuery = z.infer<typeof codeSearchQuerySchema>;
export type ConversationDetailResponse = z.infer<typeof conversationDetailResponseSchema>;
export type ListConversationsResponse = z.infer<typeof listConversationsResponseSchema>;
export type AiCodeAnswerPayload = z.infer<typeof aiCodeAnswerPayloadSchema>;
