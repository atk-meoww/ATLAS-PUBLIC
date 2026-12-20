import { z } from 'zod';
import type { AiMultiAgentBudgetConfig } from '@atlas/shared-types';

export type AiProviderType = 'openai' | 'openai-compatible' | 'anthropic' | 'gemini';
export type EmbeddingProviderType = 'openai' | 'openai-compatible' | 'gemini';

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_MULTI_AGENT_MAX_STAGES = 4;
const DEFAULT_MULTI_AGENT_MAX_TOKENS = 16_000;
const DEFAULT_MULTI_AGENT_STAGE_TIMEOUT_MS = 20_000;
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

export class AiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiConfigurationError';
  }
}

function emptyStringToUndefined(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

const optionalTrimmedString = z.preprocess(
  emptyStringToUndefined,
  z.string().trim().min(1).optional(),
);

const optionalNormalizedUrl = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .trim()
    .url()
    .transform((url) => url.replace(/\/+$/, ''))
    .optional(),
);

const optionalPositiveInt = z.preprocess(
  emptyStringToUndefined,
  z.coerce.number().int().positive().optional(),
);

const aiSdkEnvSchema = z.object({
  AI_PROVIDER: z.preprocess(
    emptyStringToUndefined,
    z.enum(['openai', 'openai-compatible', 'anthropic', 'gemini']).optional(),
  ),
  AI_API_KEY: optionalTrimmedString,
  AI_MODEL: optionalTrimmedString,
  AI_BASE_URL: optionalNormalizedUrl,
  AI_REQUEST_TIMEOUT_MS: z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().positive().default(DEFAULT_REQUEST_TIMEOUT_MS),
  ),
  EMBEDDING_PROVIDER: z.preprocess(
    emptyStringToUndefined,
    z.enum(['openai', 'openai-compatible', 'gemini']).optional(),
  ),
  EMBEDDING_API_KEY: optionalTrimmedString,
  EMBEDDING_MODEL: optionalTrimmedString,
  EMBEDDING_DIMENSION: optionalPositiveInt,
  EMBEDDING_BASE_URL: optionalNormalizedUrl,
});

export interface AiChatConfig {
  provider?: AiProviderType;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  requestTimeoutMs: number;
}

export interface AiEmbeddingConfig {
  provider?: EmbeddingProviderType;
  apiKey?: string;
  model?: string;
  dimension?: number;
  baseUrl?: string;
}

export interface AiSdkConfig {
  chat: AiChatConfig;
  embedding: AiEmbeddingConfig;
  requestTimeoutMs: number;
}

export interface ResolvedAiChatConfig {
  provider: AiProviderType;
  apiKey: string;
  model: string;
  baseUrl: string;
  requestTimeoutMs: number;
}

export interface ResolvedEmbeddingConfig {
  provider: EmbeddingProviderType;
  apiKey: string;
  model: string;
  dimension?: number;
  baseUrl: string;
  requestTimeoutMs: number;
}

/**
 * Parses optional AI chat and embedding configuration from environment variables.
 * Never throws when credentials are absent so services can boot cleanly in offline/test modes.
 */
export function loadAiSdkConfig(
  env: Record<string, string | undefined> = process.env,
): AiSdkConfig {
  const parsed = aiSdkEnvSchema.parse(env);

  return {
    chat: {
      provider: parsed.AI_PROVIDER,
      apiKey: parsed.AI_API_KEY,
      model: parsed.AI_MODEL,
      baseUrl: parsed.AI_BASE_URL,
      requestTimeoutMs: parsed.AI_REQUEST_TIMEOUT_MS,
    },
    embedding: {
      provider: parsed.EMBEDDING_PROVIDER,
      apiKey: parsed.EMBEDDING_API_KEY,
      model: parsed.EMBEDDING_MODEL,
      dimension: parsed.EMBEDDING_DIMENSION,
      baseUrl: parsed.EMBEDDING_BASE_URL,
    },
    requestTimeoutMs: parsed.AI_REQUEST_TIMEOUT_MS,
  };
}

/**
 * Validates that chat LLM credentials and model configuration are present before issuing API requests.
 */
