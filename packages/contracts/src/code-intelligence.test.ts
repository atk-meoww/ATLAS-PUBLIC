import { describe, expect, it } from 'vitest';
import {
  aiCodeAnswerPayloadSchema,
  askCodeQuestionSchema,
  codeAskResponseSchema,
  codeCitationSchema,
  codeSearchHitSchema,
  codeSearchQuerySchema,
  codeSearchResponseSchema,
  conversationDetailResponseSchema,
  conversationSummarySchema,
  listConversationsResponseSchema,
  messageRoleSchema,
  messageSummarySchema,
} from './index';

describe('code intelligence contracts', () => {
  const sampleCitation = {
    repository: 'acme-org/atlas',
    branch: 'main',
    commitSha: 'abcdef1234567890',
    filePath: 'apps/api/src/auth/auth.service.ts',
    startLine: 10,
    endLine: 42,
    excerpt: 'export class AuthService {}',
  };

  it('validates messageRoleSchema', () => {
    expect(messageRoleSchema.parse('user')).toBe('user');
    expect(messageRoleSchema.parse('assistant')).toBe('assistant');
    expect(messageRoleSchema.parse('system')).toBe('system');
    expect(() => messageRoleSchema.parse('USER')).toThrow();
  });

  it('validates codeCitationSchema including line range ordering', () => {
    expect(codeCitationSchema.parse(sampleCitation)).toEqual(sampleCitation);
    expect(
      codeCitationSchema.parse({
        repository: 'acme-org/atlas',
        branch: 'main',
        commitSha: 'abcdef1',
        filePath: 'src/index.ts',
        startLine: 5,
        endLine: 5,
      }).endLine,
    ).toBe(5);

    expect(() =>
      codeCitationSchema.parse({
        ...sampleCitation,
        startLine: 0,
      }),
    ).toThrow();

    expect(() =>
      codeCitationSchema.parse({
        ...sampleCitation,
        startLine: 25,
        endLine: 10,
      }),
    ).toThrow();

    expect(() =>
      codeCitationSchema.parse({
        ...sampleCitation,
        commitSha: '   ',
      }),
    ).toThrow();
  });

  it('validates askCodeQuestionSchema and codeSearchQuerySchema', () => {
    expect(
      askCodeQuestionSchema.parse({
        question: '  How does session authentication work?  ',
        repositoryId: '  repo_1  ',
        conversationId: '  conv_1  ',
        limit: 6,
      }),
    ).toEqual({
      question: 'How does session authentication work?',
      repositoryId: 'repo_1',
      conversationId: 'conv_1',
      limit: 6,
    });

    expect(() => askCodeQuestionSchema.parse({ question: '   ' })).toThrow();
    expect(() => askCodeQuestionSchema.parse({ question: 'hi', limit: 25 })).toThrow();

    expect(
      codeSearchQuerySchema.parse({
        q: '  AuthService  ',
      }),
    ).toEqual({
      q: 'AuthService',
      limit: 10,
    });

    expect(
      codeSearchQuerySchema.parse({
        q: 'token',
        repositoryId: '',
        limit: '25',
      }),
    ).toEqual({
      q: 'token',
      limit: 25,
    });

    expect(() => codeSearchQuerySchema.parse({ q: '' })).toThrow();
    expect(() => codeSearchQuerySchema.parse({ q: 'token', limit: 51 })).toThrow();
  });

  it('validates search hits, search response, conversations, messages, and ask response', () => {
    const now = '2026-12-18T17:00:00.000Z';

    const hit = codeSearchHitSchema.parse({
      chunkId: 'chunk_1',
      repositoryId: 'repo_1',
      repository: 'acme-org/atlas',
      branch: 'main',
      commitSha: 'abcdef1234567890',
      filePath: 'apps/api/src/auth/auth.service.ts',
      startLine: 10,
      endLine: 42,
      excerpt: 'export class AuthService {}',
      score: 0.032,
      symbols: ['AuthService', 'login'],
      matchSources: ['lexical', 'semantic'],
    });

    expect(
      codeSearchResponseSchema.parse({
        query: 'AuthService',
        repositoryId: null,
        hits: [hit],
        total: 1,
        staleContextWarning: null,
      }).hits,
    ).toHaveLength(1);

    const conversation = conversationSummarySchema.parse({
      id: 'conv_1',
      workspaceId: 'ws_1',
      userId: 'usr_1',
      repositoryId: 'repo_1',
      title: 'How does AuthService work?',
      createdAt: now,
      updatedAt: now,
    });

    const assistantMessage = messageSummarySchema.parse({
      id: 'msg_2',
      conversationId: 'conv_1',
      workspaceId: 'ws_1',
      role: 'assistant',
      content: 'AuthService verifies credentials and creates a hashed session.',
      citations: [sampleCitation],
      insufficientContext: false,
      staleContextWarning: null,
      model: 'gpt-4o-mini',
      indexVersion: 'v1',
      createdAt: now,
    });

    expect(
      listConversationsResponseSchema.parse({
        items: [conversation],
        total: 1,
      }).items,
    ).toHaveLength(1);

    expect(
      conversationDetailResponseSchema.parse({
        conversation,
        messages: [assistantMessage],
      }).messages,
    ).toHaveLength(1);

    expect(
      codeAskResponseSchema.parse({
        conversation,
        message: assistantMessage,
        answer: assistantMessage.content,
        citations: [sampleCitation],
        insufficientContext: false,
        staleContextWarning: null,
        retrievedChunkCount: 3,
      }).retrievedChunkCount,
    ).toBe(3);
  });

  it('validates aiCodeAnswerPayloadSchema for structured LLM output', () => {
    expect(
      aiCodeAnswerPayloadSchema.parse({
        answer: 'Based on the indexed code, sessions are stored as SHA-256 hashes.',
        citations: [sampleCitation],
        insufficientContext: false,
      }).citations,
    ).toHaveLength(1);

    expect(
      aiCodeAnswerPayloadSchema.parse({
        answer: 'Not enough indexed code context to answer this question.',
        citations: [],
        insufficientContext: true,
        missingContextReason: 'No indexed files cover billing webhooks.',
      }).insufficientContext,
    ).toBe(true);

    expect(() =>
      aiCodeAnswerPayloadSchema.parse({
        answer: '',
        citations: [],
        insufficientContext: true,
      }),
    ).toThrow();
  });
});
