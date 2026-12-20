import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AiConfigurationError,
  createAiChatProvider,
  createEmbeddingProvider,
  redactSensitiveContent,
  type AiChatProvider,
  type AiStructuredGenerationRequest,
  type AiStructuredGenerationResult,
  type EmbeddingBatchResult,
  type EmbeddingProvider,
} from '@atlas/ai-sdk';
import type { AtlasLogger } from '@atlas/logger';
import type { CodeSearchHit } from '@atlas/shared-types';
import { API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import {
  CODE_INTELLIGENCE_REPOSITORY_PORT,
  type AuthorizedCodeChunkRecord,
  type AuthorizedRepositoryInfo,
  type CodeIntelligenceRepositoryPort,
  type RepositoryAuthorizationContext,
} from './code-intelligence.repository';

export const AI_CHAT_PROVIDER_PORT = Symbol('AI_CHAT_PROVIDER_PORT');
export const EMBEDDING_PROVIDER_PORT = Symbol('EMBEDDING_PROVIDER_PORT');

const RRF_K = 60;
const MAX_LEXICAL_CANDIDATES = 1000;
const MAX_STRUCTURAL_EXPANSION = 5;
const MAX_EXCERPT_LENGTH = 600;
export const MIN_LEXICAL_SCORE = 1.5;
export const MIN_SEMANTIC_SIMILARITY = 0.25;

const STOP_WORDS = new Set([
  'is',
  'in',
  'on',
  'to',
  'of',
  'by',
  'at',
  'or',
  'an',
  'as',
  'be',
  'do',
  'go',
  'it',
  'we',
  'no',
  'so',
  'up',
  'if',
  'my',
  'us',
  'he',
  'me',
  'the',
  'and',
  'for',
  'with',
  'how',
  'does',
  'what',
  'where',
  'when',
  'why',
  'who',
  'which',
  'this',
  'that',
  'these',
  'those',
  'from',
  'into',
  'have',
  'has',
  'had',
  'are',
  'was',
  'were',
  'been',
  'being',
  'can',
  'could',
  'would',
  'should',
  'will',
  'about',
  'there',
  'their',
  'they',
  'them',
  'then',
  'than',
  'just',
  'only',
  'also',
  'some',
  'more',
  'most',
  'other',
  'such',
  'very',
  'much',
  'many',
  'each',
  'every',
  'both',
  'few',
  'all',
  'any',
  'not',
  'but',
  'you',
  'your',
  'our',
  'show',
  'explain',
  'tell',
  'find',
  'give',
]);

/**
 * Lazy environment-backed AiChatProvider so NestJS boots cleanly without AI credentials,
 * and fails closed with AiConfigurationError -> 503 only when chat completion is requested.
 */
export class EnvAiChatProvider implements AiChatProvider {
  private cached?: AiChatProvider;

  constructor(private readonly env: ApiEnvConfig) {}

  get providerName(): string {
    return this.env.ai.chat.provider ?? 'unconfigured';
  }

  get model(): string {
    return this.env.ai.chat.model ?? 'unconfigured';
  }

  generateStructured<T>(
    request: AiStructuredGenerationRequest<T>,
  ): Promise<AiStructuredGenerationResult<T>> {
    if (!this.cached) {
      this.cached = createAiChatProvider(this.env.ai);
    }
    return this.cached.generateStructured(request);
  }
}

/**
 * Lazy environment-backed EmbeddingProvider instantiated only when embedding config is present.
 */
export class EnvEmbeddingProvider implements EmbeddingProvider {
  private cached?: EmbeddingProvider;

  constructor(private readonly env: ApiEnvConfig) {}

  get providerName(): string {
    return this.env.ai.embedding.provider ?? 'unconfigured';
  }

  get model(): string {
    return this.env.ai.embedding.model ?? 'unconfigured';
  }

  get configuredDimension(): number | undefined {
    return this.env.ai.embedding.dimension;
  }

  embedBatch(texts: string[]): Promise<EmbeddingBatchResult> {
    if (!this.cached) {
      this.cached = createEmbeddingProvider(this.env.ai);
    }
    return this.cached.embedBatch(texts);
  }
}

export function createEnvAiChatProvider(env: ApiEnvConfig): AiChatProvider {
  return new EnvAiChatProvider(env);
}

export function createOptionalEnvEmbeddingProvider(
  env: ApiEnvConfig,
): EmbeddingProvider | undefined {
  const { provider, model, apiKey } = env.ai.embedding;
  if (!provider && !model && !apiKey) {
    return undefined;
  }
  return new EnvEmbeddingProvider(env);
}

export interface RetrievedCodeChunk {
  chunkId: string;
  repositoryId: string;
  codeFileId: string;
  repositoryFullName: string;
  branch: string;
  commitSha: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  symbols: string[];
  imports: string[];
  references: string[];
  indexVersion: string;
  score: number;
  matchSources: Array<'lexical' | 'semantic' | 'structural'>;
}

export interface RetrieveCodeContextOptions {
  query: string;
  repositoryId?: string;
  limit?: number;
}

export interface RetrieveCodeContextResult {
  chunks: RetrievedCodeChunk[];
  hits: CodeSearchHit[];
  authorizedRepoCount: number;
  staleContextWarning: string | null;
}

/**
 * Tokenizes a natural-language or code query, splitting camelCase, PascalCase,
 * snake_case, kebab-case, and path delimiters while preserving compound identifiers.
 */
export function tokenizeCodeQuery(query: string): string[] {
  const tokens = new Set<string>();
  const rawMatches = query.match(/[A-Za-z0-9_./-]+/g) ?? [];

  for (const raw of rawMatches) {
    const cleaned = raw.replace(/^[./-]+|[./-]+$/g, '');
    if (!cleaned) {
      continue;
    }

    const segments = cleaned.split(/[./_-]+/).filter(Boolean);
    const lowerFull = cleaned.toLowerCase();
    if (lowerFull.length >= 2 && !STOP_WORDS.has(lowerFull) && !/[./_-]/.test(cleaned)) {
      tokens.add(lowerFull);
    }

    for (const segment of segments) {
      const lowerSegment = segment.toLowerCase();
      if (lowerSegment.length >= 2 && !STOP_WORDS.has(lowerSegment)) {
        tokens.add(lowerSegment);
      }

      const camelParts = segment
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/\s+/);

      for (const part of camelParts) {
        const lowerPart = part.toLowerCase();
        if (lowerPart.length >= 2 && !STOP_WORDS.has(lowerPart)) {
          tokens.add(lowerPart);
        }
      }
    }
  }

  return [...tokens];
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while (count < 20) {
    const found = haystackLower.indexOf(needleLower, index);
    if (found === -1) {
      break;
    }
    count += 1;
    index = found + needleLower.length;
  }
  return count;
}

