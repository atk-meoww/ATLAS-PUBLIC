import {
  ConflictException,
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
  buildCodeIntelligencePrompt,
  enforceGroundedCodeAnswer,
  redactSensitiveContent,
  type AiChatProvider,
  type PromptConversationTurn,
} from '@atlas/ai-sdk';
import {
  aiCodeAnswerPayloadSchema,
  type AskCodeQuestionInput,
  type CodeSearchQuery,
  type ConversationDetailResponse,
  type ListConversationsResponse,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type { CodeAskResponse, CodeSearchResponse } from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import {
  CODE_INTELLIGENCE_REPOSITORY_PORT,
  type CodeIntelligenceRepositoryPort,
} from './code-intelligence.repository';
import { AI_CHAT_PROVIDER_PORT, RetrievalService } from './retrieval.service';

const MAX_CONVERSATION_HISTORY_TURNS = 6;

/**
 * Orchestrates grounded Code Intelligence Q&A with structured citation verification,
 * honest insufficient-context fallback, hybrid code search, and workspace-scoped conversations.
 */
@Injectable()
export class CodeIntelligenceService {
  constructor(
    @Inject(CODE_INTELLIGENCE_REPOSITORY_PORT)
    private readonly repository: CodeIntelligenceRepositoryPort,
    @Inject(RetrievalService) private readonly retrievalService: RetrievalService,
    @Inject(AI_CHAT_PROVIDER_PORT) private readonly chatProvider: AiChatProvider,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  async askQuestion(
    workspaceId: string,
    userId: string,
    input: AskCodeQuestionInput,
  ): Promise<CodeAskResponse> {
    let existingConversation: ConversationDetailResponse | null = null;
    if (input.conversationId) {
      existingConversation = await this.repository.getConversation(
        workspaceId,
        input.conversationId,
      );
      if (!existingConversation) {
        throw new NotFoundException('Conversation not found');
      }
      if (
        input.repositoryId &&
        existingConversation.conversation.repositoryId &&
        existingConversation.conversation.repositoryId !== input.repositoryId
      ) {
        throw new ConflictException('Conversation is scoped to a different repository');
      }
    }

    const effectiveRepositoryId =
      input.repositoryId ?? existingConversation?.conversation.repositoryId ?? undefined;

    const retrieval = await this.retrievalService.retrieve(workspaceId, {
      query: input.question,
      repositoryId: effectiveRepositoryId,
      limit: input.limit ?? 8,
    });

    const sanitizedQuestion = redactSensitiveContent(input.question.trim());
    const conversationTitle =
      sanitizedQuestion.length > 80 ? `${sanitizedQuestion.slice(0, 77)}...` : sanitizedQuestion;

    if (retrieval.chunks.length === 0) {
      const conversation = existingConversation
        ? existingConversation.conversation
        : await this.repository.createConversation({
            workspaceId,
            userId,
            repositoryId: effectiveRepositoryId ?? null,
            title: conversationTitle,
          });

      const honestAnswer =
        retrieval.authorizedRepoCount === 0
          ? 'Not enough indexed code context to answer this question. No selected and active GitHub repositories are currently available in this workspace. Select and index a repository first.'
          : 'Not enough indexed code context matched your question. Try indexing the relevant repository or specifying a file path or symbol name.';

      const [, assistantMessage] = await this.repository.appendMessages({
        workspaceId,
        conversationId: conversation.id,
        messages: [
          {
            role: 'user',
            content: sanitizedQuestion,
            citations: [],
            insufficientContext: false,
            staleContextWarning: null,
            model: null,
            indexVersion: this.env.indexVersion,
          },
          {
            role: 'assistant',
            content: honestAnswer,
            citations: [],
            insufficientContext: true,
            staleContextWarning: retrieval.staleContextWarning,
            model: null,
            indexVersion: this.env.indexVersion,
          },
        ],
      });

      if (!assistantMessage) {
        throw new ServiceUnavailableException('Failed to persist Code Intelligence message');
      }

      await this.auditService.record({
        workspaceId,
        actorUserId: userId,
        action: 'code_intelligence.question.answered',
        resourceType: 'conversation',
        resourceId: conversation.id,
        metadata: {
          repositoryId: effectiveRepositoryId ?? null,
          retrievedChunkCount: 0,
          citationCount: 0,
          invalidCitationCount: 0,
          insufficientContext: true,
          model: null,
        },
      });

      return {
        conversation: {
          ...conversation,
          updatedAt: assistantMessage.createdAt,
        },
        message: assistantMessage,
        answer: assistantMessage.content,
        citations: [],
        insufficientContext: true,
        staleContextWarning: retrieval.staleContextWarning,
        retrievedChunkCount: 0,
      };
    }

    const conversationHistory: PromptConversationTurn[] = existingConversation
      ? existingConversation.messages.slice(-MAX_CONVERSATION_HISTORY_TURNS).map((message) => ({
          role: message.role,
          content: message.content,
        }))
      : [];

    const prompt = buildCodeIntelligencePrompt({
      question: input.question,
      chunks: retrieval.chunks.map((chunk) => ({
        repositoryFullName: chunk.repositoryFullName,
        branch: chunk.branch,
        commitSha: chunk.commitSha,
        filePath: chunk.filePath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        content: chunk.content,
      })),
      conversationHistory,
    });

    let generationModel: string;
    let grounded;
    try {
      const generation = await this.chatProvider.generateStructured({
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        schema: aiCodeAnswerPayloadSchema,
        temperature: 0,
      });
      generationModel = generation.model;
      grounded = enforceGroundedCodeAnswer(generation.data, retrieval.chunks);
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
            conversationId: existingConversation?.conversation.id ?? null,
            provider: error.provider,
            statusCode: error.statusCode ?? null,
          },
          'AI provider failed during Code Intelligence Q&A',
        );
        throw new ServiceUnavailableException('AI provider failed to generate a grounded response');
      }
      throw error;
    }

    const safeAnswer = redactSensitiveContent(grounded.answer);
    const safeCitations = grounded.citations.map((citation) => ({
      ...citation,
      ...(citation.excerpt !== undefined
        ? { excerpt: redactSensitiveContent(citation.excerpt) }
        : {}),
    }));

    const conversation = existingConversation
      ? existingConversation.conversation
      : await this.repository.createConversation({
          workspaceId,
          userId,
          repositoryId: effectiveRepositoryId ?? null,
          title: conversationTitle,
        });

    const [, assistantMessage] = await this.repository.appendMessages({
      workspaceId,
      conversationId: conversation.id,
      messages: [
        {
          role: 'user',
          content: sanitizedQuestion,
          citations: [],
          insufficientContext: false,
          staleContextWarning: null,
          model: null,
          indexVersion: this.env.indexVersion,
        },
        {
          role: 'assistant',
          content: safeAnswer,
          citations: safeCitations,
          insufficientContext: grounded.insufficientContext,
          staleContextWarning: retrieval.staleContextWarning,
          model: generationModel,
          indexVersion: this.env.indexVersion,
        },
      ],
    });

    if (!assistantMessage) {
      throw new ServiceUnavailableException('Failed to persist Code Intelligence message');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId: userId,
      action: 'code_intelligence.question.answered',
      resourceType: 'conversation',
      resourceId: conversation.id,
      metadata: {
        repositoryId: effectiveRepositoryId ?? null,
        retrievedChunkCount: retrieval.chunks.length,
        citationCount: safeCitations.length,
        invalidCitationCount: grounded.invalidCitationCount,
        insufficientContext: grounded.insufficientContext,
        model: generationModel,
      },
    });

    return {
      conversation: {
        ...conversation,
        updatedAt: assistantMessage.createdAt,
      },
      message: assistantMessage,
      answer: assistantMessage.content,
      citations: assistantMessage.citations,
      insufficientContext: assistantMessage.insufficientContext,
      staleContextWarning: retrieval.staleContextWarning,
      retrievedChunkCount: retrieval.chunks.length,
    };
  }

  async searchCode(workspaceId: string, query: CodeSearchQuery): Promise<CodeSearchResponse> {
    const result = await this.retrievalService.retrieve(workspaceId, {
      query: query.q,
      repositoryId: query.repositoryId,
      limit: query.limit,
    });

    return {
      query: query.q,
      repositoryId: query.repositoryId ?? null,
      hits: result.hits,
      total: result.hits.length,
      staleContextWarning: result.staleContextWarning,
    };
  }

  listConversations(workspaceId: string): Promise<ListConversationsResponse> {
    return this.repository.listConversations(workspaceId);
  }

  async getConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<ConversationDetailResponse> {
    const detail = await this.repository.getConversation(workspaceId, conversationId);
    if (!detail) {
      throw new NotFoundException('Conversation not found');
    }
    return detail;
  }
}