export function requireAiChatConfig(config: AiSdkConfig): ResolvedAiChatConfig {
  const { provider, apiKey, model, baseUrl, requestTimeoutMs } = config.chat;

  if (!provider) {
    throw new AiConfigurationError('AI_PROVIDER is not configured');
  }
  if (!apiKey) {
    throw new AiConfigurationError('AI_API_KEY is not configured');
  }
  if (!model) {
    throw new AiConfigurationError('AI_MODEL is not configured');
  }

  let resolvedBaseUrl: string;
  switch (provider) {
    case 'openai':
      resolvedBaseUrl = baseUrl ?? DEFAULT_OPENAI_BASE_URL;
      break;
    case 'openai-compatible':
      if (!baseUrl) {
        throw new AiConfigurationError(
          'AI_BASE_URL is required when AI_PROVIDER is openai-compatible',
        );
      }
      resolvedBaseUrl = baseUrl;
      break;
    case 'anthropic':
      resolvedBaseUrl = baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL;
      break;
    case 'gemini':
      resolvedBaseUrl = baseUrl ?? DEFAULT_GEMINI_BASE_URL;
      break;
  }

  return {
    provider,
    apiKey,
    model,
    baseUrl: resolvedBaseUrl,
    requestTimeoutMs,
  };
}

/**
 * Validates that embedding provider credentials and model configuration are present.
 */
export function requireEmbeddingConfig(config: AiSdkConfig): ResolvedEmbeddingConfig {
  const { provider, model, dimension, baseUrl } = config.embedding;
  const apiKey =
    config.embedding.apiKey ??
    (config.chat.provider && provider && config.chat.provider === provider
      ? config.chat.apiKey
      : undefined);

  if (!provider) {
    throw new AiConfigurationError('EMBEDDING_PROVIDER is not configured');
  }
  if (!apiKey) {
    throw new AiConfigurationError('EMBEDDING_API_KEY is not configured');
  }
  if (!model) {
    throw new AiConfigurationError('EMBEDDING_MODEL is not configured');
  }

  let resolvedBaseUrl: string;
  switch (provider) {
    case 'openai':
      resolvedBaseUrl = baseUrl ?? DEFAULT_OPENAI_BASE_URL;
      break;
    case 'openai-compatible':
      if (!baseUrl) {
        throw new AiConfigurationError(
          'EMBEDDING_BASE_URL is required when EMBEDDING_PROVIDER is openai-compatible',
        );
      }
      resolvedBaseUrl = baseUrl;
      break;
    case 'gemini':
      resolvedBaseUrl = baseUrl ?? DEFAULT_GEMINI_BASE_URL;
      break;
  }

  return {
    provider,
    apiKey,
    model,
    dimension,
    baseUrl: resolvedBaseUrl,
    requestTimeoutMs: config.requestTimeoutMs,
  };
}

const aiMultiAgentEnvSchema = z.object({
  AI_MULTI_AGENT_MAX_STAGES: z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().min(1).max(4).default(DEFAULT_MULTI_AGENT_MAX_STAGES),
  ),
  AI_MULTI_AGENT_MAX_TOKENS: z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().min(500).max(200_000).default(DEFAULT_MULTI_AGENT_MAX_TOKENS),
  ),
  AI_MULTI_AGENT_STAGE_TIMEOUT_MS: z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().min(1000).max(120_000).default(DEFAULT_MULTI_AGENT_STAGE_TIMEOUT_MS),
  ),
});

/**
 * Loads bounded multi-agent pipeline budget and timeout limits from environment variables.
 */
export function loadAiMultiAgentConfig(
  env: Record<string, string | undefined> = process.env,
): AiMultiAgentBudgetConfig {
  const parsed = aiMultiAgentEnvSchema.parse(env);
  return {
    maxStages: parsed.AI_MULTI_AGENT_MAX_STAGES,
    maxTokens: parsed.AI_MULTI_AGENT_MAX_TOKENS,
    stageTimeoutMs: parsed.AI_MULTI_AGENT_STAGE_TIMEOUT_MS,
  };
}