function countIdentifierSegments(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const text of texts) {
    const rawMatches = text.match(/[A-Za-z0-9_./-]+/g) ?? [];
    for (const raw of rawMatches) {
      const cleaned = raw.replace(/^[./-]+|[./-]+$/g, '');
      if (!cleaned) {
        continue;
      }

      const perMatch = new Set<string>();
      const lowerFull = cleaned.toLowerCase();
      if (lowerFull.length >= 2 && !/[./_-]/.test(cleaned)) {
        perMatch.add(lowerFull);
      }

      const parts = cleaned.split(/[./_-]+/).filter(Boolean);
      for (const part of parts) {
        const lowerPart = part.toLowerCase();
        if (lowerPart.length >= 2) {
          perMatch.add(lowerPart);
        }

        const camelParts = part
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
          .split(/\s+/);

        for (const camelPart of camelParts) {
          const lowerCamel = camelPart.toLowerCase();
          if (lowerCamel.length >= 2) {
            perMatch.add(lowerCamel);
          }
        }
      }

      for (const seg of perMatch) {
        counts.set(seg, (counts.get(seg) ?? 0) + 1);
      }
    }
  }

  return counts;
}

function scoreChunkLexically(chunk: AuthorizedCodeChunkRecord, tokens: readonly string[]): number {
  if (tokens.length === 0) {
    return 0;
  }

  const symbolSegments = countIdentifierSegments(chunk.symbols);
  const refAndImportSegments = countIdentifierSegments([...chunk.imports, ...chunk.references]);
  const filePathSegments = countIdentifierSegments([chunk.filePath]);
  const contentSegments = countIdentifierSegments([chunk.content]);

  const symbolsLower = chunk.symbols.map((s) => s.toLowerCase());
  const refsAndImportsLower = [...chunk.imports, ...chunk.references].map((s) => s.toLowerCase());
  const filePathLower = chunk.filePath.toLowerCase();
  const contentLower = chunk.content.toLowerCase();

  let score = 0;

  for (const token of tokens) {
    const canSubstringMatch = token.length >= 4;

    if (symbolSegments.has(token) || symbolsLower.some((sym) => sym === token)) {
      score += 6;
    } else if (canSubstringMatch && symbolsLower.some((sym) => sym.includes(token))) {
      score += 2.5;
    }

    if (refAndImportSegments.has(token) || refsAndImportsLower.some((ref) => ref === token)) {
      score += 3;
    } else if (canSubstringMatch && refsAndImportsLower.some((ref) => ref.includes(token))) {
      score += 1.25;
    }

    if (filePathSegments.has(token)) {
      score += 4;
    } else if (canSubstringMatch && filePathLower.includes(token)) {
      score += 1.5;
    }

    const segmentTf = contentSegments.get(token) ?? 0;
    if (segmentTf > 0) {
      score += 1 + Math.log1p(segmentTf);
    } else if (canSubstringMatch) {
      const subTf = countOccurrences(contentLower, token);
      if (subTf > 0) {
        score += 0.5 + 0.25 * Math.log1p(subTf);
      }
    }
  }

  return score;
}

