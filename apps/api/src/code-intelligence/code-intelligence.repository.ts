import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { codeCitationSchema, type ConversationDetailResponse } from '@atlas/contracts';
import {
  computeCosineSimilarity,
  type GithubInstallationStatus,
  type IntegrationStatus,
  type MessageRole as PrismaMessageRole,
  normalizeStringArray,
  type Prisma,
  PrismaClient,
} from '@atlas/database';
import type {
  CodeCitation,
  ConversationSummary,
  MessageRole,
  MessageSummary,
} from '@atlas/shared-types';

export const CODE_INTELLIGENCE_REPOSITORY_PORT = Symbol('CODE_INTELLIGENCE_REPOSITORY_PORT');

const MAX_STRUCTURAL_EXPANSION_CHUNKS = 5;
const DEFAULT_SEMANTIC_MAX_CANDIDATES = 2_000;
const MIN_SEMANTIC_MAX_CANDIDATES = 100;
const MAX_SEMANTIC_MAX_CANDIDATES = 20_000;

export interface RepositoryAuthorizationContext {
  id: string;
  workspaceId: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

export interface AuthorizedRepositoryInfo {
  id: string;
  workspaceId: string;
  fullName: string;
  defaultBranch: string;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
}

export interface AuthorizedCodeChunkRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  codeFileId: string;
  repositoryFullName: string;
  branch: string;
  commitSha: string;
  filePath: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  content: string;
  symbols: string[];
  imports: string[];
  references: string[];
  indexVersion: string;
  embeddingModel: string | null;
  embeddingDimension: number | null;
}

export interface SemanticChunkMatch {
  chunk: AuthorizedCodeChunkRecord;
  similarity: number;
}

export interface SearchSemanticChunksInput {
  queryVector: number[];
  embeddingModel: string;
  embeddingDimension: number;
  repositoryId?: string;
  limit: number;
  maxCandidates?: number;
}

export interface FindStructuralExpansionChunksInput {
  repositoryIds: string[];
  excludeChunkIds: string[];
  symbolNames: string[];
  filePathCandidates: string[];
  limit: number;
}

export interface CreateConversationInput {
  workspaceId: string;
  userId: string;
  repositoryId: string | null;
  title: string;
}

export interface AppendMessageItem {
  role: MessageRole;
  content: string;
  citations: CodeCitation[];
  insufficientContext: boolean;
  staleContextWarning: string | null;
  model: string | null;
  indexVersion: string | null;
}

export interface AppendMessagesInput {
  workspaceId: string;
  conversationId: string;
  messages: AppendMessageItem[];
}

export interface CodeIntelligenceRepositoryPort {
  findRepositoryAuthorizationContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<RepositoryAuthorizationContext | null>;

  listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<AuthorizedRepositoryInfo[]>;

  listAuthorizedCodeChunks(
    workspaceId: string,
    options?: { repositoryId?: string; limit?: number; queryTokens?: readonly string[] },
  ): Promise<AuthorizedCodeChunkRecord[]>;

  searchSemanticChunks(
    workspaceId: string,
    input: SearchSemanticChunksInput,
  ): Promise<SemanticChunkMatch[]>;

  findStructuralExpansionChunks(
    workspaceId: string,
    input: FindStructuralExpansionChunksInput,
  ): Promise<AuthorizedCodeChunkRecord[]>;

  createConversation(input: CreateConversationInput): Promise<ConversationSummary>;

  getConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<ConversationDetailResponse | null>;

  listConversations(workspaceId: string): Promise<{ items: ConversationSummary[]; total: number }>;

  appendMessages(input: AppendMessagesInput): Promise<MessageSummary[]>;
}

export function mapPrismaMessageRole(role: PrismaMessageRole): MessageRole {
  switch (role) {
    case 'USER':
      return 'user';
    case 'ASSISTANT':
      return 'assistant';
    case 'SYSTEM':
      return 'system';
  }
}

export function toPrismaMessageRole(role: MessageRole): PrismaMessageRole {
  switch (role) {
    case 'user':
      return 'USER';
    case 'assistant':
      return 'ASSISTANT';
    case 'system':
      return 'SYSTEM';
  }
}

