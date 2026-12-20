import { z } from 'zod';
import {
  requireAiChatConfig,
  requireEmbeddingConfig,
  type AiSdkConfig,
  type ResolvedAiChatConfig,
  type ResolvedEmbeddingConfig,
} from './config';
import { redactSensitiveContent } from './redaction';

export type FetchLike = typeof fetch;

export interface AiProviderErrorOptions {
  provider: string;
  statusCode?: number;
  retryable: boolean;
  cause?: unknown;
}

export class AiProviderError extends Error {
  readonly provider: string;
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(message: string, options: AiProviderErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AiProviderError';
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
  }
}

export class AiRateLimitError extends AiProviderError {
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: Omit<AiProviderErrorOptions, 'retryable'> & { retryAfterSeconds?: number },
  ) {
    super(message, { ...options, retryable: true });
    this.name = 'AiRateLimitError';
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface AiStructuredGenerationRequest<T> {
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface AiStructuredGenerationResult<T> {
  data: T;
  model: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface AiChatProvider {
  readonly providerName: string;
  readonly model: string;
  generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>>;
}

export interface EmbeddingBatchResult {
  embeddings: number[][];
  model: string;
  dimension: number;
}

export interface EmbeddingProvider {
  readonly providerName: string;
  readonly model: string;
  readonly configuredDimension?: number;
  embedBatch(texts: string[]): Promise<EmbeddingBatchResult>;
}

export interface ProviderFactoryOptions {
  fetchFn?: FetchLike;
}

function sanitizeProviderMessage(message: string, apiKey: string): string {
  let sanitized = message;
  if (apiKey) {
    sanitized = sanitized.split(apiKey).join('[REDACTED]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded && encoded !== apiKey) {
      sanitized = sanitized.split(encoded).join('[REDACTED]');
    }
  }
  sanitized = sanitized
    .replace(/([?&]key=)([^&\s'"`]+)/gi, '$1[REDACTED]')
    .replace(
      /((["']?)x-goog-api-key\2\s*[:=]\s*)(?:(['"])(?:\\.|(?!\3)[^\\\r\n])+\3|([^\s'"`\r\n;,)}]+))/gi,
      (_match, prefix: string, _keyQuote: string, valueQuote?: string) =>
        `${prefix}${valueQuote ?? ''}[REDACTED]${valueQuote ?? ''}`,
    );
  return redactSensitiveContent(sanitized);
}

function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) {
    return undefined;
  }
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    const diffSeconds = Math.ceil((timestamp - Date.now()) / 1000);
    return diffSeconds > 0 ? diffSeconds : undefined;
  }
  return undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function readSafeErrorDetail(response: Response, apiKey: string): Promise<string> {
  try {
    const text = await response.text();
    if (!text) {
      return response.statusText || 'Unknown provider error';
    }
    const truncated = text.length > 400 ? `${text.slice(0, 400)}...` : text;
    return sanitizeProviderMessage(truncated, apiKey);
  } catch {
    return response.statusText || 'Unknown provider error';
  }
}

async function executeJsonFetch(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  providerName: string,
  apiKey: string,
  callerSignal?: AbortSignal,
): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = callerSignal
    ? AbortSignal.any([timeoutSignal, callerSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetchFn(url, {
      ...init,
      signal: effectiveSignal,
    });
  } catch (error) {
    if (callerSignal?.aborted) {
      const reasonDetail =
        callerSignal.reason instanceof Error
          ? callerSignal.reason.message
          : typeof callerSignal.reason === 'string' && callerSignal.reason.length > 0
            ? callerSignal.reason
            : error instanceof Error
              ? error.message
              : 'Request aborted by caller';
      throw new AiProviderError(
        `AI provider (${providerName}) request aborted: ${sanitizeProviderMessage(reasonDetail, apiKey)}`,
        {
          provider: providerName,
          retryable: false,
        },
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new AiProviderError(
      `AI provider (${providerName}) request failed: ${sanitizeProviderMessage(detail, apiKey)}`,
      {
        provider: providerName,
        retryable: true,
      },
    );
  }

  if (!response.ok) {
    const detail = await readSafeErrorDetail(response, apiKey);
    if (response.status === 429) {
      throw new AiRateLimitError(
        `AI provider (${providerName}) rate limited (${response.status}): ${detail}`,
        {
          provider: providerName,
          statusCode: response.status,
          retryAfterSeconds: parseRetryAfterSeconds(response.headers),
        },
      );
    }

    throw new AiProviderError(
      `AI provider (${providerName}) returned HTTP ${response.status}: ${detail}`,
      {
        provider: providerName,
        statusCode: response.status,
        retryable: isRetryableStatus(response.status),
      },
    );
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    throw new AiProviderError(`AI provider (${providerName}) returned invalid JSON body`, {
      provider: providerName,
      statusCode: response.status,
      retryable: false,
    });
  }
}

function extractBalancedJsonCandidates(raw: string): string[] {
  const objectCandidates: string[] = [];
  const arrayCandidates: string[] = [];
  const seen = new Set<string>();

  for (let start = 0; start < raw.length; start += 1) {
    const startChar = raw[start];
    if (startChar !== '{' && startChar !== '[') {
      continue;
    }

    const stack: string[] = [startChar === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;

    for (let i = start + 1; i < raw.length; i += 1) {
      const ch = raw[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) {
        continue;
      }
      if (ch === '{') {
        stack.push('}');
      } else if (ch === '[') {
        stack.push(']');
      } else if (ch === '}' || ch === ']') {
        if (stack[stack.length - 1] !== ch) {
          break;
        }
        stack.pop();
        if (stack.length === 0) {
          const candidate = raw.slice(start, i + 1);
          if (!seen.has(candidate)) {
            seen.add(candidate);
            if (startChar === '{') {
              objectCandidates.push(candidate);
            } else {
              arrayCandidates.push(candidate);
            }
          }
          break;
        }
      }
    }
  }

  return [...objectCandidates, ...arrayCandidates];
}

/**
 * Extracts and validates structured JSON returned by an LLM against a Zod schema.
 */
export function parseStructuredModelOutput<T>(
  rawText: string,
  schema: z.ZodType<T>,
  providerName: string,
  apiKey: string,
): T {
  const trimmed = rawText.trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (value: string) => {
    const normalized = value.trim();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  addCandidate(trimmed);

  for (const fenceMatch of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (fenceMatch[1]) {
      addCandidate(fenceMatch[1]);
    }
  }

  for (const balanced of extractBalancedJsonCandidates(trimmed)) {
    addCandidate(balanced);
  }

  let parsedAnyJson = false;
  let lastValidationIssueSummary: string | null = null;

  for (const candidate of candidates) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(candidate) as unknown;
    } catch {
      continue;
    }

    parsedAnyJson = true;
    const validated = schema.safeParse(parsedJson);
    if (validated.success) {
      return validated.data;
    }

    lastValidationIssueSummary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
  }

  if (!parsedAnyJson) {
    throw new AiProviderError(`AI provider (${providerName}) did not return valid JSON output`, {
      provider: providerName,
      retryable: false,
    });
  }

  throw new AiProviderError(
    `AI provider (${providerName}) JSON failed schema validation: ${sanitizeProviderMessage(lastValidationIssueSummary ?? 'Invalid schema', apiKey)}`,
    {
      provider: providerName,
      retryable: false,
    },
  );
}

function validateEmbeddingVectors(
  embeddings: unknown[],
  expectedCount: number,
  configuredDimension: number | undefined,
  providerName: string,
): { embeddings: number[][]; dimension: number } {
  if (embeddings.length !== expectedCount) {
    throw new AiProviderError(
      `Embedding provider (${providerName}) returned ${embeddings.length} vectors for ${expectedCount} inputs`,
      {
        provider: providerName,
        retryable: false,
      },
    );
  }

  const normalized: number[][] = [];
  let dimension: number | undefined;

  for (const item of embeddings) {
    if (!Array.isArray(item) || item.length === 0) {
      throw new AiProviderError(
        `Embedding provider (${providerName}) returned an empty or non-array embedding vector`,
        {
          provider: providerName,
          retryable: false,
        },
      );
    }

    for (const value of item) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AiProviderError(
          `Embedding provider (${providerName}) returned non-finite vector values`,
          {
            provider: providerName,
            retryable: false,
          },
        );
      }
    }

    if (dimension === undefined) {
      dimension = item.length;
    } else if (item.length !== dimension) {
      throw new AiProviderError(
        `Embedding provider (${providerName}) returned inconsistent vector dimensions (${dimension} vs ${item.length})`,
        {
          provider: providerName,
          retryable: false,
        },
      );
    }

    normalized.push(item as number[]);
  }

  const resolvedDimension = dimension ?? configuredDimension ?? 0;
  if (configuredDimension !== undefined && resolvedDimension !== configuredDimension) {
    throw new AiProviderError(
      `Embedding dimension mismatch for ${providerName}: expected ${configuredDimension}, got ${resolvedDimension}`,
      {
        provider: providerName,
        retryable: false,
      },
    );
  }

  return {
    embeddings: normalized,
    dimension: resolvedDimension,
  };
}

const openAiChatResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
    })
    .optional(),
});

export class OpenAiCompatibleChatProvider implements AiChatProvider {
  readonly providerName: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedAiChatConfig, options: ProviderFactoryOptions = {}) {
    this.providerName = config.provider;
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    const rawBody = await executeJsonFetch(
      this.fetchFn,
      `${this.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: request.systemPrompt },
            { role: 'user', content: request.userPrompt },
          ],
          response_format: { type: 'json_object' },
          temperature: request.temperature ?? 0,
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
        }),
      },
      this.timeoutMs,
      this.providerName,
      this.apiKey,
      request.signal,
    );

    const parsed = openAiChatResponseSchema.safeParse(rawBody);
    const content = parsed.success ? parsed.data.choices[0]?.message.content : undefined;
    if (!parsed.success || !content) {
      throw new AiProviderError(
        `AI provider (${this.providerName}) returned an unexpected chat completion payload`,
        {
          provider: this.providerName,
          retryable: false,
        },
      );
    }

    const data = parseStructuredModelOutput(
      content,
      request.schema,
      this.providerName,
      this.apiKey,
    );

    return {
      data,
      model: parsed.data.model ?? this.model,
      usage: parsed.data.usage
        ? {
            inputTokens: parsed.data.usage.prompt_tokens,
            outputTokens: parsed.data.usage.completion_tokens,
          }
        : undefined,
    };
  }
}

const anthropicChatResponseSchema = z.object({
  model: z.string().optional(),
  content: z
    .array(
      z.object({
        type: z.string(),
        text: z.string().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
    })
    .optional(),
});

export class AnthropicChatProvider implements AiChatProvider {
  readonly providerName = 'anthropic';
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedAiChatConfig, options: ProviderFactoryOptions = {}) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    const endpoint = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`;

    const rawBody = await executeJsonFetch(
      this.fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          system: request.systemPrompt,
          messages: [{ role: 'user', content: request.userPrompt }],
          max_tokens: request.maxTokens ?? 4096,
          temperature: request.temperature ?? 0,
        }),
      },
      this.timeoutMs,
      this.providerName,
      this.apiKey,
      request.signal,
    );

    const parsed = anthropicChatResponseSchema.safeParse(rawBody);
    const textContent = parsed.success
      ? parsed.data.content
          .filter((block) => block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
      : '';

    if (!parsed.success || !textContent) {
      throw new AiProviderError('AI provider (anthropic) returned an unexpected messages payload', {
        provider: this.providerName,
        retryable: false,
      });
    }

    const data = parseStructuredModelOutput(
      textContent,
      request.schema,
      this.providerName,
      this.apiKey,
    );

    return {
      data,
      model: parsed.data.model ?? this.model,
      usage: parsed.data.usage
        ? {
            inputTokens: parsed.data.usage.input_tokens,
            outputTokens: parsed.data.usage.output_tokens,
          }
        : undefined,
    };
  }
}

const geminiChatResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({
          parts: z
            .array(
              z.object({
                text: z.string().optional(),
              }),
            )
            .min(1),
        }),
      }),
    )
    .min(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
    })
    .optional(),
});