function extractImportPathCandidates(imports: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const rawImport of imports) {
    const trimmed = rawImport.trim();
    if (!trimmed) {
      continue;
    }
    const stripped = trimmed
      .replace(/^(\.\.?\/)+/, '')
      .replace(/^@\//, '')
      .replace(/\.(ts|tsx|js|jsx|mts|cts|py|rs|go)$/i, '');
    if (stripped.length >= 2) {
      candidates.add(stripped);
      const segments = stripped.split('/').filter((seg) => seg.length >= 2);
      const last = segments[segments.length - 1];
      if (last) {
        candidates.add(last);
      }
    }
  }
  return [...candidates];
}

function buildExcerpt(redactedContent: string): string {
  const normalized = redactedContent.trim();
  if (normalized.length <= MAX_EXCERPT_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_EXCERPT_LENGTH)}...`;
}

export function buildStaleContextWarning(
  repositories: readonly AuthorizedRepositoryInfo[],
): string | null {
  if (repositories.length === 0) {
    return null;
  }

  const warnings: string[] = [];
  for (const repo of repositories) {
    if (repo.lastIndexedCommitSha === null) {
      warnings.push(
        `${repo.fullName} has not been indexed yet (lastIndexedCommitSha: none, lastKnownCommitSha: ${repo.lastKnownCommitSha ?? 'unknown'})`,
      );
    } else if (
      repo.lastKnownCommitSha !== null &&
      repo.lastIndexedCommitSha !== repo.lastKnownCommitSha
    ) {
      warnings.push(
        `${repo.fullName} index is stale (indexed commit ${repo.lastIndexedCommitSha} vs latest known commit ${repo.lastKnownCommitSha})`,
      );
    }
  }

  if (warnings.length === 0) {
    return null;
  }

  return `Stale index context detected: ${warnings.join('; ')}. Re-sync the repository for up-to-date results.`;
}

interface FusedEntry {
  chunk: AuthorizedCodeChunkRecord;
  score: number;
  sources: Set<'lexical' | 'semantic' | 'structural'>;
}

/**
 * Hybrid Code Intelligence retrieval service combining lexical matching, optional vector semantic
 * similarity, structural import/symbol expansion, Reciprocal Rank Fusion (RRF), secret redaction,
 * and stale-index detection over strictly authorized GitHub code chunks.
 */
@Injectable()
export class RetrievalService {
  constructor(
    @Inject(CODE_INTELLIGENCE_REPOSITORY_PORT)
    private readonly repository: CodeIntelligenceRepositoryPort,
    @Optional()
    @Inject(EMBEDDING_PROVIDER_PORT)
    private readonly embeddingProvider?: EmbeddingProvider,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  private assertRepositoryAuthorized(context: RepositoryAuthorizationContext | null): void {
    if (!context) {
      throw new NotFoundException('GitHub repository not found');
    }
    if (!context.selected) {
      throw new ForbiddenException(
        'Repository must be explicitly selected before querying Code Intelligence',
      );
    }
    if (context.installationStatus !== 'ACTIVE' || context.integrationStatus !== 'ACTIVE') {
      throw new ConflictException(
        'Repository cannot be queried because its GitHub installation or integration is not active',
      );
    }
  }

  async assertOptionalRepositoryAuthorized(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<void> {
    if (!repositoryId) {
      return;
    }
    const context = await this.repository.findRepositoryAuthorizationContext(
      workspaceId,
      repositoryId,
    );
    this.assertRepositoryAuthorized(context);
  }

  async retrieve(
    workspaceId: string,
    options: RetrieveCodeContextOptions,
  ): Promise<RetrieveCodeContextResult> {
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)));

    await this.assertOptionalRepositoryAuthorized(workspaceId, options.repositoryId);

    const authorizedRepos = await this.repository.listAuthorizedRepositories(
      workspaceId,
      options.repositoryId,
    );
    const staleContextWarning = buildStaleContextWarning(authorizedRepos);

    if (authorizedRepos.length === 0) {
      return {
        chunks: [],
        hits: [],
        authorizedRepoCount: 0,
        staleContextWarning,
      };
    }

    const tokens = tokenizeCodeQuery(options.query);
    const authorizedChunks =
      tokens.length > 0
        ? await this.repository.listAuthorizedCodeChunks(workspaceId, {
            repositoryId: options.repositoryId,
            limit: MAX_LEXICAL_CANDIDATES,
            queryTokens: tokens,
          })
        : [];

    const lexicalRanked = authorizedChunks
      .map((chunk) => ({
        chunk,
        lexicalScore: scoreChunkLexically(chunk, tokens),
      }))
      .filter((entry) => entry.lexicalScore >= MIN_LEXICAL_SCORE)
      .sort((a, b) => b.lexicalScore - a.lexicalScore)
      .slice(0, Math.max(limit * 2, 20));

    let semanticRanked: Array<{ chunk: AuthorizedCodeChunkRecord; similarity: number }> = [];
    if (this.embeddingProvider) {
      let embeddingResult: EmbeddingBatchResult | undefined;
      try {
        embeddingResult = await this.embeddingProvider.embedBatch([options.query]);
      } catch (error) {
        if (error instanceof AiConfigurationError) {
          throw new ServiceUnavailableException(error.message);
        }
        this.logger?.warn(
          {
            workspaceId,
            repositoryId: options.repositoryId ?? null,
            err: error instanceof Error ? error.message : String(error),
          },
          'Semantic embedding failed; continuing with lexical and structural retrieval',
        );
      }

      const queryVector = embeddingResult?.embeddings[0];
      if (
        embeddingResult &&
        queryVector &&
        queryVector.length > 0 &&
        embeddingResult.dimension > 0
      ) {
        const semanticMatches = await this.repository.searchSemanticChunks(workspaceId, {
          queryVector,
          embeddingModel: embeddingResult.model,
          embeddingDimension: embeddingResult.dimension,
          repositoryId: options.repositoryId,
          limit: Math.max(limit * 2, 20),
        });
        semanticRanked = semanticMatches
          .filter(
            (match) =>
              Number.isFinite(match.similarity) && match.similarity >= MIN_SEMANTIC_SIMILARITY,
          )
          .sort((a, b) => b.similarity - a.similarity);
      }
    }

    const fusedByRange = new Map<string, FusedEntry>();
    const seenChunkIds = new Set<string>();

    const addRank = (
      chunk: AuthorizedCodeChunkRecord,
      rank: number,
      source: 'lexical' | 'semantic' | 'structural',
    ) => {
      const rangeKey = `${chunk.codeFileId}:${chunk.startLine}:${chunk.endLine}`;
      const existing = fusedByRange.get(rangeKey);
      const increment = 1 / (RRF_K + rank);
      if (existing) {
        existing.score += increment;
        existing.sources.add(source);
      } else {
        fusedByRange.set(rangeKey, {
          chunk,
          score: increment,
          sources: new Set([source]),
        });
      }
      seenChunkIds.add(chunk.id);
    };

    lexicalRanked.forEach((entry, idx) => {
      addRank(entry.chunk, idx + 1, 'lexical');
    });
    semanticRanked.forEach((entry, idx) => {
      addRank(entry.chunk, idx + 1, 'semantic');
    });

    const topSeeds = [...fusedByRange.values()].sort((a, b) => b.score - a.score).slice(0, 5);

    if (topSeeds.length > 0) {
      const repoIds = [...new Set(topSeeds.map((item) => item.chunk.repositoryId))];
      const symbolNames = new Set<string>();
      const filePathCandidates = new Set<string>();

      for (const seed of topSeeds) {
        for (const ref of seed.chunk.references) {
          if (ref.trim().length >= 2) {
            symbolNames.add(ref.trim());
          }
        }
        for (const sym of seed.chunk.symbols) {
          if (sym.trim().length >= 2) {
            symbolNames.add(sym.trim());
          }
        }
        for (const candidate of extractImportPathCandidates(seed.chunk.imports)) {
          filePathCandidates.add(candidate);
        }
      }

      if (symbolNames.size > 0 || filePathCandidates.size > 0) {
        const structuralChunks = await this.repository.findStructuralExpansionChunks(workspaceId, {
          repositoryIds: repoIds,
          excludeChunkIds: [...seenChunkIds],
          symbolNames: [...symbolNames],
          filePathCandidates: [...filePathCandidates],
          limit: MAX_STRUCTURAL_EXPANSION,
        });

        structuralChunks.slice(0, MAX_STRUCTURAL_EXPANSION).forEach((chunk, idx) => {
          addRank(chunk, idx + 1, 'structural');
        });
      }
    }

    const sorted = [...fusedByRange.values()]
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        const pathCmp = a.chunk.filePath.localeCompare(b.chunk.filePath);
        if (pathCmp !== 0) {
          return pathCmp;
        }
        return a.chunk.startLine - b.chunk.startLine;
      })
      .slice(0, limit);

    const chunks: RetrievedCodeChunk[] = [];
    const hits: CodeSearchHit[] = [];

    for (const entry of sorted) {
      const redactedContent = redactSensitiveContent(entry.chunk.content);
      const matchSources = [...entry.sources];
      const roundedScore = Number(entry.score.toFixed(6));

      chunks.push({
        chunkId: entry.chunk.id,
        repositoryId: entry.chunk.repositoryId,
        codeFileId: entry.chunk.codeFileId,
        repositoryFullName: entry.chunk.repositoryFullName,
        branch: entry.chunk.branch,
        commitSha: entry.chunk.commitSha,
        filePath: entry.chunk.filePath,
        startLine: entry.chunk.startLine,
        endLine: entry.chunk.endLine,
        content: redactedContent,
        symbols: entry.chunk.symbols,
        imports: entry.chunk.imports,
        references: entry.chunk.references,
        indexVersion: entry.chunk.indexVersion,
        score: roundedScore,
        matchSources,
      });

      hits.push({
        chunkId: entry.chunk.id,
        repositoryId: entry.chunk.repositoryId,
        repository: entry.chunk.repositoryFullName,
        branch: entry.chunk.branch,
        commitSha: entry.chunk.commitSha,
        filePath: entry.chunk.filePath,
        startLine: entry.chunk.startLine,
        endLine: entry.chunk.endLine,
        excerpt: buildExcerpt(redactedContent),
        score: roundedScore,
        symbols: entry.chunk.symbols,
        matchSources,
      });
    }

    return {
      chunks,
      hits,
      authorizedRepoCount: authorizedRepos.length,
      staleContextWarning,
    };
  }
}