function normalizeCitations(raw: unknown): CodeCitation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed = codeCitationSchema.array().safeParse(raw);
  return parsed.success ? parsed.data : [];
}

export function toConversationSummary(row: {
  id: string;
  workspaceId: string;
  userId: string;
  repositoryId: string | null;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}): ConversationSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    repositoryId: row.repositoryId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toMessageSummary(row: {
  id: string;
  conversationId: string;
  workspaceId: string;
  role: PrismaMessageRole;
  content: string;
  citations: unknown;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  model: string | null;
  indexVersion: string | null;
  createdAt: Date;
}): MessageSummary {
  return {
    id: row.id,
    conversationId: row.conversationId,
    workspaceId: row.workspaceId,
    role: mapPrismaMessageRole(row.role),
    content: row.content,
    citations: normalizeCitations(row.citations),
    insufficientContext: row.insufficientContext,
    staleContextWarning: row.staleContextWarning,
    model: row.model,
    indexVersion: row.indexVersion,
    createdAt: row.createdAt.toISOString(),
  };
}

function escapeSqliteLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Sanitizes query tokens into a safe SQLite FTS5 MATCH expression.
 * Returns null when no valid alphanumeric/underscore terms remain so MATCH '' is never executed.
 */
export function buildFts5MatchQuery(tokens: readonly string[], maxTerms = 25): string | null {
  const seen = new Set<string>();
  const clauses: string[] = [];

  for (const rawToken of tokens) {
    const trimmed = rawToken.trim();
    if (!trimmed) {
      continue;
    }
    const segments = trimmed.split(/[^A-Za-z0-9_]+/);
    for (const segment of segments) {
      if (!segment || (segment.length < 2 && trimmed !== segment)) {
        continue;
      }
      const lower = segment.toLowerCase();
      if (seen.has(lower)) {
        continue;
      }
      seen.add(lower);
      const quoted = `"${segment}"`;
      clauses.push(segment.length >= 4 ? `${quoted}*` : quoted);
      if (clauses.length >= maxTerms) {
        return clauses.join(' OR ');
      }
    }
  }

  return clauses.length > 0 ? clauses.join(' OR ') : null;
}

function toAuthorizedChunkRecord(row: {
  id: string;
  workspaceId: string;
  repositoryId: string;
  codeFileId: string;
  branch: string;
  commitSha: string;
  filePath: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  content: string;
  symbols: unknown;
  imports: unknown;
  references: unknown;
  indexVersion: string;
  embeddingModel: string | null;
  embeddingDimension: number | null;
  repository: { fullName: string };
}): AuthorizedCodeChunkRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    codeFileId: row.codeFileId,
    repositoryFullName: row.repository.fullName,
    branch: row.branch,
    commitSha: row.commitSha,
    filePath: row.filePath,
    chunkIndex: row.chunkIndex,
    startLine: row.startLine,
    endLine: row.endLine,
    content: row.content,
    symbols: normalizeStringArray(row.symbols),
    imports: normalizeStringArray(row.imports),
    references: normalizeStringArray(row.references),
    indexVersion: row.indexVersion,
    embeddingModel: row.embeddingModel,
    embeddingDimension: row.embeddingDimension,
  };
}

/**
 * Prisma repository for authorized Code Intelligence retrieval and conversation persistence.
 * Every code query strictly enforces workspace isolation, selected=true, active installation/integration,
 * sourceType='GITHUB_CODE', and codeFile.isDeleted=false.
 */
export class PrismaCodeIntelligenceRepository implements CodeIntelligenceRepositoryPort {
  private readonly maxSemanticCandidates: number;