export class GeminiChatProvider implements AiChatProvider {
  readonly providerName = 'gemini';
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedAiChatConfig, options: ProviderFactoryOptions = {}) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    const modelName = this.model.replace(/^models\//, '');
    const endpoint = `${this.baseUrl}/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;

    const rawBody = await executeJsonFetch(
      this.fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: request.systemPrompt }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: request.userPrompt }],
            },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: request.temperature ?? 0,
            ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
          },
        }),
      },
      this.timeoutMs,
      this.providerName,
      this.apiKey,
      request.signal,
    );

    const parsed = geminiChatResponseSchema.safeParse(rawBody);
    const textContent = parsed.success
      ? (parsed.data.candidates[0]?.content.parts
          .map((part) => part.text ?? '')
          .join('')
          .trim() ?? '')
      : '';

    if (!parsed.success || !textContent) {
      throw new AiProviderError(
        'AI provider (gemini) returned an unexpected generateContent payload',
        {
          provider: this.providerName,
          retryable: false,
        },
      );
    }

    const data = parseStructuredModelOutput(
      textContent,
      request.schema,
      this.providerName,
      this.apiKey,
    );

    return {
      data,
      model: this.model,
      usage: parsed.data.usageMetadata
        ? {
            inputTokens: parsed.data.usageMetadata.promptTokenCount,
            outputTokens: parsed.data.usageMetadata.candidatesTokenCount,
          }
        : undefined,
    };
  }
}

const openAiEmbeddingResponseSchema = z.object({
  model: z.string().optional(),
  data: z.array(
    z.object({
      index: z.number().int().nonnegative().optional(),
      embedding: z.array(z.number()),
    }),
  ),
});

export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly providerName: string;
  readonly model: string;
  readonly configuredDimension?: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedEmbeddingConfig, options: ProviderFactoryOptions = {}) {
    this.providerName = config.provider;
    this.model = config.model;
    this.configuredDimension = config.dimension;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async embedBatch(texts: string[]): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return {
        embeddings: [],
        model: this.model,
        dimension: this.configuredDimension ?? 0,
      };
    }

    const rawBody = await executeJsonFetch(
      this.fetchFn,
      `${this.baseUrl}/embeddings`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: texts,
        }),
      },
      this.timeoutMs,
      this.providerName,
      this.apiKey,
    );

    const parsed = openAiEmbeddingResponseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AiProviderError(
        `Embedding provider (${this.providerName}) returned an unexpected embeddings payload`,
        {
          provider: this.providerName,
          retryable: false,
        },
      );
    }

    const ordered = [...parsed.data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const validated = validateEmbeddingVectors(
      ordered.map((entry) => entry.embedding),
      texts.length,
      this.configuredDimension,
      this.providerName,
    );

    return {
      embeddings: validated.embeddings,
      model: parsed.data.model ?? this.model,
      dimension: validated.dimension,
    };
  }
}

const geminiEmbeddingResponseSchema = z.object({
  embeddings: z.array(
    z.object({
      values: z.array(z.number()),
    }),
  ),
});

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly providerName = 'gemini';
  readonly model: string;
  readonly configuredDimension?: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedEmbeddingConfig, options: ProviderFactoryOptions = {}) {
    this.model = config.model;
    this.configuredDimension = config.dimension;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async embedBatch(texts: string[]): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return {
        embeddings: [],
        model: this.model,
        dimension: this.configuredDimension ?? 0,
      };
    }

    const modelName = this.model.replace(/^models\//, '');
    const modelPath = `models/${modelName}`;
    const endpoint = `${this.baseUrl}/v1beta/models/${encodeURIComponent(modelName)}:batchEmbedContents`;

    const rawBody = await executeJsonFetch(
      this.fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: modelPath,
            content: {
              parts: [{ text }],
            },
          })),
        }),
      },
      this.timeoutMs,
      this.providerName,
      this.apiKey,
    );

    const parsed = geminiEmbeddingResponseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AiProviderError(
        'Embedding provider (gemini) returned an unexpected batchEmbedContents payload',
        {
          provider: this.providerName,
          retryable: false,
        },
      );
    }

    const validated = validateEmbeddingVectors(
      parsed.data.embeddings.map((entry) => entry.values),
      texts.length,
      this.configuredDimension,
      this.providerName,
    );

    return {
      embeddings: validated.embeddings,
      model: this.model,
      dimension: validated.dimension,
    };
  }
}

/**
 * Instantiates the configured structured-output LLM chat provider from environment configuration.
 */
export function createAiChatProvider(
  config: AiSdkConfig,
  options: ProviderFactoryOptions = {},
): AiChatProvider {
  const resolved = requireAiChatConfig(config);
  switch (resolved.provider) {
    case 'openai':
    case 'openai-compatible':
      return new OpenAiCompatibleChatProvider(resolved, options);
    case 'anthropic':
      return new AnthropicChatProvider(resolved, options);
    case 'gemini':
      return new GeminiChatProvider(resolved, options);
  }
}

/**
 * Instantiates the configured embedding provider from environment configuration.
 */
export function createEmbeddingProvider(
  config: AiSdkConfig,
  options: ProviderFactoryOptions = {},
): EmbeddingProvider {
  const resolved = requireEmbeddingConfig(config);
  switch (resolved.provider) {
    case 'openai':
    case 'openai-compatible':
      return new OpenAiCompatibleEmbeddingProvider(resolved, options);
    case 'gemini':
      return new GeminiEmbeddingProvider(resolved, options);
  }
}
