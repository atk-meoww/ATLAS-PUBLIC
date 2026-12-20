import {
  AiConfigurationError,
  loadAiMultiAgentConfig,
  parseDiagnosticContext,
  redactSensitiveContent,
  type AiChatProvider,
  type EmbeddingBatchResult,
  type EmbeddingProvider,
  type ParsedDiagnosticContext,
} from '@atlas/ai-sdk';
import { aiAnalysisJobPayloadSchema, type AiAnalysisJobPayload } from '@atlas/contracts';
import {
  type BugReportStatus,
  type BugSeverity as PrismaBugSeverity,
  computeCosineSimilarity,
  type GithubInstallationStatus,
  type IntegrationStatus,
  type MultiAgentStageName as PrismaMultiAgentStageName,
  type MultiAgentStageStatus as PrismaMultiAgentStageStatus,
  normalizeStringArray,
  type Prisma,
  PrismaClient,
  withSqliteBusyRetry,
} from '@atlas/database';
import { redactString, type AtlasLogger } from '@atlas/logger';
import type {
  AiMultiAgentBudgetConfig,
  BugObservedEvidence,
  BugSeverity,
  CodeCitation,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PlannerOutput,
  QueueLimitsConfig,
} from '@atlas/shared-types';
import {
  InstallationRevokedError,
  IntegrationDisconnectedError,
  JobCancelledError,
  JobPausedError,
  JobTimeoutError,
  JobValidationError,
  RepositoryDeselectedError,
} from '../indexing/backoff';
import { StaleLeaseError } from '../indexing/incremental-indexer';
import type { WorkerRealtimePublisherPort } from '../realtime/realtime-publisher';
import {
  executeMultiAgentBugAnalysisPipeline,
  redactStageSummaryRecord,
  type PipelineRetrievalResult,
  type StagedStageTrace,
} from './multi-agent-pipeline';

const RRF_K = 60;
const MAX_LEXICAL_CANDIDATES = 1000;
const MAX_STRUCTURAL_EXPANSION = 5;
const MAX_RETRIEVED_CHUNKS = 12;
export const MIN_LEXICAL_SCORE = 1.5;
export const MIN_SEMANTIC_SIMILARITY = 0.25;

export const DEFAULT_PATCH_VERIFICATION_NOTES =
  'Tests were not executed automatically in P0; review diff and verify locally after explicit approval.';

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
  'error',
  'failed',
  'failure',
  'line',
]);

export interface BugAnalysisContext {
  abortSignal?: AbortSignal;
  leaseOwner?: string;
}

export interface BugAnalysisTargetRepositoryState {
  id: string;
  workspaceId: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
}

export interface BugAnalysisContextState {
  job: {
    id: string;
    workspaceId: string;
    status: string;
    cancelRequested: boolean;
    pauseRequested: boolean;
    leaseOwner?: string | null;
    bugReportId: string | null;
  };
  bugReport: {
    id: string;
    workspaceId: string;
    repositoryId: string | null;
    title: string;
    description: string | null;
    stackTrace: string | null;
    logs: string | null;
    testFailureOutput: string | null;
    metadata: Record<string, unknown> | null;
    severity: BugSeverity;
    status: BugReportStatus;
    baseCommitSha: string | null;
  };
  targetRepository: BugAnalysisTargetRepositoryState | null;
  targetPatch: {
    id: string;
    bugReportId: string;
    workspaceId: string;
    repositoryId: string;
    baseCommitSha: string;
    status: string;
  } | null;
}

export interface BugAnalysisAuthorizedRepo {
  id: string;
  workspaceId: string;
  fullName: string;
  defaultBranch: string;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
}

export interface BugAnalysisCodeChunkRecord {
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

export interface BugAnalysisSemanticMatch {
  chunk: BugAnalysisCodeChunkRecord;
  similarity: number;
}

export interface BugAnalysisSemanticSearchInput {
  queryVector: number[];
  embeddingModel: string;
  embeddingDimension: number;
  repositoryId?: string;
  limit: number;
  maxCandidates?: number;
}

export interface BugAnalysisStructuralExpansionInput {
  repositoryIds: string[];
  excludeChunkIds: string[];
  symbolNames: string[];
  filePathCandidates: string[];
  limit: number;
}

export interface StagedBugFinding {
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  verificationStep: string;
  citations: CodeCitation[];
}

export interface StagedPatchProposal {
  repositoryId: string;
  baseCommitSha: string;
  targetBranch: string;
  title: string;
  summary: string;
  unifiedDiff: string;
  affectedFiles: string[];
  verificationNotes: string;
}

export interface CommitBugAnalysisInput {
  workspaceId: string;
  indexingJobId: string;
  bugReportId: string;
  mode: 'analyze' | 'regenerate';
  targetPatchId?: string;
  leaseOwner?: string;
  severity: BugSeverity;
  status: 'ANALYZED' | 'NEEDS_MORE_CONTEXT';
  baseCommitSha: string | null;
  observedEvidence: BugObservedEvidence[];
  suggestedNextStep: string;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  findings: StagedBugFinding[];
  patchProposal: StagedPatchProposal | null;
  stageTraces?: StagedStageTrace[];
}

export interface CommitBugAnalysisResult {
  patchProposalId: string | null;
}

/**
 * Storage port abstracting bug report policy checks, authorized code retrieval, and atomic lease-fenced commits.
 */
export interface WorkerBugAnalysisStore {
  getAnalysisContext(params: {
    workspaceId: string;
    bugReportId: string;
    indexingJobId: string;
    targetPatchId?: string;
  }): Promise<BugAnalysisContextState | null>;

  listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<BugAnalysisAuthorizedRepo[]>;

  listAuthorizedCodeChunks(
    workspaceId: string,
    options?: { repositoryId?: string; limit?: number; queryTokens?: readonly string[] },
  ): Promise<BugAnalysisCodeChunkRecord[]>;

  searchSemanticChunks(
    workspaceId: string,
    input: BugAnalysisSemanticSearchInput,
  ): Promise<BugAnalysisSemanticMatch[]>;

  findStructuralExpansionChunks(
    workspaceId: string,
    input: BugAnalysisStructuralExpansionInput,
  ): Promise<BugAnalysisCodeChunkRecord[]>;

  markJobCancelled(indexingJobId: string, reason?: string, workspaceId?: string): Promise<void>;

  markJobPaused(
    indexingJobId: string,
    reason?: string,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void>;

  commitBugAnalysis(input: CommitBugAnalysisInput): Promise<CommitBugAnalysisResult>;
}

export interface BugAnalysisRunnerOptions {
  store: WorkerBugAnalysisStore;
  chatProvider?: AiChatProvider;
  embeddingProvider?: EmbeddingProvider;
  limits: QueueLimitsConfig;
  multiAgent?: AiMultiAgentBudgetConfig;
  logger?: AtlasLogger;
  nowFn?: () => Date;
  realtimePublisher?: WorkerRealtimePublisherPort;
}

export interface BugAnalysisProcessResult {
  bugReportId: string;
  status: 'ANALYZED' | 'NEEDS_MORE_CONTEXT';
  insufficientContext: boolean;
  staleContextWarning: string | null;
  retrievedChunkCount: number;
  findingsCount: number;
  patchProposalId: string | null;
  llmCalled: boolean;
  runId?: string;
  stageTracesCount?: number;
}

function toPrismaStageName(stageName: MultiAgentStageName): PrismaMultiAgentStageName {
  switch (stageName) {
    case 'planner':
      return 'PLANNER';
    case 'retriever':
      return 'RETRIEVER';
    case 'analyst':
      return 'ANALYST';
    case 'reviewer':
      return 'REVIEWER';
  }
}

function toPrismaStageStatus(status: MultiAgentStageStatus): PrismaMultiAgentStageStatus {
  switch (status) {
    case 'completed':
      return 'COMPLETED';
    case 'skipped':
      return 'SKIPPED';
    case 'failed':
      return 'FAILED';
    case 'downgraded':
      return 'DOWNGRADED';
  }
}

function mapPrismaSeverity(severity: PrismaBugSeverity): BugSeverity {
  switch (severity) {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MEDIUM':
      return 'medium';
    case 'LOW':
      return 'low';
  }
}

function toPrismaSeverity(severity: BugSeverity): PrismaBugSeverity {
  switch (severity) {
    case 'critical':
      return 'CRITICAL';
    case 'high':
      return 'HIGH';
    case 'medium':
      return 'MEDIUM';
    case 'low':
      return 'LOW';
  }
}

const DEFAULT_SEMANTIC_MAX_CANDIDATES = 2_000;
const MIN_SEMANTIC_MAX_CANDIDATES = 100;
const MAX_SEMANTIC_MAX_CANDIDATES = 20_000;

function escapeSqliteLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Sanitizes query tokens into a safe SQLite FTS5 MATCH expression.
 * Returns null when no valid alphanumeric/underscore terms remain so MATCH '' is never executed.
 */
export function buildBugFts5MatchQuery(tokens: readonly string[], maxTerms = 30): string | null {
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

function toCodeChunkRecord(row: {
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
}): BugAnalysisCodeChunkRecord {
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
 * Prisma-backed production store for AI_ANALYSIS execution, strictly enforcing workspace isolation,
 * active installation/integration, repository selection, GITHUB_CODE provenance, and lease fencing.
 */
export class PrismaWorkerBugAnalysisStore implements WorkerBugAnalysisStore {
  private readonly maxSemanticCandidates: number;

  constructor(
    private readonly prisma: PrismaClient,
    maxSemanticCandidates = DEFAULT_SEMANTIC_MAX_CANDIDATES,
  ) {
    this.maxSemanticCandidates = Math.max(
      MIN_SEMANTIC_MAX_CANDIDATES,
      Math.min(MAX_SEMANTIC_MAX_CANDIDATES, Math.floor(maxSemanticCandidates)),
    );
  }

  async getAnalysisContext(params: {
    workspaceId: string;
    bugReportId: string;
    indexingJobId: string;
    targetPatchId?: string;
  }): Promise<BugAnalysisContextState | null> {
    const [job, bugReport, targetPatch] = await Promise.all([
      this.prisma.indexingJob.findFirst({
        where: { id: params.indexingJobId, workspaceId: params.workspaceId },
        select: {
          id: true,
          workspaceId: true,
          status: true,
          cancelRequested: true,
          pauseRequested: true,
          leaseOwner: true,
          bugReportId: true,
        },
      }),
      this.prisma.bugReport.findFirst({
        where: { id: params.bugReportId, workspaceId: params.workspaceId },
        select: {
          id: true,
          workspaceId: true,
          repositoryId: true,
          title: true,
          description: true,
          stackTrace: true,
          logs: true,
          testFailureOutput: true,
          metadata: true,
          severity: true,
          status: true,
          baseCommitSha: true,
        },
      }),
      params.targetPatchId
        ? this.prisma.patchProposal.findFirst({
            where: {
              id: params.targetPatchId,
              workspaceId: params.workspaceId,
              bugReportId: params.bugReportId,
            },
            select: {
              id: true,
              bugReportId: true,
              workspaceId: true,
              repositoryId: true,
              baseCommitSha: true,
              status: true,
            },
          })
        : Promise.resolve(null),
    ]);

    if (!job || !bugReport) {
      return null;
    }

    let targetRepository: BugAnalysisTargetRepositoryState | null = null;
    if (bugReport.repositoryId) {
      const repo = await this.prisma.githubRepository.findFirst({
        where: {
          id: bugReport.repositoryId,
          workspaceId: params.workspaceId,
        },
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

      if (repo) {
        targetRepository = {
          id: repo.id,
          workspaceId: repo.workspaceId,
          fullName: repo.fullName,
          defaultBranch: repo.defaultBranch,
          selected: repo.selected,
          installationStatus: repo.installation.status,
          integrationStatus: repo.installation.integration.status,
          lastKnownCommitSha: repo.lastKnownCommitSha,
          lastIndexedCommitSha: repo.lastIndexedCommitSha,
        };
      }
    }

    const metadata =
      bugReport.metadata &&
      typeof bugReport.metadata === 'object' &&
      !Array.isArray(bugReport.metadata)
        ? (bugReport.metadata as Record<string, unknown>)
        : null;

    return {
      job,
      bugReport: {
        id: bugReport.id,
        workspaceId: bugReport.workspaceId,
        repositoryId: bugReport.repositoryId,
        title: bugReport.title,
        description: bugReport.description,
        stackTrace: bugReport.stackTrace,
        logs: bugReport.logs,
        testFailureOutput: bugReport.testFailureOutput,
        metadata,
        severity: mapPrismaSeverity(bugReport.severity),
        status: bugReport.status,
        baseCommitSha: bugReport.baseCommitSha,
      },
      targetRepository,
      targetPatch,
    };
  }

  async listAuthorizedRepositories(
    workspaceId: string,
    repositoryId?: string,
  ): Promise<BugAnalysisAuthorizedRepo[]> {
    return this.prisma.githubRepository.findMany({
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
  ): Promise<BugAnalysisCodeChunkRecord[]> {
    if (orderedIds.length === 0) {
      return [];
    }

    const baseWhere = this.buildAuthorizedChunkWhere(workspaceId, repositoryId);
    const byId = new Map<string, BugAnalysisCodeChunkRecord>();

    for (let i = 0; i < orderedIds.length; i += 500) {
      const batch = orderedIds.slice(i, i + 500);
      const rows = await this.prisma.codeChunk.findMany({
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
        byId.set(row.id, toCodeChunkRecord(row));
      }
    }

    const ordered: BugAnalysisCodeChunkRecord[] = [];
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
  ): Promise<BugAnalysisCodeChunkRecord[]> {
    const rawTokens =
      options?.queryTokens !== undefined
        ? Array.from(
            new Set(
              options.queryTokens.map((token) => token.trim()).filter((token) => token.length > 0),
            ),
          ).slice(0, 30)
        : undefined;

    if (rawTokens !== undefined && rawTokens.length === 0) {
      return [];
    }

    const boundedLimit =
      options?.limit !== undefined ? Math.max(1, Math.floor(options.limit)) : undefined;

    if (rawTokens === undefined) {
      const rows = await this.prisma.codeChunk.findMany({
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
      return rows.map(toCodeChunkRecord);
    }

    const normalizedTokens = Array.from(new Set(rawTokens.map((token) => token.toLowerCase())));

    if (typeof this.prisma.$queryRawUnsafe === 'function') {
      const ftsMatchQuery = buildBugFts5MatchQuery(rawTokens, 30);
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

        const ftsRows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
          ftsSql,
          ...ftsParams,
        );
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

        const supplementRows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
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

    const rows = await this.prisma.codeChunk.findMany({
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

    return rows.map(toCodeChunkRecord);
  }

  async searchSemanticChunks(
    workspaceId: string,
    input: BugAnalysisSemanticSearchInput,
  ): Promise<BugAnalysisSemanticMatch[]> {
    if (!Number.isInteger(input.embeddingDimension) || input.embeddingDimension <= 0) {
      throw new JobValidationError('embeddingDimension must be a positive integer');
    }
    if (input.queryVector.length !== input.embeddingDimension) {
      throw new JobValidationError(
        `Query vector length (${input.queryVector.length}) does not match embeddingDimension (${input.embeddingDimension})`,
      );
    }
    for (let i = 0; i < input.queryVector.length; i += 1) {
      const val = input.queryVector[i];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new JobValidationError(`Embedding vector contains non-finite value at index ${i}`);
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

    const candidates = await this.prisma.codeChunk.findMany({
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

    const matches: BugAnalysisSemanticMatch[] = [];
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
        chunk: toCodeChunkRecord(row),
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
    input: BugAnalysisStructuralExpansionInput,
  ): Promise<BugAnalysisCodeChunkRecord[]> {
    const boundedLimit = Math.max(0, Math.min(MAX_STRUCTURAL_EXPANSION, Math.floor(input.limit)));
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

    if (typeof this.prisma.$queryRawUnsafe === 'function') {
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

      const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(sql, ...params);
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

    const rows = await this.prisma.codeChunk.findMany({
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

    return rows.map(toCodeChunkRecord);
  }

  async markJobCancelled(
    indexingJobId: string,
    reason?: string,
    workspaceId?: string,
  ): Promise<void> {
    const now = new Date();
    const safeReason = reason ? redactString(reason).slice(0, 1000) : 'Job cancelled at safe point';
    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const jobResult = await tx.indexingJob.updateMany({
          where: {
            id: indexingJobId,
            ...(workspaceId ? { workspaceId } : {}),
            status: { notIn: ['COMPLETED', 'FAILED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelRequested: true,
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            errorCode: 'JOB_CANCELLED',
            errorMessage: safeReason,
          },
        });
        if (jobResult.count === 0) {
          return;
        }

        const jobRecord = await tx.indexingJob.findFirst({
          where: { id: indexingJobId, ...(workspaceId ? { workspaceId } : {}) },
          select: {
            id: true,
            workspaceId: true,
            jobType: true,
            bugReportId: true,
          },
        });

        if (jobRecord?.jobType === 'AI_ANALYSIS' && jobRecord.bugReportId) {
          const otherActiveJob = await tx.indexingJob.findFirst({
            where: {
              workspaceId: jobRecord.workspaceId,
              bugReportId: jobRecord.bugReportId,
              jobType: 'AI_ANALYSIS',
              status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
              id: { not: indexingJobId },
            },
            select: { id: true },
          });
          if (!otherActiveJob) {
            await tx.bugReport?.updateMany({
              where: {
                id: jobRecord.bugReportId,
                workspaceId: jobRecord.workspaceId,
                status: 'ANALYZING',
              },
              data: {
                status: 'FAILED',
              },
            });
          }
        }
      }),
    );
  }

  async markJobPaused(
    indexingJobId: string,
    reason?: string,
    leaseOwner?: string,
    workspaceId?: string,
  ): Promise<void> {
    const safeReason = reason ? redactString(reason).slice(0, 1000) : undefined;
    await this.prisma.indexingJob.updateMany({
      where: {
        id: indexingJobId,
        ...(workspaceId ? { workspaceId } : {}),
        status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
        cancelRequested: false,
        ...(leaseOwner
          ? {
              OR: [{ leaseOwner }, { status: 'PAUSED', pauseRequested: true }],
            }
          : {}),
      },
      data: {
        status: 'PAUSED',
        pauseRequested: true,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(safeReason !== undefined ? { errorMessage: safeReason } : {}),
      },
    });
  }

  async commitBugAnalysis(input: CommitBugAnalysisInput): Promise<CommitBugAnalysisResult> {
    const now = new Date();
    return withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const jobUpdate = await tx.indexingJob.updateMany({
          where: {
            id: input.indexingJobId,
            workspaceId: input.workspaceId,
            status: input.leaseOwner ? 'PROCESSING' : { in: ['QUEUED', 'PROCESSING'] },
            ...(input.leaseOwner ? { leaseOwner: input.leaseOwner } : {}),
            cancelRequested: false,
            pauseRequested: false,
          },
          data: {
            status: 'COMPLETED',
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
          },
        });

        if (jobUpdate.count === 0) {
          const current = await tx.indexingJob.findFirst({
            where: { id: input.indexingJobId, workspaceId: input.workspaceId },
            select: {
              status: true,
              cancelRequested: true,
              pauseRequested: true,
              leaseOwner: true,
            },
          });
          if (input.leaseOwner && current?.leaseOwner !== input.leaseOwner) {
            throw new StaleLeaseError('Worker lease lost before AI analysis commit');
          }
          if (current?.cancelRequested || current?.status === 'CANCELLED') {
            throw new JobCancelledError('Job cancelled before AI analysis commit');
          }
          if (current?.pauseRequested || current?.status === 'PAUSED') {
            throw new JobPausedError('Job paused before AI analysis commit');
          }
          if (input.leaseOwner) {
            throw new StaleLeaseError('Job is no longer active or lease was lost before commit');
          }
          throw new JobCancelledError('Job is no longer active for AI analysis commit');
        }

        const reportUpdate = await tx.bugReport.updateMany({
          where: {
            id: input.bugReportId,
            workspaceId: input.workspaceId,
          },
          data: {
            severity: toPrismaSeverity(input.severity),
            status: input.status,
            baseCommitSha: input.baseCommitSha,
            observedEvidence: input.observedEvidence as unknown as Prisma.InputJsonValue,
            suggestedNextStep: input.suggestedNextStep,
            insufficientContext: input.insufficientContext,
            staleContextWarning: input.staleContextWarning,
          },
        });

        if (reportUpdate.count === 0) {
          throw new JobValidationError('Bug report not found in workspace during commit');
        }

        await tx.bugFinding.deleteMany({
          where: {
            bugReportId: input.bugReportId,
            workspaceId: input.workspaceId,
          },
        });

        if (input.findings.length > 0) {
          await tx.bugFinding.createMany({
            data: input.findings.map((finding) => ({
              bugReportId: input.bugReportId,
              workspaceId: input.workspaceId,
              rank: finding.rank,
              title: finding.title,
              hypothesis: finding.hypothesis,
              confidence: finding.confidence,
              supportingEvidence: finding.supportingEvidence as unknown as Prisma.InputJsonValue,
              contradictingEvidence:
                finding.contradictingEvidence as unknown as Prisma.InputJsonValue,
              verificationStep: finding.verificationStep,
              citations: finding.citations as unknown as Prisma.InputJsonValue,
            })),
          });
        }

        let patchProposalId: string | null = null;
        if (input.patchProposal) {
          const createdPatch = await tx.patchProposal.create({
            data: {
              bugReportId: input.bugReportId,
              workspaceId: input.workspaceId,
              repositoryId: input.patchProposal.repositoryId,
              baseCommitSha: input.patchProposal.baseCommitSha,
              targetBranch: input.patchProposal.targetBranch,
              title: input.patchProposal.title,
              summary: input.patchProposal.summary,
              unifiedDiff: input.patchProposal.unifiedDiff,
              affectedFiles: input.patchProposal.affectedFiles,
              status: 'PREVIEW',
              verificationStatus: 'NOT_RUN',
              verificationNotes: input.patchProposal.verificationNotes,
            },
            select: { id: true },
          });
          patchProposalId = createdPatch.id;

          if (input.mode === 'regenerate' && input.targetPatchId) {
            await tx.patchProposal.updateMany({
              where: {
                id: input.targetPatchId,
                workspaceId: input.workspaceId,
                bugReportId: input.bugReportId,
              },
              data: {
                status: 'STALE',
                supersededById: createdPatch.id,
              },
            });
          }
        } else if (input.mode === 'regenerate' && input.targetPatchId) {
          await tx.patchProposal.updateMany({
            where: {
              id: input.targetPatchId,
              workspaceId: input.workspaceId,
              bugReportId: input.bugReportId,
            },
            data: {
              status: 'STALE',
            },
          });
        }

        if (
          input.stageTraces &&
          input.stageTraces.length > 0 &&
          tx.bugAnalysisStageTrace?.createMany
        ) {
          await tx.bugAnalysisStageTrace.createMany({
            data: input.stageTraces.map((trace) => ({
              workspaceId: input.workspaceId,
              bugReportId: input.bugReportId,
              indexingJobId: input.indexingJobId,
              runId: trace.runId,
              stageOrder: trace.stageOrder,
              stageName: toPrismaStageName(trace.stageName),
              status: toPrismaStageStatus(trace.status),
              model: trace.model,
              promptTokens: trace.promptTokens,
              completionTokens: trace.completionTokens,
              durationMs: Math.max(0, Math.round(trace.durationMs)),
              inputSummary: redactStageSummaryRecord(trace.inputSummary) as Prisma.InputJsonValue,
              outputSummary: redactStageSummaryRecord(trace.outputSummary) as Prisma.InputJsonValue,
              validationWarnings: trace.validationWarnings.map((warning) =>
                redactString(redactSensitiveContent(warning)).slice(0, 1000),
              ),
            })),
          });
        }

        return { patchProposalId };
      }),
    );
  }
}

export function tokenizeBugQuery(
  rawQuery: string,
  parsedDiagnostics?: ParsedDiagnosticContext,
): string[] {
  const tokens = new Set<string>();

  const ingestText = (text: string) => {
    const rawMatches = text.match(/[A-Za-z0-9_./-]+/g) ?? [];
    for (const raw of rawMatches) {
      const cleaned = raw.replace(/^[./-]+|[./-]+$/g, '');
      if (!cleaned) {
        continue;
      }

      const lowerFull = cleaned.toLowerCase();
      if (lowerFull.length >= 2 && !STOP_WORDS.has(lowerFull) && !/[./_-]/.test(cleaned)) {
        tokens.add(lowerFull);
      }

      const segments = cleaned.split(/[./_-]+/).filter(Boolean);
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
  };

  ingestText(rawQuery);

  if (parsedDiagnostics) {
    for (const term of parsedDiagnostics.searchTerms) {
      ingestText(term);
    }
    for (const filePath of parsedDiagnostics.filePaths) {
      const normalized = filePath.trim().toLowerCase();
      if (normalized.length >= 2) {
        tokens.add(normalized);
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

function scoreChunkLexically(
  chunk: BugAnalysisCodeChunkRecord,
  tokens: readonly string[],
  diagnosticFilePaths: readonly string[],
): number {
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

  for (const diagPath of diagnosticFilePaths) {
    const normalizedDiag = diagPath.trim().toLowerCase();
    if (!normalizedDiag) {
      continue;
    }
    if (filePathLower === normalizedDiag || filePathLower.endsWith(`/${normalizedDiag}`)) {
      score += 8;
    }
  }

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

function buildFallbackObservedEvidence(
  parsed: ParsedDiagnosticContext,
  diagnostics: { logs?: string | null; testFailureOutput?: string | null },
): BugObservedEvidence[] {
  const evidence: BugObservedEvidence[] = [];
  for (const err of parsed.errors.slice(0, 5)) {
    const summary = err.errorClass
      ? `Observed ${err.errorClass} in diagnostic input`
      : 'Observed error log entry in diagnostic input';
    const excerpt = redactSensitiveContent(
      err.errorClass ? `${err.errorClass}: ${err.message}` : err.message,
    )
      .slice(0, 4000)
      .trim();
    if (excerpt.length > 0) {
      evidence.push({
        kind: 'log',
        summary: summary.slice(0, 1000),
        excerpt,
      });
    }
  }
  for (const frame of parsed.frames.slice(0, 5)) {
    const excerpt = redactSensitiveContent(frame.raw).slice(0, 4000).trim();
    if (excerpt.length > 0) {
      evidence.push({
        kind: 'stack_frame',
        summary: `Stack frame at ${frame.filePath}:${frame.lineNumber}`.slice(0, 1000),
        excerpt,
      });
    }
  }
  if (diagnostics.testFailureOutput && diagnostics.testFailureOutput.trim().length > 0) {
    const excerpt = redactSensitiveContent(diagnostics.testFailureOutput.trim())
      .slice(0, 2000)
      .trim();
    if (excerpt.length > 0) {
      evidence.push({
        kind: 'test_output',
        summary: 'Observed test failure output in diagnostic input',
        excerpt,
      });
    }
  }
  if (evidence.length === 0 && diagnostics.logs && diagnostics.logs.trim().length > 0) {
    const excerpt = redactSensitiveContent(diagnostics.logs.trim()).slice(0, 2000).trim();
    if (excerpt.length > 0) {
      evidence.push({
        kind: 'log',
        summary: 'Observed log output in diagnostic input',
        excerpt,
      });
    }
  }
  return evidence;
}

export function buildBugStaleContextWarning(
  repositories: readonly BugAnalysisAuthorizedRepo[],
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

interface FusedChunkEntry {
  chunk: BugAnalysisCodeChunkRecord;
  score: number;
}

/**
 * Executes asynchronous AI_ANALYSIS jobs for Bug Intelligence:
 * verifies workspace & repository authorization, parses diagnostics, retrieves authorized GITHUB_CODE chunks,
 * enforces honest insufficient-context fallback, calls AiChatProvider, validates citations & unified diffs,
 * and commits atomically inside a lease-fenced transaction.
 */
export class BugAnalysisRunner {
  constructor(private readonly options: BugAnalysisRunnerOptions) {}

  private async publishBugStatusBestEffort(event: {
    workspaceId: string;
    bugReportId: string;
    status: 'analyzed' | 'needs_more_context';
    severity: BugSeverity;
    insufficientContext: boolean;
  }): Promise<void> {
    if (!this.options.realtimePublisher) {
      return;
    }

    try {
      const updatedAt = (this.options.nowFn ? this.options.nowFn() : new Date()).toISOString();
      await this.options.realtimePublisher.publishBugStatus({
        workspaceId: event.workspaceId,
        bugReportId: event.bugReportId,
        status: event.status,
        severity: event.severity,
        insufficientContext: event.insufficientContext,
        updatedAt,
      });
    } catch (error) {
      this.options.logger?.warn(
        {
          workspaceId: event.workspaceId,
          bugReportId: event.bugReportId,
          status: event.status,
          error: error instanceof Error ? redactString(error.message) : String(error),
        },
        'Failed to publish realtime bug status update',
      );
    }
  }

  private normalizeExecutionContext(contextOrSignal?: AbortSignal | BugAnalysisContext): {
    abortSignal?: AbortSignal;
    leaseOwner?: string;
  } {
    if (!contextOrSignal) {
      return {};
    }
    if (typeof (contextOrSignal as AbortSignal).aborted === 'boolean') {
      return { abortSignal: contextOrSignal as AbortSignal };
    }
    return contextOrSignal as BugAnalysisContext;
  }

  private async assertSafePoint(
    payload: AiAnalysisJobPayload,
    leaseOwner?: string,
    abortSignal?: AbortSignal,
  ): Promise<BugAnalysisContextState> {
    if (abortSignal?.aborted) {
      throw new JobTimeoutError('Job execution exceeded configured timeout');
    }

    const state = await this.options.store.getAnalysisContext({
      workspaceId: payload.workspaceId,
      bugReportId: payload.bugReportId,
      indexingJobId: payload.indexingJobId,
      targetPatchId: payload.targetPatchId,
    });

    if (!state) {
      throw new JobValidationError('Bug report or indexing job no longer exists in workspace');
    }

    if (state.job.bugReportId && state.job.bugReportId !== payload.bugReportId) {
      throw new JobValidationError('Indexing job is associated with a different bug report');
    }

    if (payload.mode === 'regenerate') {
      if (!payload.targetPatchId) {
        throw new JobValidationError('AI_ANALYSIS regenerate job requires targetPatchId');
      }
      if (!state.targetPatch) {
        throw new JobValidationError(
          `Target patch proposal (${payload.targetPatchId}) not found in workspace`,
        );
      }
    }

    if (
      leaseOwner &&
      state.job.leaseOwner !== undefined &&
      (state.job.status !== 'PROCESSING' || state.job.leaseOwner !== leaseOwner)
    ) {
      throw new StaleLeaseError('Worker lease is no longer active for this AI analysis job');
    }

    if (state.job.cancelRequested || state.job.status === 'CANCELLED') {
      await this.options.store.markJobCancelled(
        payload.indexingJobId,
        'AI analysis job cancelled at safe point',
        payload.workspaceId,
      );
      throw new JobCancelledError('AI analysis job cancelled at safe point');
    }

    if (state.job.pauseRequested || state.job.status === 'PAUSED') {
      await this.options.store.markJobPaused(
        payload.indexingJobId,
        'AI analysis job paused at safe point',
        leaseOwner,
        payload.workspaceId,
      );
      throw new JobPausedError('AI analysis job paused at safe point');
    }

    if (state.bugReport.repositoryId !== null) {
      const repo = state.targetRepository;
      if (!repo) {
        throw new RepositoryDeselectedError('Target repository no longer exists');
      }
      if (repo.integrationStatus !== 'ACTIVE') {
        throw new IntegrationDisconnectedError('GitHub integration is disconnected or revoked');
      }
      if (repo.installationStatus !== 'ACTIVE') {
        throw new InstallationRevokedError('GitHub App installation is suspended or revoked');
      }
      if (!repo.selected) {
        throw new RepositoryDeselectedError('Target repository is no longer selected');
      }
    }

    return state;
  }

  private async retrieveAuthorizedChunks(
    workspaceId: string,
    repositoryId: string | null,
    queryText: string,
    parsedDiagnostics: ParsedDiagnosticContext,
    plan?: PlannerOutput,
  ): Promise<PipelineRetrievalResult> {
    const authorizedRepos = await this.options.store.listAuthorizedRepositories(
      workspaceId,
      repositoryId ?? undefined,
    );
    const staleContextWarning = buildBugStaleContextWarning(authorizedRepos);

    if (authorizedRepos.length === 0) {
      return {
        chunks: [],
        authorizedRepos,
        staleContextWarning,
        sources: [],
      };
    }

    const mergedQueryText = plan
      ? [queryText, ...plan.searchQueries.slice(0, 6), ...plan.targetSymbols.slice(0, 20)]
          .filter((part) => part.trim().length > 0)
          .join(' ')
      : queryText;

    const mergedDiagnostics: ParsedDiagnosticContext = plan
      ? {
          ...parsedDiagnostics,
          filePaths: Array.from(
            new Set([...parsedDiagnostics.filePaths, ...plan.candidateFilePaths.slice(0, 20)]),
          ),
        }
      : parsedDiagnostics;

    const tokens = tokenizeBugQuery(mergedQueryText, mergedDiagnostics);
    const lexicalCandidates =
      tokens.length > 0
        ? await this.options.store.listAuthorizedCodeChunks(workspaceId, {
            repositoryId: repositoryId ?? undefined,
            limit: MAX_LEXICAL_CANDIDATES,
            queryTokens: tokens,
          })
        : [];

    const lexicalRanked = lexicalCandidates
      .map((chunk) => ({
        chunk,
        lexicalScore: scoreChunkLexically(chunk, tokens, mergedDiagnostics.filePaths),
      }))
      .filter((entry) => entry.lexicalScore >= MIN_LEXICAL_SCORE)
      .sort((a, b) => b.lexicalScore - a.lexicalScore)
      .slice(0, MAX_RETRIEVED_CHUNKS * 2);

    let semanticRanked: Array<{ chunk: BugAnalysisCodeChunkRecord; similarity: number }> = [];
    if (this.options.embeddingProvider && queryText.trim().length > 0) {
      let embeddingResult: EmbeddingBatchResult | undefined;
      try {
        embeddingResult = await this.options.embeddingProvider.embedBatch([queryText]);
      } catch (error) {
        if (error instanceof AiConfigurationError) {
          throw error;
        }
        this.options.logger?.warn(
          {
            workspaceId,
            repositoryId,
            err: error instanceof Error ? error.message : String(error),
          },
          'Semantic embedding failed during AI_ANALYSIS; continuing with lexical and structural retrieval',
        );
      }

      const queryVector = embeddingResult?.embeddings[0];
      if (
        embeddingResult &&
        queryVector &&
        queryVector.length > 0 &&
        embeddingResult.dimension > 0
      ) {
        const semanticMatches = await this.options.store.searchSemanticChunks(workspaceId, {
          queryVector,
          embeddingModel: embeddingResult.model,
          embeddingDimension: embeddingResult.dimension,
          repositoryId: repositoryId ?? undefined,
          limit: MAX_RETRIEVED_CHUNKS * 2,
        });
        semanticRanked = semanticMatches
          .filter(
            (match) =>
              Number.isFinite(match.similarity) && match.similarity >= MIN_SEMANTIC_SIMILARITY,
          )
          .sort((a, b) => b.similarity - a.similarity);
      }
    }

    const fusedByRange = new Map<string, FusedChunkEntry>();
    const seenChunkIds = new Set<string>();
    const sourcesUsed = new Set<'lexical' | 'semantic' | 'structural'>();

    const addRank = (chunk: BugAnalysisCodeChunkRecord, rank: number) => {
      const rangeKey = `${chunk.codeFileId}:${chunk.startLine}:${chunk.endLine}`;
      const existing = fusedByRange.get(rangeKey);
      const increment = 1 / (RRF_K + rank);
      if (existing) {
        existing.score += increment;
      } else {
        fusedByRange.set(rangeKey, { chunk, score: increment });
      }
      seenChunkIds.add(chunk.id);
    };

    if (lexicalRanked.length > 0) {
      sourcesUsed.add('lexical');
    }
    lexicalRanked.forEach((entry, idx) => {
      addRank(entry.chunk, idx + 1);
    });
    if (semanticRanked.length > 0) {
      sourcesUsed.add('semantic');
    }
    semanticRanked.forEach((entry, idx) => {
      addRank(entry.chunk, idx + 1);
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
        const structuralChunks = await this.options.store.findStructuralExpansionChunks(
          workspaceId,
          {
            repositoryIds: repoIds,
            excludeChunkIds: [...seenChunkIds],
            symbolNames: [...symbolNames],
            filePathCandidates: [...filePathCandidates],
            limit: MAX_STRUCTURAL_EXPANSION,
          },
        );

        const limitedStructural = structuralChunks.slice(0, MAX_STRUCTURAL_EXPANSION);
        if (limitedStructural.length > 0) {
          sourcesUsed.add('structural');
        }
        limitedStructural.forEach((chunk, idx) => {
          addRank(chunk, idx + 1);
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
      .slice(0, MAX_RETRIEVED_CHUNKS)
      .map((entry) => ({
        ...entry.chunk,
        content: redactSensitiveContent(entry.chunk.content),
      }));

    return {
      chunks: sorted,
      authorizedRepos,
      staleContextWarning,
      sources: [...sourcesUsed],
    };
  }

  async processAiAnalysis(
    rawPayload: unknown,
    contextOrSignal?: AbortSignal | BugAnalysisContext,
  ): Promise<BugAnalysisProcessResult> {
    const { abortSignal, leaseOwner } = this.normalizeExecutionContext(contextOrSignal);
    const parsed = aiAnalysisJobPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new JobValidationError(`Invalid AI_ANALYSIS payload: ${parsed.error.message}`);
    }
    const payload: AiAnalysisJobPayload = parsed.data;

    const initialState = await this.assertSafePoint(payload, leaseOwner, abortSignal);
    const { bugReport } = initialState;

    const parsedDiagnostics = parseDiagnosticContext({
      title: bugReport.title,
      description: bugReport.description,
      stackTrace: bugReport.stackTrace,
      logs: bugReport.logs,
      testFailureOutput: bugReport.testFailureOutput,
    });

    const queryParts = [
      bugReport.title,
      bugReport.description ?? '',
      ...parsedDiagnostics.errors.map((err) => `${err.errorClass ?? ''} ${err.message}`.trim()),
      ...parsedDiagnostics.searchTerms,
    ].filter((part) => part.trim().length > 0);
    const queryText = queryParts.join(' ');

    const multiAgentBudget = this.options.multiAgent ?? loadAiMultiAgentConfig();
    const nowFn = this.options.nowFn ?? (() => new Date());

    const pipelineResult = await executeMultiAgentBugAnalysisPipeline({
      payload,
      initialState,
      parsedDiagnostics,
      budget: multiAgentBudget,
      chatProvider: this.options.chatProvider,
      logger: this.options.logger,
      abortSignal,
      leaseOwner,
      patchVerificationNotes: DEFAULT_PATCH_VERIFICATION_NOTES,
      nowFn,
      assertSafePoint: () => this.assertSafePoint(payload, leaseOwner, abortSignal),
      hasAuthorizedChunksPrecheck: async (repositoryId) => {
        const authorizedRepos = await this.options.store.listAuthorizedRepositories(
          payload.workspaceId,
          repositoryId ?? undefined,
        );
        if (authorizedRepos.length === 0) {
          return { authorizedRepos, hasChunks: false };
        }
        const precheckChunks = await this.options.store.listAuthorizedCodeChunks(
          payload.workspaceId,
          {
            repositoryId: repositoryId ?? undefined,
            limit: 1,
          },
        );
        return {
          authorizedRepos,
          hasChunks: precheckChunks.length > 0,
        };
      },
      retrieveAuthorizedChunks: (plan) =>
        this.retrieveAuthorizedChunks(
          payload.workspaceId,
          bugReport.repositoryId,
          queryText,
          parsedDiagnostics,
          plan,
        ),
      buildFallbackObservedEvidence: () =>
        buildFallbackObservedEvidence(parsedDiagnostics, {
          logs: bugReport.logs,
          testFailureOutput: bugReport.testFailureOutput,
        }),
    });

    await this.assertSafePoint(payload, leaseOwner, abortSignal);

    const commitResult = await this.options.store.commitBugAnalysis({
      workspaceId: payload.workspaceId,
      indexingJobId: payload.indexingJobId,
      bugReportId: payload.bugReportId,
      mode: payload.mode,
      targetPatchId: payload.targetPatchId,
      leaseOwner,
      severity: pipelineResult.severity,
      status: pipelineResult.status,
      baseCommitSha: pipelineResult.baseCommitSha,
      observedEvidence: pipelineResult.observedEvidence,
      suggestedNextStep: pipelineResult.suggestedNextStep,
      insufficientContext: pipelineResult.insufficientContext,
      staleContextWarning: pipelineResult.staleContextWarning,
      findings: pipelineResult.findings,
      patchProposal: pipelineResult.patchProposal,
      stageTraces: pipelineResult.stageTraces,
    });

    await this.publishBugStatusBestEffort({
      workspaceId: payload.workspaceId,
      bugReportId: payload.bugReportId,
      status: pipelineResult.status === 'ANALYZED' ? 'analyzed' : 'needs_more_context',
      severity: pipelineResult.severity,
      insufficientContext: pipelineResult.insufficientContext,
    });

    return {
      bugReportId: payload.bugReportId,
      status: pipelineResult.status,
      insufficientContext: pipelineResult.insufficientContext,
      staleContextWarning: pipelineResult.staleContextWarning,
      retrievedChunkCount: pipelineResult.retrievedChunkCount,
      findingsCount: pipelineResult.findings.length,
      patchProposalId: commitResult.patchProposalId,
      llmCalled: pipelineResult.llmCalled,
      runId: pipelineResult.runId,
      stageTracesCount: pipelineResult.stageTraces.length,
    };
  }
}