  constructor(
    private readonly prisma?: PrismaClient,
    maxSemanticCandidates = DEFAULT_SEMANTIC_MAX_CANDIDATES,
  ) {
    this.maxSemanticCandidates = Math.max(
      MIN_SEMANTIC_MAX_CANDIDATES,
      Math.min(MAX_SEMANTIC_MAX_CANDIDATES, Math.floor(maxSemanticCandidates)),
    );
  }

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async findRepositoryAuthorizationContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<RepositoryAuthorizationContext | null> {
    const row = await this.getClient().githubRepository.findFirst({
      where: { id: repositoryId, workspaceId },
      include: {
        installation: {
          include: {
            integration: {
              select: { status: true },
            },
          },
        },
      },
    });

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      fullName: row.fullName,
      defaultBranch: row.defaultBranch,
      selected: row.selected,
      lastKnownCommitSha: row.lastKnownCommitSha,
      lastIndexedCommitSha: row.lastIndexedCommitSha,
      installationStatus: row.installation.status,
      integrationStatus: row.installation.integration.status,
    };
  }

  async listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<AuthorizedRepositoryInfo[]> {
    const rows = await this.getClient().githubRepository.findMany({
      where: {
        workspaceId,
        ...(repositoryId ? { id: repositoryId } : {}),
        selected: true,
        installation: {
          workspaceId,
          status: 'ACTIVE',
          integration: {
            workspaceId,
            status: 'ACTIVE',
          },
        },
      },
      orderBy: { fullName: 'asc' },
      select: {
        id: true,
        workspaceId: true,
        fullName: true,
        defaultBranch: true,
        lastKnownCommitSha: true,
        lastIndexedCommitSha: true,
      },
    });

    return rows;
  }

  private buildAuthorizedChunkWhere(
    workspaceId: string,
    repositoryId?: string,
  ): Prisma.CodeChunkWhereInput {
    return {
      workspaceId,
      sourceType: 'GITHUB_CODE',
      ...(repositoryId ? { repositoryId } : {}),
      codeFile: {
        workspaceId,
        sourceType: 'GITHUB_CODE',
        isDeleted: false,
      },
      repository: {
        workspaceId,
        selected: true,
        installation: {
          workspaceId,
          status: 'ACTIVE',
          integration: {
            workspaceId,
            status: 'ACTIVE',
          },
        },
      },
    };
  }

  private async hydrateChunksByIds(
    workspaceId: string,
    orderedIds: readonly string[],
    repositoryId?: string,
  ): Promise<AuthorizedCodeChunkRecord[]> {
    if (orderedIds.length === 0) {
      return [];
    }

    const prisma = this.getClient();
    const baseWhere = this.buildAuthorizedChunkWhere(workspaceId, repositoryId);
    const byId = new Map<string, AuthorizedCodeChunkRecord>();

    for (let i = 0; i < orderedIds.length; i += 500) {
      const batch = orderedIds.slice(i, i + 500);
      const rows = await prisma.codeChunk.findMany({
        where: {
          workspaceId,
          ...baseWhere,
          id: { in: batch },
        },
        include: {
          repository: {
            select: { fullName: true },
          },
        },
      });
      for (const row of rows) {
        byId.set(row.id, toAuthorizedChunkRecord(row));
      }
    }

    const ordered: AuthorizedCodeChunkRecord[] = [];
    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item) {
        ordered.push(item);
      }
    }
    return ordered;
  }

  async listAuthorizedCodeChunks(
    workspaceId: string,
    options?: { repositoryId?: string; limit?: number; queryTokens?: readonly string[] },
  ): Promise<AuthorizedCodeChunkRecord[]> {
    const prisma = this.getClient();
    const rawTokens =
      options?.queryTokens !== undefined
        ? Array.from(
            new Set(
              options.queryTokens.map((token) => token.trim()).filter((token) => token.length > 0),
            ),
          ).slice(0, 25)
        : undefined;

    if (rawTokens !== undefined && rawTokens.length === 0) {
      return [];
    }

    const boundedLimit =
      options?.limit !== undefined ? Math.max(1, Math.floor(options.limit)) : undefined;

    if (rawTokens === undefined) {
      const rows = await prisma.codeChunk.findMany({
        where: {
          workspaceId,
          ...this.buildAuthorizedChunkWhere(workspaceId, options?.repositoryId),
        },
        include: {
          repository: {
            select: { fullName: true },
          },
        },
        orderBy: [{ filePath: 'asc' }, { chunkIndex: 'asc' }],
        ...(boundedLimit !== undefined ? { take: boundedLimit } : {}),
      });
      return rows.map(toAuthorizedChunkRecord);
    }

    const normalizedTokens = Array.from(new Set(rawTokens.map((token) => token.toLowerCase())));

    if (typeof prisma.$queryRawUnsafe === 'function') {
      const ftsMatchQuery = buildFts5MatchQuery(rawTokens, 25);
      const ftsIds: string[] = [];
      const ftsIdSet = new Set<string>();

      if (ftsMatchQuery) {
        const ftsParams: unknown[] = [
          workspaceId,
          ftsMatchQuery,
          workspaceId,
          workspaceId,
          workspaceId,
          workspaceId,
          workspaceId,
        ];
        let repoFilterSql = '';
        if (options?.repositoryId) {
          ftsParams.push(options.repositoryId);
          repoFilterSql = ' AND cc."repository_id" = ?';
        }
        let limitSql = '';
        if (boundedLimit !== undefined) {
          ftsParams.push(boundedLimit);
          limitSql = ' LIMIT ?';
        }

        const ftsSql = `
SELECT cc."id" AS id
FROM "code_chunks_fts" fts
INNER JOIN "code_chunks" cc ON cc."id" = fts."chunk_id"
INNER JOIN "code_files" cf ON cf."id" = cc."code_file_id"
INNER JOIN "github_repositories" gr ON gr."id" = cc."repository_id"
INNER JOIN "github_installations" gi ON gi."id" = gr."installation_id"
INNER JOIN "integrations" i ON i."id" = gi."integration_id"
WHERE fts."workspace_id" = ?
  AND "code_chunks_fts" MATCH ?
  AND cc."workspace_id" = ?
  AND cf."workspace_id" = ?
  AND gr."workspace_id" = ?
  AND gi."workspace_id" = ?
  AND i."workspace_id" = ?
  AND cc."source_type" = 'GITHUB_CODE'
  AND cf."source_type" = 'GITHUB_CODE'
  AND cf."is_deleted" = 0
  AND gr."selected" = 1
  AND gi."status" = 'ACTIVE'
  AND i."status" = 'ACTIVE'${repoFilterSql}
ORDER BY bm25("code_chunks_fts") ASC, cc."file_path" ASC, cc."chunk_index" ASC${limitSql}
`.trim();

        const ftsRows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(ftsSql, ...ftsParams);
        for (const row of ftsRows) {
          if (row.id && !ftsIdSet.has(row.id)) {
            ftsIdSet.add(row.id);
            ftsIds.push(row.id);
          }
        }
      }

      const longTokens = normalizedTokens.filter((token) => token.length >= 4);
      const supplementIds: string[] = [];

      if (longTokens.length > 0) {
        const likeParams: unknown[] = [
          workspaceId,
          workspaceId,
          workspaceId,
          workspaceId,
          workspaceId,
        ];
        let repoFilterSql = '';
        if (options?.repositoryId) {
          likeParams.push(options.repositoryId);
          repoFilterSql = ' AND cc."repository_id" = ?';
        }

        const tokenPredicates: string[] = [];
        for (const token of longTokens) {
          const pattern = `%${escapeSqliteLike(token)}%`;
          likeParams.push(pattern, pattern, pattern, pattern, pattern);
          tokenPredicates.push(
            `(cc."file_path" LIKE ? ESCAPE '\\' OR cc."content" LIKE ? ESCAPE '\\' OR json(cc."symbols") LIKE ? ESCAPE '\\' OR json(cc."imports") LIKE ? ESCAPE '\\' OR json(cc."references") LIKE ? ESCAPE '\\')`,
          );
        }

        let excludeFtsSql = '';
        if (ftsIds.length > 0) {
          if (ftsIds.length <= 500) {
            likeParams.push(...ftsIds);
            excludeFtsSql = ` AND cc."id" NOT IN (${ftsIds.map(() => '?').join(', ')})`;
          } else {
            likeParams.push(JSON.stringify(ftsIds));
            excludeFtsSql = ' AND cc."id" NOT IN (SELECT value FROM json_each(?))';
          }
        }

        let limitSql = '';
        if (boundedLimit !== undefined) {
          likeParams.push(boundedLimit);
          limitSql = ' LIMIT ?';
        }

        const supplementSql = `
SELECT cc."id" AS id
FROM "code_chunks" cc
INNER JOIN "code_files" cf ON cf."id" = cc."code_file_id"
INNER JOIN "github_repositories" gr ON gr."id" = cc."repository_id"
INNER JOIN "github_installations" gi ON gi."id" = gr."installation_id"
INNER JOIN "integrations" i ON i."id" = gi."integration_id"
WHERE cc."workspace_id" = ?
  AND cf."workspace_id" = ?
  AND gr."workspace_id" = ?
  AND gi."workspace_id" = ?
  AND i."workspace_id" = ?
  AND cc."source_type" = 'GITHUB_CODE'
  AND cf."source_type" = 'GITHUB_CODE'
  AND cf."is_deleted" = 0
  AND gr."selected" = 1
  AND gi."status" = 'ACTIVE'
  AND i."status" = 'ACTIVE'${repoFilterSql}
  AND (${tokenPredicates.join(' OR ')})${excludeFtsSql}
ORDER BY cc."file_path" ASC, cc."chunk_index" ASC${limitSql}
`.trim();

        const supplementRows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
          supplementSql,
          ...likeParams,
        );
        for (const row of supplementRows) {
          if (row.id && !ftsIdSet.has(row.id) && !supplementIds.includes(row.id)) {
            supplementIds.push(row.id);
          }
        }
      }

      let mergedIds: string[];
      if (boundedLimit === undefined) {
        mergedIds = [...ftsIds, ...supplementIds];
      } else if (ftsIds.length + supplementIds.length <= boundedLimit) {
        mergedIds = [...ftsIds, ...supplementIds];
      } else if (supplementIds.length > 0) {
        const reserve = Math.max(1, Math.floor(boundedLimit / 4));
        const ftsKeep = Math.min(
          ftsIds.length,
          Math.max(0, boundedLimit - Math.min(supplementIds.length, reserve)),
        );
        mergedIds = [...ftsIds.slice(0, ftsKeep), ...supplementIds].slice(0, boundedLimit);
      } else {
        mergedIds = ftsIds.slice(0, boundedLimit);
      }

      return this.hydrateChunksByIds(workspaceId, mergedIds, options?.repositoryId);
    }

    const tokenOrClauses: Prisma.CodeChunkWhereInput[] = [
      ...normalizedTokens.map((token) => ({
        filePath: { contains: token },
      })),
      ...normalizedTokens.map((token) => ({
        content: { contains: token },
      })),
      ...normalizedTokens.map((token) => ({
        symbols: { string_contains: token },
      })),
      ...normalizedTokens.map((token) => ({
        imports: { string_contains: token },
      })),
      ...normalizedTokens.map((token) => ({
        references: { string_contains: token },
      })),
    ];

    const rows = await prisma.codeChunk.findMany({
      where: {
        workspaceId,
        ...this.buildAuthorizedChunkWhere(workspaceId, options?.repositoryId),
        OR: tokenOrClauses,
      },
      include: {
        repository: {
          select: { fullName: true },
        },
      },
      orderBy: [{ filePath: 'asc' }, { chunkIndex: 'asc' }],
      ...(boundedLimit !== undefined ? { take: boundedLimit } : {}),
    });

    return rows.map(toAuthorizedChunkRecord);
  }

  async searchSemanticChunks(
    workspaceId: string,
    input: SearchSemanticChunksInput,
  ): Promise<SemanticChunkMatch[]> {
    if (!Number.isInteger(input.embeddingDimension) || input.embeddingDimension <= 0) {
      throw new Error('embeddingDimension must be a positive integer');
    }
    if (input.queryVector.length !== input.embeddingDimension) {
      throw new Error(
        `Query vector length (${input.queryVector.length}) does not match embeddingDimension (${input.embeddingDimension})`,
      );
    }
    for (let i = 0; i < input.queryVector.length; i += 1) {
      const val = input.queryVector[i];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error('Embedding vector contains non-finite numbers');
      }
    }

    const boundedLimit = Math.max(1, Math.min(100, Math.floor(input.limit)));
    const maxCandidates =
      input.maxCandidates !== undefined
        ? Math.max(
            MIN_SEMANTIC_MAX_CANDIDATES,
            Math.min(MAX_SEMANTIC_MAX_CANDIDATES, Math.floor(input.maxCandidates)),
          )
        : this.maxSemanticCandidates;

    const candidates = await this.getClient().codeChunk.findMany({
      where: {
        workspaceId,
        ...this.buildAuthorizedChunkWhere(workspaceId, input.repositoryId),
        embedding: { not: null },
        embeddingDimension: input.embeddingDimension,
        embeddingModel: input.embeddingModel,
      },
      include: {
        repository: {
          select: { fullName: true },
        },
      },
      orderBy: [{ filePath: 'asc' }, { chunkIndex: 'asc' }],
      take: maxCandidates,
    });

    const matches: SemanticChunkMatch[] = [];
    for (const row of candidates) {
      if (!row.embedding) {
        continue;
      }
      const similarity = computeCosineSimilarity(
        input.queryVector,
        row.embedding,
        input.embeddingDimension,
      );
      if (similarity === null || !Number.isFinite(similarity)) {
        continue;
      }
      matches.push({
        chunk: toAuthorizedChunkRecord(row),
        similarity,
      });
    }

    matches.sort((a, b) => {
      if (b.similarity !== a.similarity) {
        return b.similarity - a.similarity;
      }
      const pathCmp = a.chunk.filePath.localeCompare(b.chunk.filePath);
      if (pathCmp !== 0) {
        return pathCmp;
      }
      return a.chunk.chunkIndex - b.chunk.chunkIndex;
    });

    return matches.slice(0, boundedLimit);
  }

  async findStructuralExpansionChunks(
    workspaceId: string,
    input: FindStructuralExpansionChunksInput,
  ): Promise<AuthorizedCodeChunkRecord[]> {
    const boundedLimit = Math.max(
      0,
      Math.min(MAX_STRUCTURAL_EXPANSION_CHUNKS, Math.floor(input.limit)),
    );
    if (boundedLimit === 0 || input.repositoryIds.length === 0) {
      return [];
    }

    const symbolNames = Array.from(
      new Set(input.symbolNames.map((name) => name.trim()).filter((name) => name.length > 0)),
    ).slice(0, 30);
    const filePathCandidates = Array.from(
      new Set(
        input.filePathCandidates
          .map((candidate) => candidate.trim())
          .filter((candidate) => candidate.length > 0),
      ),
    ).slice(0, 10);

    if (symbolNames.length === 0 && filePathCandidates.length === 0) {
      return [];
    }

    const prisma = this.getClient();

    if (typeof prisma.$queryRawUnsafe === 'function') {
      const repoPlaceholders = input.repositoryIds.map(() => '?').join(', ');
      const params: unknown[] = [
        workspaceId,
        workspaceId,
        workspaceId,
        workspaceId,
        workspaceId,
        ...input.repositoryIds,
      ];

      let excludeSql = '';
      const boundedExcludes = input.excludeChunkIds.slice(0, 200);
      if (boundedExcludes.length > 0) {
        const excludePlaceholders = boundedExcludes.map(() => '?').join(', ');
        excludeSql = ` AND cc."id" NOT IN (${excludePlaceholders})`;
        params.push(...boundedExcludes);
      }

      const orPredicates: string[] = [];
      if (symbolNames.length > 0) {
        const symPlaceholders = symbolNames.map(() => '?').join(', ');
        orPredicates.push(
          `EXISTS (SELECT 1 FROM json_each(cc."symbols") WHERE value IN (${symPlaceholders}))`,
        );
        params.push(...symbolNames);
      }
      for (const candidate of filePathCandidates) {
        orPredicates.push(`cc."file_path" LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeSqliteLike(candidate)}%`);
      }

      params.push(boundedLimit);

      const sql = `
SELECT cc."id" AS id
FROM "code_chunks" cc
INNER JOIN "code_files" cf ON cf."id" = cc."code_file_id"
INNER JOIN "github_repositories" gr ON gr."id" = cc."repository_id"
INNER JOIN "github_installations" gi ON gi."id" = gr."installation_id"
INNER JOIN "integrations" i ON i."id" = gi."integration_id"
WHERE cc."workspace_id" = ?
  AND cf."workspace_id" = ?
  AND gr."workspace_id" = ?
  AND gi."workspace_id" = ?
  AND i."workspace_id" = ?
  AND cc."source_type" = 'GITHUB_CODE'
  AND cf."source_type" = 'GITHUB_CODE'
  AND cf."is_deleted" = 0
  AND gr."selected" = 1
  AND gi."status" = 'ACTIVE'
  AND i."status" = 'ACTIVE'
  AND cc."repository_id" IN (${repoPlaceholders})${excludeSql}
  AND (${orPredicates.join(' OR ')})
ORDER BY cc."file_path" ASC, cc."chunk_index" ASC
LIMIT ?
`.trim();

      const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(sql, ...params);
      const excludeSet = new Set(input.excludeChunkIds);
      const matchedIds = rows
        .map((row) => row.id)
        .filter((id) => Boolean(id) && !excludeSet.has(id));
      return this.hydrateChunksByIds(workspaceId, matchedIds);
    }

    const orClauses: Prisma.CodeChunkWhereInput[] = [
      ...symbolNames.map((sym) => ({
        symbols: { string_contains: sym },
      })),
      ...filePathCandidates.map((candidate) => ({
        filePath: { contains: candidate },
      })),
    ];

    const rows = await prisma.codeChunk.findMany({
      where: {
        workspaceId,
        ...this.buildAuthorizedChunkWhere(workspaceId),
        repositoryId: { in: input.repositoryIds },
        ...(input.excludeChunkIds.length > 0 ? { id: { notIn: input.excludeChunkIds } } : {}),
        OR: orClauses,
      },
      include: {
        repository: {
          select: { fullName: true },
        },
      },
      orderBy: [{ filePath: 'asc' }, { chunkIndex: 'asc' }],
      take: boundedLimit,
    });

    return rows.map(toAuthorizedChunkRecord);
  }

  async createConversation(input: CreateConversationInput): Promise<ConversationSummary> {
    const row = await this.getClient().conversation.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        repositoryId: input.repositoryId,
        title: input.title,
      },
    });
    return toConversationSummary(row);
  }

  async getConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<ConversationDetailResponse | null> {
    const row = await this.getClient().conversation.findFirst({
      where: { id: conversationId, workspaceId },
      include: {
        messages: {
          where: { workspaceId },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!row) {
      return null;
    }

    return {
      conversation: toConversationSummary(row),
      messages: row.messages.map(toMessageSummary),
    };
  }

  async listConversations(
    workspaceId: string,
  ): Promise<{ items: ConversationSummary[]; total: number }> {
    const prisma = this.getClient();
    const [total, rows] = await prisma.$transaction([
      prisma.conversation.count({ where: { workspaceId } }),
      prisma.conversation.findMany({
        where: { workspaceId },
        orderBy: { updatedAt: 'desc' },
        take: 100,
      }),
    ]);

    return {
      items: rows.map(toConversationSummary),
      total,
    };
  }

  async appendMessages(input: AppendMessagesInput): Promise<MessageSummary[]> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.findFirst({
        where: { id: input.conversationId, workspaceId: input.workspaceId },
        select: { id: true },
      });
      if (!conversation) {
        throw new NotFoundException('Conversation not found');
      }

      const created: MessageSummary[] = [];
      for (const item of input.messages) {
        const row = await tx.message.create({
          data: {
            conversationId: input.conversationId,
            workspaceId: input.workspaceId,
            role: toPrismaMessageRole(item.role),
            content: item.content,
            citations: item.citations as unknown as Prisma.InputJsonValue,
            insufficientContext: item.insufficientContext,
            staleContextWarning: item.staleContextWarning,
            model: item.model,
            indexVersion: item.indexVersion,
          },
        });
        created.push(toMessageSummary(row));
      }

      await tx.conversation.update({
        where: { id: input.conversationId, workspaceId: input.workspaceId },
        data: { updatedAt: new Date() },
      });

      return created;
    });
  }
}
