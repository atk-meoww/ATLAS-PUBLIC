import {
  AiProviderError,
  AiRateLimitError,
  loadAiSdkConfig,
  type AiChatProvider,
  type EmbeddingProvider,
} from '@atlas/ai-sdk';
import { DEFAULT_QUEUE_LIMITS, type AiAnalysisJobPayload } from '@atlas/contracts';
import { encodeFloat32Vector, type PrismaClient } from '@atlas/database';
import { createLogger } from '@atlas/logger';
import type { CodeCitation } from '@atlas/shared-types';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyJobError,
  InstallationRevokedError,
  IntegrationDisconnectedError,
  JobValidationError,
  RepositoryDeselectedError,
} from '../indexing/backoff';
import { buildBullmqJobId, StaleLeaseError } from '../indexing/incremental-indexer';
import {
  createOptionalAiChatProvider,
  PrismaWorkerLeaseStore,
  RedisSlotLockManager,
  WorkerJobCoordinator,
  type RedisSlotClient,
} from '../workers/bullmq-runner';
import {
  buildBugFts5MatchQuery,
  BugAnalysisRunner,
  DEFAULT_PATCH_VERIFICATION_NOTES,
  PrismaWorkerBugAnalysisStore,
  type BugAnalysisAuthorizedRepo,
  type BugAnalysisCodeChunkRecord,
  type BugAnalysisContextState,
  type CommitBugAnalysisInput,
  type WorkerBugAnalysisStore,
} from './bug-analysis-runner';

class InMemoryRedisSlotClient implements RedisSlotClient {
  private readonly store = new Map<string, string>();

  async set(
    key: string,
    value: string,
    _expiryMode: 'PX',
    _time: number,
    _setMode: 'NX',
  ): Promise<'OK' | null> {
    if (this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return 'OK';
  }

  async eval(script: string, _numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    const key = String(args[0] ?? '');
    const token = String(args[1] ?? '');
    if (script.includes('DEL')) {
      if (this.store.get(key) === token) {
        this.store.delete(key);
        return 1;
      }
      return 0;
    }
    if (script.includes('PEXPIRE')) {
      return this.store.get(key) === token ? 1 : 0;
    }
    return 0;
  }
}

interface InMemoryBugState {
  context: BugAnalysisContextState;
  authorizedRepos: BugAnalysisAuthorizedRepo[];
  chunks: BugAnalysisCodeChunkRecord[];
  committed: CommitBugAnalysisInput[];
  patches: Map<
    string,
    {
      id: string;
      status: string;
      supersededById: string | null;
      repositoryId: string;
      baseCommitSha: string;
    }
  >;
}

function createChunk(
  overrides: Partial<BugAnalysisCodeChunkRecord> = {},
): BugAnalysisCodeChunkRecord {
  return {
    id: 'chunk-1',
    workspaceId: 'ws-1',
    repositoryId: 'repo-1',
    codeFileId: 'cf-1',
    repositoryFullName: 'acme/api',
    branch: 'main',
    commitSha: 'sha-indexed-1',
    filePath: 'src/auth/token.ts',
    chunkIndex: 0,
    startLine: 1,
    endLine: 40,
    content: [
      'export function verifyToken(token: string) {',
      '  if (!token) throw new TokenValidationError("missing");',
      '  return token.trim();',
      '}',
    ].join('\n'),
    symbols: ['verifyToken', 'TokenValidationError'],
    imports: ['./session'],
    references: ['TokenValidationError'],
    indexVersion: 'v1',
    embeddingModel: null,
    embeddingDimension: null,
    ...overrides,
  };
}

function createInMemoryBugStore(overrides?: {
  context?: Partial<BugAnalysisContextState>;
  bugReport?: Partial<BugAnalysisContextState['bugReport']>;
  job?: Partial<BugAnalysisContextState['job']>;
  targetRepository?: Partial<NonNullable<BugAnalysisContextState['targetRepository']>> | null;
  authorizedRepos?: BugAnalysisAuthorizedRepo[];
  chunks?: BugAnalysisCodeChunkRecord[];
}): { store: WorkerBugAnalysisStore; state: InMemoryBugState } {
  const defaultTargetRepo: NonNullable<BugAnalysisContextState['targetRepository']> = {
    id: 'repo-1',
    workspaceId: 'ws-1',
    fullName: 'acme/api',
    defaultBranch: 'main',
    selected: true,
    installationStatus: 'ACTIVE',
    integrationStatus: 'ACTIVE',
    lastKnownCommitSha: 'sha-indexed-1',
    lastIndexedCommitSha: 'sha-indexed-1',
  };

  const targetRepository =
    overrides?.targetRepository === null
      ? null
      : { ...defaultTargetRepo, ...(overrides?.targetRepository ?? {}) };

  const context: BugAnalysisContextState = {
    job: {
      id: 'job-ai-1',
      workspaceId: 'ws-1',
      status: 'PROCESSING',
      cancelRequested: false,
      pauseRequested: false,
      leaseOwner: 'worker-1',
      bugReportId: 'bug-1',
      ...(overrides?.job ?? {}),
    },
    bugReport: {
      id: 'bug-1',
      workspaceId: 'ws-1',
      repositoryId: 'repo-1',
      title: 'TokenValidationError in verifyToken',
      description: 'Auth fails when whitespace surrounds token',
      stackTrace: 'TokenValidationError: missing\n    at verifyToken (src/auth/token.ts:12:5)',
      logs: null,
      testFailureOutput: null,
      metadata: null,
      severity: 'high',
      status: 'ANALYZING',
      baseCommitSha: null,
      ...(overrides?.bugReport ?? {}),
    },
    targetRepository,
    targetPatch: null,
    ...(overrides?.context ?? {}),
  };

  const state: InMemoryBugState = {
    context,
    authorizedRepos: overrides?.authorizedRepos ?? [
      {
        id: 'repo-1',
        workspaceId: 'ws-1',
        fullName: 'acme/api',
        defaultBranch: 'main',
        lastKnownCommitSha: 'sha-indexed-1',
        lastIndexedCommitSha: 'sha-indexed-1',
      },
    ],
    chunks: overrides?.chunks ?? [createChunk()],
    committed: [],
    patches: new Map(),
  };

  let patchSeq = 0;

  const store: WorkerBugAnalysisStore = {
    getAnalysisContext: async ({ workspaceId, bugReportId, indexingJobId }) => {
      if (
        state.context.bugReport.workspaceId !== workspaceId ||
        state.context.bugReport.id !== bugReportId ||
        state.context.job.id !== indexingJobId
      ) {
        return null;
      }
      return {
        ...state.context,
        job: { ...state.context.job },
        bugReport: { ...state.context.bugReport },
        targetRepository: state.context.targetRepository
          ? { ...state.context.targetRepository }
          : null,
        targetPatch: state.context.targetPatch ? { ...state.context.targetPatch } : null,
      };
    },
    listAuthorizedRepositories: async (workspaceId, repositoryId) =>
      state.authorizedRepos.filter(
        (repo) => repo.workspaceId === workspaceId && (!repositoryId || repo.id === repositoryId),
      ),
    listAuthorizedCodeChunks: async (workspaceId, options) =>
      state.chunks.filter(
        (chunk) =>
          chunk.workspaceId === workspaceId &&
          (!options?.repositoryId || chunk.repositoryId === options.repositoryId),
      ),
    searchSemanticChunks: async () => [],
    findStructuralExpansionChunks: async () => [],
    markJobCancelled: async () => {
      state.context.job.status = 'CANCELLED';
      state.context.job.cancelRequested = true;
    },
    markJobPaused: async () => {
      state.context.job.status = 'PAUSED';
      state.context.job.pauseRequested = true;
    },
    commitBugAnalysis: async (input) => {
      if (
        input.leaseOwner &&
        (state.context.job.status !== 'PROCESSING' ||
          state.context.job.leaseOwner !== input.leaseOwner)
      ) {
        throw new StaleLeaseError('Worker lease lost before AI analysis commit');
      }
      state.committed.push(input);
      state.context.job.status = 'COMPLETED';
      state.context.job.leaseOwner = null;
      state.context.bugReport.status = input.status;

      let patchProposalId: string | null = null;
      if (input.patchProposal) {
        patchProposalId = `patch-${++patchSeq}`;
        state.patches.set(patchProposalId, {
          id: patchProposalId,
          status: 'PREVIEW',
          supersededById: null,
          repositoryId: input.patchProposal.repositoryId,
          baseCommitSha: input.patchProposal.baseCommitSha,
        });
        if (input.mode === 'regenerate' && input.targetPatchId) {
          const oldPatch = state.patches.get(input.targetPatchId);
          if (oldPatch) {
            oldPatch.status = 'STALE';
            oldPatch.supersededById = patchProposalId;
          }
        }
      } else if (input.mode === 'regenerate' && input.targetPatchId) {
        const oldPatch = state.patches.get(input.targetPatchId);
        if (oldPatch) {
          oldPatch.status = 'STALE';
        }
      }

      return { patchProposalId };
    },
  };

  return { store, state };
}

function validCitation(overrides: Partial<CodeCitation> = {}): CodeCitation {
  return {
    repository: 'acme/api',
    branch: 'main',
    commitSha: 'sha-indexed-1',
    filePath: 'src/auth/token.ts',
    startLine: 1,
    endLine: 15,
    ...overrides,
  };
}

describe('BugAnalysisRunner (Phase 6 Wave 2)', () => {
  it('analyzes bug report with stale warning, validates both observedEvidence and BugFinding citations, redacts secrets, and creates PREVIEW/NOT_RUN patch', async () => {
    const { store, state } = createInMemoryBugStore({
      targetRepository: {
        lastIndexedCommitSha: 'sha-indexed-1',
        lastKnownCommitSha: 'sha-latest-2',
      },
      authorizedRepos: [
        {
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          lastIndexedCommitSha: 'sha-indexed-1',
          lastKnownCommitSha: 'sha-latest-2',
        },
      ],
    });

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'high' as const,
          observedEvidence: [
            {
              kind: 'code_excerpt' as const,
              summary: 'Token validation with secret API_KEY=ghp_' + 'supersecret1234567890123456',
              excerpt: 'const API_KEY = "sk-' + 'proj-secret12345678901234567890"; verifyToken(token)',
              citation: validCitation({ excerpt: 'API_KEY=my-secret-value-999' }),
            },
            {
              kind: 'stack_frame' as const,
              summary: 'Hallucinated citation should be dropped',
              excerpt: 'at verifyToken (src/auth/token.ts:12:5)',
              citation: validCitation({ filePath: 'src/nonexistent.ts' }),
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Whitespace token rejected (API_KEY=secret-in-title)',
              hypothesis: 'Whitespace-only token passes truthy check before trim',
              confidence: 0.85,
              supportingEvidence: ['Stack frame points to src/auth/token.ts:12'],
              contradictingEvidence: ['None observed'],
              verificationStep: 'Run unit tests on verifyToken with whitespace input',
              citations: [
                validCitation({ startLine: 1, endLine: 4 }),
                validCitation({ filePath: 'src/hallucinated.ts', startLine: 1, endLine: 2 }),
              ],
            },
          ],
          suggestedNextStep: 'Add unit test for whitespace token handling in verifyToken',
          insufficientContext: false,
          patchPreview: {
            title: 'Trim token before empty check',
            summary: 'Check trimmed token length in verifyToken',
            unifiedDiff: [
              '--- a/src/auth/token.ts',
              '+++ b/src/auth/token.ts',
              '@@ -1,4 +1,5 @@',
              ' export function verifyToken(token: string) {',
              '-  if (!token) throw new TokenValidationError("missing");',
              '+  const trimmed = token.trim();',
              '+  if (!trimmed) throw new TokenValidationError("missing");',
              '   return token.trim();',
              ' }',
            ].join('\n'),
            affectedFiles: ['ignored-by-validator.ts'],
          },
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(result.llmCalled).toBe(true);
    expect(result.status).toBe('ANALYZED');
    expect(result.insufficientContext).toBe(false);
    expect(result.staleContextWarning).toContain('sha-indexed-1');
    expect(result.staleContextWarning).toContain('sha-latest-2');
    expect(result.findingsCount).toBe(1);
    expect(result.patchProposalId).toBe('patch-1');

    const commit = state.committed[0]!;
    expect(commit.observedEvidence).toHaveLength(2);
    expect(commit.observedEvidence[0]?.citation).toBeDefined();
    expect(commit.observedEvidence[0]?.summary).not.toContain('ghp_supersecret');
    expect(commit.observedEvidence[0]?.excerpt).not.toContain('sk-proj-secret');
    expect(commit.observedEvidence[0]?.citation?.excerpt).not.toContain('my-secret-value-999');
    expect(commit.observedEvidence[1]?.citation).toBeUndefined();

    expect(commit.findings[0]?.title).not.toContain('secret-in-title');
    expect(commit.findings[0]?.citations).toHaveLength(1);
    expect(commit.findings[0]?.citations[0]?.filePath).toBe('src/auth/token.ts');

    expect(commit.patchProposal).not.toBeNull();
    expect(commit.patchProposal?.baseCommitSha).toBe('sha-indexed-1');
    expect(commit.patchProposal?.targetBranch).toBe('main');
    expect(commit.patchProposal?.affectedFiles).toEqual(['src/auth/token.ts']);
    expect(commit.patchProposal?.verificationNotes).toBe(DEFAULT_PATCH_VERIFICATION_NOTES);
    expect(state.patches.get('patch-1')?.status).toBe('PREVIEW');
  });

  it('supports regenerate mode linking old patch supersededById and marking old patch STALE via PrismaWorkerBugAnalysisStore', async () => {
    const patches = new Map<
      string,
      {
        id: string;
        bugReportId: string;
        workspaceId: string;
        repositoryId: string;
        baseCommitSha: string;
        targetBranch: string;
        status: string;
        supersededById: string | null;
      }
    >([
      [
        'patch-old',
        {
          id: 'patch-old',
          bugReportId: 'bug-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          baseCommitSha: 'sha-old',
          targetBranch: 'main',
          status: 'PREVIEW',
          supersededById: null,
        },
      ],
    ]);

    const bugReports = new Map<string, Record<string, unknown>>([
      [
        'bug-1',
        {
          id: 'bug-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          title: 'TokenValidationError in verifyToken',
          description: null,
          stackTrace: 'at verifyToken (src/auth/token.ts:12:5)',
          logs: null,
          testFailureOutput: null,
          metadata: null,
          severity: 'MEDIUM',
          status: 'ANALYZING',
          baseCommitSha: 'sha-old',
        },
      ],
    ]);

    const jobs = new Map<string, Record<string, unknown>>([
      [
        'job-regen-1',
        {
          id: 'job-regen-1',
          workspaceId: 'ws-1',
          status: 'PROCESSING',
          cancelRequested: false,
          pauseRequested: false,
          leaseOwner: 'worker-regen',
          bugReportId: 'bug-1',
        },
      ],
    ]);

    const findings: Array<Record<string, unknown>> = [];
    let createdPatchSeq = 0;

    const fakePrisma = {
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
      indexingJob: {
        findFirst: async ({ where }: { where: { id: string; workspaceId: string } }) => {
          const row = jobs.get(where.id);
          return row && row.workspaceId === where.workspaceId ? row : null;
        },
        findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = jobs.get(String(where.id));
          if (
            !row ||
            row.workspaceId !== where.workspaceId ||
            row.status !== where.status ||
            row.leaseOwner !== where.leaseOwner ||
            row.cancelRequested !== where.cancelRequested ||
            row.pauseRequested !== where.pauseRequested
          ) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      bugReport: {
        findFirst: async ({ where }: { where: { id: string; workspaceId: string } }) => {
          const row = bugReports.get(where.id);
          return row && row.workspaceId === where.workspaceId ? row : null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = bugReports.get(String(where.id));
          if (!row || row.workspaceId !== where.workspaceId) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      githubRepository: {
        findFirst: async () => ({
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          selected: true,
          lastKnownCommitSha: 'sha-new-2',
          lastIndexedCommitSha: 'sha-new-2',
          installation: {
            status: 'ACTIVE',
            integration: { status: 'ACTIVE' },
          },
        }),
        findMany: async () => [
          {
            id: 'repo-1',
            workspaceId: 'ws-1',
            fullName: 'acme/api',
            defaultBranch: 'main',
            lastKnownCommitSha: 'sha-new-2',
            lastIndexedCommitSha: 'sha-new-2',
          },
        ],
      },
      codeChunk: {
        findMany: async () => [
          {
            ...createChunk({ commitSha: 'sha-new-2' }),
            repository: { fullName: 'acme/api' },
          },
        ],
      },
      bugFinding: {
        deleteMany: async () => {
          findings.length = 0;
          return { count: 0 };
        },
        createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
          findings.push(...data);
          return { count: data.length };
        },
      },
      patchProposal: {
        findFirst: async ({
          where,
        }: {
          where: { id: string; workspaceId: string; bugReportId: string };
        }) => {
          const row = patches.get(where.id);
          return row &&
            row.workspaceId === where.workspaceId &&
            row.bugReportId === where.bugReportId
            ? row
            : null;
        },
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const id = `patch-new-${++createdPatchSeq}`;
          patches.set(id, {
            id,
            bugReportId: String(data.bugReportId),
            workspaceId: String(data.workspaceId),
            repositoryId: String(data.repositoryId),
            baseCommitSha: String(data.baseCommitSha),
            targetBranch: String(data.targetBranch),
            status: String(data.status),
            supersededById: null,
          });
          return { id };
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: string; workspaceId: string; bugReportId: string };
          data: Record<string, unknown>;
        }) => {
          const row = patches.get(where.id);
          if (
            !row ||
            row.workspaceId !== where.workspaceId ||
            row.bugReportId !== where.bugReportId
          ) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const prismaStore = new PrismaWorkerBugAnalysisStore(fakePrisma);
    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'high' as const,
          observedEvidence: [
            {
              kind: 'code_excerpt' as const,
              summary: 'Token validation check',
              excerpt: 'if (!token)',
              citation: validCitation({ commitSha: 'sha-new-2', startLine: 1, endLine: 4 }),
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Whitespace handling',
              hypothesis: 'Trim before falsy check',
              confidence: 0.9,
              supportingEvidence: ['Line 2 checks !token'],
              contradictingEvidence: [],
              verificationStep: 'Add unit test',
              citations: [validCitation({ commitSha: 'sha-new-2', startLine: 1, endLine: 4 })],
            },
          ],
          suggestedNextStep: 'Verify locally',
          insufficientContext: false,
          patchPreview: {
            title: 'Regenerated fix for sha-new-2',
            summary: 'Trim token first',
            unifiedDiff: [
              '--- a/src/auth/token.ts',
              '+++ b/src/auth/token.ts',
              '@@ -1,3 +1,4 @@',
              ' export function verifyToken(token: string) {',
              '+  token = token.trim();',
              '   if (!token) throw new TokenValidationError("missing");',
              '   return token.trim();',
            ].join('\n'),
            affectedFiles: ['src/auth/token.ts'],
          },
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store: prismaStore,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-regen-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'regenerate',
        targetPatchId: 'patch-old',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-regen' },
    );

    expect(result.patchProposalId).toBe('patch-new-1');
    expect(patches.get('patch-new-1')?.status).toBe('PREVIEW');
    expect(patches.get('patch-new-1')?.baseCommitSha).toBe('sha-new-2');
    expect(patches.get('patch-old')?.status).toBe('STALE');
    expect(patches.get('patch-old')?.supersededById).toBe('patch-new-1');
    expect(jobs.get('job-regen-1')?.status).toBe('COMPLETED');
    expect(bugReports.get('bug-1')?.status).toBe('ANALYZED');
  });

  it('allows PatchProposal when repositoryId is null and retrieved chunks resolve unambiguously to one active selected repo, but declines when multiple repos match', async () => {
    const validDiff = [
      '--- a/src/auth/token.ts',
      '+++ b/src/auth/token.ts',
      '@@ -1,2 +1,2 @@',
      ' export function verifyToken(token: string) {',
      '-  if (!token) throw new TokenValidationError("missing");',
      '+  if (!token.trim()) throw new TokenValidationError("missing");',
    ].join('\n');

    const singleRepoSetup = createInMemoryBugStore({
      bugReport: { repositoryId: null },
      targetRepository: null,
      authorizedRepos: [
        {
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          lastKnownCommitSha: 'sha-indexed-1',
          lastIndexedCommitSha: 'sha-indexed-1',
        },
        {
          id: 'repo-2',
          workspaceId: 'ws-1',
          fullName: 'acme/web',
          defaultBranch: 'main',
          lastKnownCommitSha: 'sha-web-1',
          lastIndexedCommitSha: 'sha-web-1',
        },
      ],
      chunks: [createChunk({ repositoryId: 'repo-1', repositoryFullName: 'acme/api' })],
    });

    const singleChat: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'medium' as const,
          observedEvidence: [],
          hypotheses: [
            {
              rank: 1,
              title: 'Whitespace check',
              hypothesis: 'Check trimmed value',
              confidence: 0.7,
              supportingEvidence: ['token.ts'],
              contradictingEvidence: [],
              verificationStep: 'Run tests',
              citations: [validCitation({ startLine: 1, endLine: 4 })],
            },
          ],
          suggestedNextStep: 'Verify verifyToken',
          insufficientContext: false,
          patchPreview: {
            title: 'Trim token',
            summary: 'Fix verifyToken',
            unifiedDiff: validDiff,
            affectedFiles: ['src/auth/token.ts'],
          },
        },
      })),
    };

    const singleRunner = new BugAnalysisRunner({
      store: singleRepoSetup.store,
      chatProvider: singleChat,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const singleResult = await singleRunner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(singleResult.status).toBe('ANALYZED');
    expect(singleResult.patchProposalId).toBe('patch-1');
    expect(singleRepoSetup.state.committed[0]?.patchProposal?.repositoryId).toBe('repo-1');

    const multiRepoSetup = createInMemoryBugStore({
      bugReport: { repositoryId: null },
      targetRepository: null,
      authorizedRepos: [
        {
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          lastKnownCommitSha: 'sha-indexed-1',
          lastIndexedCommitSha: 'sha-indexed-1',
        },
        {
          id: 'repo-2',
          workspaceId: 'ws-1',
          fullName: 'acme/web',
          defaultBranch: 'main',
          lastKnownCommitSha: 'sha-web-1',
          lastIndexedCommitSha: 'sha-web-1',
        },
      ],
      chunks: [
        createChunk({ id: 'chunk-1', repositoryId: 'repo-1', repositoryFullName: 'acme/api' }),
        createChunk({
          id: 'chunk-2',
          repositoryId: 'repo-2',
          codeFileId: 'cf-2',
          repositoryFullName: 'acme/web',
          commitSha: 'sha-web-1',
          filePath: 'src/auth/client-token.ts',
          content: 'export function verifyToken(t: string) { return t; }',
        }),
      ],
    });

    const multiRunner = new BugAnalysisRunner({
      store: multiRepoSetup.store,
      chatProvider: singleChat,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const multiResult = await multiRunner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(multiResult.status).toBe('ANALYZED');
    expect(multiResult.findingsCount).toBe(1);
    expect(multiResult.patchProposalId).toBeNull();
    expect(multiRepoSetup.state.committed[0]?.patchProposal).toBeNull();
  });

  it('rejects unsafe unifiedDiff (traversal, absolute path, UNC, .git) without storing PatchProposal', async () => {
    const unsafeDiffs = [
      '--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1,1 +1,1 @@\n-old\n+new',
      '--- /etc/passwd\n+++ /etc/passwd\n@@ -1,1 +1,1 @@\n-old\n+new',
      '--- a/.git/config\n+++ b/.git/config\n@@ -1,1 +1,1 @@\n-old\n+new',
      '--- \\\\server\\share\\file.ts\n+++ b/src/auth/token.ts\n@@ -1,1 +1,1 @@\n-old\n+new',
    ];

    for (const unsafeDiff of unsafeDiffs) {
      const { store, state } = createInMemoryBugStore();
      const chatProvider: AiChatProvider = {
        providerName: 'openai',
        model: 'gpt-4o-mini',
        generateStructured: vi.fn(async () => ({
          model: 'gpt-4o-mini',
          data: {
            severity: 'high' as const,
            observedEvidence: [],
            hypotheses: [
              {
                rank: 1,
                title: 'Unsafe patch candidate',
                hypothesis: 'Hypothesis',
                confidence: 0.6,
                supportingEvidence: ['trace'],
                contradictingEvidence: [],
                verificationStep: 'Check file',
                citations: [validCitation({ startLine: 1, endLine: 4 })],
              },
            ],
            suggestedNextStep: 'Inspect verifyToken',
            insufficientContext: false,
            patchPreview: {
              title: 'Unsafe diff',
              summary: 'Should be rejected',
              unifiedDiff: unsafeDiff,
              affectedFiles: ['src/auth/token.ts'],
            },
          },
        })),
      };

      const runner = new BugAnalysisRunner({
        store,
        chatProvider,
        limits: DEFAULT_QUEUE_LIMITS,
      });

      const result = await runner.processAiAnalysis(
        {
          indexingJobId: 'job-ai-1',
          workspaceId: 'ws-1',
          bugReportId: 'bug-1',
          mode: 'analyze',
          actorUserId: 'user-1',
        },
        { leaseOwner: 'worker-1' },
      );

      expect(result.patchProposalId).toBeNull();
      expect(state.committed[0]?.patchProposal).toBeNull();
      expect(state.committed[0]?.suggestedNextStep).toContain('failed safety validation');
    }
  });

  it('marks BugReport NEEDS_MORE_CONTEXT without calling LLM when 0 chunks are retrieved', async () => {
    const { store, state } = createInMemoryBugStore({
      chunks: [],
    });

    const generateStructured = vi.fn();
    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured,
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(generateStructured).not.toHaveBeenCalled();
    expect(result.llmCalled).toBe(false);
    expect(result.status).toBe('NEEDS_MORE_CONTEXT');
    expect(result.insufficientContext).toBe(true);
    expect(result.patchProposalId).toBeNull();
    expect(state.committed[0]?.suggestedNextStep).toContain('src/auth/token.ts');
    expect(state.committed[0]?.observedEvidence.length).toBeGreaterThanOrEqual(2);
    expect(state.committed[0]?.observedEvidence[0]).toMatchObject({
      kind: 'log',
      summary: 'Observed TokenValidationError in diagnostic input',
    });
    expect(state.committed[0]?.observedEvidence[1]).toMatchObject({
      kind: 'stack_frame',
      summary: 'Stack frame at src/auth/token.ts:12',
    });
  });

  it('declines PatchProposal and sets NEEDS_MORE_CONTEXT when target repository commit SHA is null', async () => {
    const { store, state } = createInMemoryBugStore({
      targetRepository: {
        lastIndexedCommitSha: null,
        lastKnownCommitSha: null,
      },
      authorizedRepos: [
        {
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          lastIndexedCommitSha: null,
          lastKnownCommitSha: null,
        },
      ],
    });

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'medium' as const,
          observedEvidence: [],
          hypotheses: [],
          suggestedNextStep: 'Sync repository commit SHA first',
          insufficientContext: false,
          patchPreview: {
            title: 'Should be declined',
            summary: 'No commit SHA',
            unifiedDiff:
              '--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1,1 +1,1 @@\n-a\n+b',
            affectedFiles: ['src/auth/token.ts'],
          },
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(result.status).toBe('NEEDS_MORE_CONTEXT');
    expect(result.insufficientContext).toBe(true);
    expect(result.patchProposalId).toBeNull();
    expect(state.committed[0]?.patchProposal).toBeNull();
  });

  it('throws permanent policy errors when repository is deselected, installation revoked, or integration disconnected', async () => {
    const deselected = createInMemoryBugStore({
      targetRepository: { selected: false },
    });
    const deselectedRunner = new BugAnalysisRunner({
      store: deselected.store,
      limits: DEFAULT_QUEUE_LIMITS,
    });
    await expect(
      deselectedRunner.processAiAnalysis(
        {
          indexingJobId: 'job-ai-1',
          workspaceId: 'ws-1',
          bugReportId: 'bug-1',
          mode: 'analyze',
          actorUserId: 'user-1',
        },
        { leaseOwner: 'worker-1' },
      ),
    ).rejects.toBeInstanceOf(RepositoryDeselectedError);
    expect(classifyJobError(new RepositoryDeselectedError()).kind).toBe('permanent');

    const revoked = createInMemoryBugStore({
      targetRepository: { installationStatus: 'REVOKED' },
    });
    const revokedRunner = new BugAnalysisRunner({
      store: revoked.store,
      limits: DEFAULT_QUEUE_LIMITS,
    });
    await expect(
      revokedRunner.processAiAnalysis(
        {
          indexingJobId: 'job-ai-1',
          workspaceId: 'ws-1',
          bugReportId: 'bug-1',
          mode: 'analyze',
          actorUserId: 'user-1',
        },
        { leaseOwner: 'worker-1' },
      ),
    ).rejects.toBeInstanceOf(InstallationRevokedError);
    expect(classifyJobError(new InstallationRevokedError()).kind).toBe('permanent');

    const disconnected = createInMemoryBugStore({
      targetRepository: { integrationStatus: 'DISCONNECTED' },
    });
    const disconnectedRunner = new BugAnalysisRunner({
      store: disconnected.store,
      limits: DEFAULT_QUEUE_LIMITS,
    });
    await expect(
      disconnectedRunner.processAiAnalysis(
        {
          indexingJobId: 'job-ai-1',
          workspaceId: 'ws-1',
          bugReportId: 'bug-1',
          mode: 'analyze',
          actorUserId: 'user-1',
        },
        { leaseOwner: 'worker-1' },
      ),
    ).rejects.toBeInstanceOf(IntegrationDisconnectedError);
    expect(classifyJobError(new IntegrationDisconnectedError()).kind).toBe('permanent');
  });

  it('fences zombie-lease commits with StaleLeaseError so zero BugReport/BugFinding/PatchProposal writes occur and new owner job stays untouched', async () => {
    const jobs = new Map<string, Record<string, unknown>>([
      [
        'job-zombie-ai',
        {
          id: 'job-zombie-ai',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'QUEUED',
          attempts: 0,
          maxAttempts: 4,
          cancelRequested: false,
          pauseRequested: false,
          startedAt: null,
          completedAt: null,
          syncRunId: null,
          bugReportId: 'bug-1',
          idempotencyKey: 'ws-1:bug:bug-1:analyze:latest:AI_ANALYSIS',
          bullmqJobId: buildBullmqJobId('job-zombie-ai', 0),
          dispatchGeneration: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          isPermanentFailure: false,
        },
      ],
    ]);
    const bugReports = new Map<string, Record<string, unknown>>([
      [
        'bug-1',
        {
          id: 'bug-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          createdByUserId: 'user-1',
          title: 'TokenValidationError in verifyToken',
          description: null,
          stackTrace: 'at verifyToken (src/auth/token.ts:12:5)',
          logs: null,
          testFailureOutput: null,
          metadata: null,
          severity: 'MEDIUM',
          status: 'ANALYZING',
          baseCommitSha: null,
        },
      ],
    ]);
    const findings: Array<Record<string, unknown>> = [];
    const patches: Array<Record<string, unknown>> = [];

    const matchesWhere = (
      row: Record<string, unknown>,
      where: Record<string, unknown>,
    ): boolean => {
      for (const [k, cond] of Object.entries(where)) {
        if (k === 'OR' && Array.isArray(cond)) {
          if (!cond.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) {
            return false;
          }
          continue;
        }
        if (cond === undefined) continue;
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
          const obj = cond as Record<string, unknown>;
          if ('in' in obj && Array.isArray(obj.in)) {
            if (!obj.in.includes(row[k])) return false;
            continue;
          }
          if ('notIn' in obj && Array.isArray(obj.notIn)) {
            if (obj.notIn.includes(row[k])) return false;
            continue;
          }
          if ('lt' in obj && obj.lt instanceof Date) {
            const val = row[k];
            if (!(val instanceof Date) || val.getTime() >= obj.lt.getTime()) return false;
            continue;
          }
        }
        if (row[k] !== cond) return false;
      }
      return true;
    };

    const fakePrisma = {
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
      indexingJob: {
        findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          Array.from(jobs.values()).find((j) => matchesWhere(j, where)) ?? null,
        findMany: async ({ where }: { where: Record<string, unknown> }) =>
          Array.from(jobs.values())
            .filter((j) => matchesWhere(j, where))
            .map((j) => ({ ...j, bugReport: { createdByUserId: 'user-1' }, syncRun: null })),
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const row of jobs.values()) {
            if (matchesWhere(row, where)) {
              for (const [k, v] of Object.entries(data)) {
                if (v === undefined) continue;
                if (
                  v &&
                  typeof v === 'object' &&
                  !Array.isArray(v) &&
                  !(v instanceof Date) &&
                  'increment' in v
                ) {
                  row[k] = Number(row[k] ?? 0) + (v as { increment: number }).increment;
                } else {
                  row[k] = v;
                }
              }
              count += 1;
            }
          }
          return { count };
        },
      },
      bugReport: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          Array.from(bugReports.values()).find((b) => matchesWhere(b, where)) ?? null,
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const row of bugReports.values()) {
            if (matchesWhere(row, where)) {
              Object.assign(row, data);
              count += 1;
            }
          }
          return { count };
        },
      },
      githubRepository: {
        findFirst: async () => ({
          id: 'repo-1',
          workspaceId: 'ws-1',
          fullName: 'acme/api',
          defaultBranch: 'main',
          selected: true,
          lastKnownCommitSha: 'sha-indexed-1',
          lastIndexedCommitSha: 'sha-indexed-1',
          installation: {
            status: 'ACTIVE',
            integration: { status: 'ACTIVE' },
          },
        }),
        findMany: async () => [
          {
            id: 'repo-1',
            workspaceId: 'ws-1',
            fullName: 'acme/api',
            defaultBranch: 'main',
            lastKnownCommitSha: 'sha-indexed-1',
            lastIndexedCommitSha: 'sha-indexed-1',
          },
        ],
      },
      codeChunk: {
        findMany: async () => [
          {
            ...createChunk(),
            repository: { fullName: 'acme/api' },
          },
        ],
      },
      bugFinding: {
        deleteMany: async () => ({ count: 0 }),
        createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
          findings.push(...data);
          return { count: data.length };
        },
      },
      patchProposal: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          patches.push(data);
          return { id: 'patch-zombie' };
        },
      },
    } as unknown as PrismaClient;

    const analysisStore = new PrismaWorkerBugAnalysisStore(fakePrisma);
    const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);
    const markPermSpy = vi.spyOn(leaseStore, 'markAiAnalysisFailed');
    const nowMs = Date.now();
    const coordinator = new WorkerJobCoordinator({
      leaseStore,
      slotLocks: new RedisSlotLockManager(new InMemoryRedisSlotClient()),
      limits: DEFAULT_QUEUE_LIMITS,
      leaseDurationMs: 1_000,
      heartbeatIntervalMs: 60_000,
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
      nowFn: () => nowMs,
    });

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'high' as const,
          observedEvidence: [],
          hypotheses: [
            {
              rank: 1,
              title: 'Hypothesis',
              hypothesis: 'Detail',
              confidence: 0.7,
              supportingEvidence: ['trace'],
              contradictingEvidence: [],
              verificationStep: 'verify',
              citations: [validCitation({ startLine: 1, endLine: 4 })],
            },
          ],
          suggestedNextStep: 'Check',
          insufficientContext: false,
          patchPreview: null,
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store: analysisStore,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const origCommit = analysisStore.commitBugAnalysis.bind(analysisStore);
    vi.spyOn(analysisStore, 'commitBugAnalysis').mockImplementationOnce(async (input) => {
      const job = jobs.get('job-zombie-ai')!;
      job.leaseExpiresAt = new Date(nowMs - 5_000);
      await coordinator.reclaimExpiredLeases(
        {
          resolvePayload: async ({ fallbackPayload }) => fallbackPayload,
          requeueJob: async () => {},
        },
        new Date(nowMs),
      );
      await leaseStore.acquireJobAttempt({
        indexingJobId: 'job-zombie-ai',
        bullmqJobId: buildBullmqJobId('job-zombie-ai', 1),
        leaseOwner: 'worker-2-active',
        leaseExpiresAt: new Date(nowMs + 60_000),
      });
      return origCommit(input);
    });

    const payload: AiAnalysisJobPayload = {
      indexingJobId: 'job-zombie-ai',
      workspaceId: 'ws-1',
      bugReportId: 'bug-1',
      mode: 'analyze',
      actorUserId: 'user-1',
    };

    const res = await coordinator.executeWithLeaseAndSlot(
      { id: buildBullmqJobId('job-zombie-ai', 0), data: payload, moveToDelayed: vi.fn() },
      'tok-zombie-ai',
      {
        indexingJobId: 'job-zombie-ai',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        slotPrefix: 'atlas:slot:ai:workspace:ws-1',
        maxSlots: 2,
      },
      ({ abortSignal, leaseOwner }) =>
        runner.processAiAnalysis(payload, { abortSignal, leaseOwner }),
    );

    expect(res).toBeUndefined();
    expect(markPermSpy).not.toHaveBeenCalled();
    expect(bugReports.get('bug-1')?.status).toBe('ANALYZING');
    expect(findings).toHaveLength(0);
    expect(patches).toHaveLength(0);
    expect(jobs.get('job-zombie-ai')?.status).toBe('PROCESSING');
    expect(jobs.get('job-zombie-ai')?.leaseOwner).toBe('worker-2-active');
  });

  it('transitions BugReport.status to FAILED via markAiAnalysisFailed on AiConfigurationError, non-retryable AiProviderError, and exhausted transient failures', async () => {
    const createCoordinatorHarness = (maxAttempts = 2) => {
      const jobs = new Map<string, Record<string, unknown>>([
        [
          'job-ai-fail',
          {
            id: 'job-ai-fail',
            workspaceId: 'ws-1',
            jobType: 'AI_ANALYSIS',
            status: 'QUEUED',
            attempts: 0,
            maxAttempts,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: null,
            completedAt: null,
            syncRunId: null,
            bugReportId: 'bug-fail-1',
            idempotencyKey: 'ws-1:bug:bug-fail-1:analyze:latest:AI_ANALYSIS',
            bullmqJobId: buildBullmqJobId('job-ai-fail', 0),
            dispatchGeneration: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            lastHeartbeatAt: null,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            isPermanentFailure: false,
          },
        ],
      ]);
      const bugReports = new Map<string, Record<string, unknown>>([
        [
          'bug-fail-1',
          {
            id: 'bug-fail-1',
            workspaceId: 'ws-1',
            status: 'ANALYZING',
          },
        ],
      ]);

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findUnique: async ({ where }: { where: { id: string } }) => {
            const row = jobs.get(where.id);
            return row ? { ...row } : null;
          },
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            const row = jobs.get(String(where.id));
            if (!row) return { count: 0 };
            if (where.leaseOwner && row.leaseOwner !== where.leaseOwner) return { count: 0 };
            for (const [k, v] of Object.entries(data)) {
              if (v === undefined) continue;
              if (v && typeof v === 'object' && 'increment' in v) {
                row[k] = Number(row[k] ?? 0) + (v as { increment: number }).increment;
              } else {
                row[k] = v;
              }
            }
            return { count: 1 };
          },
        },
        bugReport: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            const row = bugReports.get(String(where.id));
            if (!row || (where.workspaceId && row.workspaceId !== where.workspaceId)) {
              return { count: 0 };
            }
            Object.assign(row, data);
            return { count: 1 };
          },
        },
      } as unknown as PrismaClient;

      const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);
      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks: new RedisSlotLockManager(new InMemoryRedisSlotClient()),
        limits: { ...DEFAULT_QUEUE_LIMITS, maxJobRetries: maxAttempts - 1 },
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger: createLogger({ service: 'worker-test', level: 'silent' }),
      });

      return { jobs, bugReports, coordinator };
    };

    const configHarness = createCoordinatorHarness(4);
    const { store: unconfiguredStore } = createInMemoryBugStore({
      job: { id: 'job-ai-fail', bugReportId: 'bug-fail-1', leaseOwner: undefined },
      bugReport: { id: 'bug-fail-1' },
    });
    const unconfiguredRunner = new BugAnalysisRunner({
      store: unconfiguredStore,
      chatProvider: undefined,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    await expect(
      configHarness.coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-ai-fail', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-1',
        {
          indexingJobId: 'job-ai-fail',
          workspaceId: 'ws-1',
          bugReportId: 'bug-fail-1',
          slotPrefix: 'atlas:slot:ai:workspace:ws-1',
          maxSlots: 2,
        },
        ({ abortSignal }) =>
          unconfiguredRunner.processAiAnalysis(
            {
              indexingJobId: 'job-ai-fail',
              workspaceId: 'ws-1',
              bugReportId: 'bug-fail-1',
              mode: 'analyze',
              actorUserId: 'user-1',
            },
            { abortSignal },
          ),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(configHarness.jobs.get('job-ai-fail')?.status).toBe('FAILED');
    expect(configHarness.jobs.get('job-ai-fail')?.errorCode).toBe('AI_CONFIGURATION_ERROR');
    expect(configHarness.jobs.get('job-ai-fail')?.isPermanentFailure).toBe(true);
    expect(configHarness.bugReports.get('bug-fail-1')?.status).toBe('FAILED');

    const authFailHarness = createCoordinatorHarness(4);
    await expect(
      authFailHarness.coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-ai-fail', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-2',
        {
          indexingJobId: 'job-ai-fail',
          workspaceId: 'ws-1',
          bugReportId: 'bug-fail-1',
          slotPrefix: 'atlas:slot:ai:workspace:ws-1',
          maxSlots: 2,
        },
        async () => {
          throw new AiProviderError('Invalid API key', {
            provider: 'openai',
            statusCode: 401,
            retryable: false,
          });
        },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(authFailHarness.jobs.get('job-ai-fail')?.status).toBe('FAILED');
    expect(authFailHarness.jobs.get('job-ai-fail')?.errorCode).toBe('AI_PROVIDER_ERROR');
    expect(authFailHarness.bugReports.get('bug-fail-1')?.status).toBe('FAILED');

    const retryHarness = createCoordinatorHarness(2);
    const moveToDelayed = vi.fn(async () => {});
    await expect(
      retryHarness.coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-ai-fail', 0), data: {}, moveToDelayed },
        'tok-3',
        {
          indexingJobId: 'job-ai-fail',
          workspaceId: 'ws-1',
          bugReportId: 'bug-fail-1',
          slotPrefix: 'atlas:slot:ai:workspace:ws-1',
          maxSlots: 2,
        },
        async () => {
          throw new AiRateLimitError('Rate limited', {
            provider: 'openai',
            statusCode: 429,
            retryAfterSeconds: 5,
          });
        },
      ),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(retryHarness.jobs.get('job-ai-fail')?.status).toBe('QUEUED');
    expect(retryHarness.bugReports.get('bug-fail-1')?.status).toBe('ANALYZING');

    await expect(
      retryHarness.coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-ai-fail', 0), data: {}, moveToDelayed },
        'tok-3',
        {
          indexingJobId: 'job-ai-fail',
          workspaceId: 'ws-1',
          bugReportId: 'bug-fail-1',
          slotPrefix: 'atlas:slot:ai:workspace:ws-1',
          maxSlots: 2,
        },
        async () => {
          throw new AiProviderError('Upstream 503', {
            provider: 'openai',
            statusCode: 503,
            retryable: true,
          });
        },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(retryHarness.jobs.get('job-ai-fail')?.status).toBe('FAILED');
    expect(retryHarness.jobs.get('job-ai-fail')?.isPermanentFailure).toBe(false);
    expect(retryHarness.bugReports.get('bug-fail-1')?.status).toBe('FAILED');
  });

  it('validates FTS5 MATCH sanitization, bounded app-side cosine similarity search, and optional AiChatProvider factory', async () => {
    expect(buildBugFts5MatchQuery(['!!!', '---', '   '])).toBeNull();
    expect(buildBugFts5MatchQuery(['verifyToken', 'src/auth/token.ts'])).toBe(
      '"verifyToken"* OR "src" OR "auth"* OR "token"* OR "ts"',
    );

    const capturedFindManyArgs: Array<Record<string, unknown>> = [];
    const fakePrisma = {
      codeChunk: {
        findMany: async (args: Record<string, unknown>) => {
          capturedFindManyArgs.push(args);
          return [
            {
              id: 'chk-low',
              workspaceId: 'ws-1',
              repositoryId: 'repo-1',
              codeFileId: 'cf-1',
              branch: 'main',
              commitSha: 'sha-1',
              filePath: 'src/a.ts',
              chunkIndex: 0,
              startLine: 1,
              endLine: 5,
              content: 'export const a = 1;',
              symbols: ['a'],
              imports: [],
              references: [],
              indexVersion: 'v1',
              embeddingModel: 'text-embedding-3-small',
              embeddingDimension: 3,
              embedding: encodeFloat32Vector([0, 1, 0]),
              repository: { fullName: 'acme/repo' },
            },
            {
              id: 'chk-high',
              workspaceId: 'ws-1',
              repositoryId: 'repo-1',
              codeFileId: 'cf-2',
              branch: 'main',
              commitSha: 'sha-1',
              filePath: 'src/b.ts',
              chunkIndex: 0,
              startLine: 1,
              endLine: 5,
              content: 'export const b = 2;',
              symbols: ['b'],
              imports: [],
              references: [],
              indexVersion: 'v1',
              embeddingModel: 'text-embedding-3-small',
              embeddingDimension: 3,
              embedding: encodeFloat32Vector([0.1, 0.2, 0.3]),
              repository: { fullName: 'acme/repo' },
            },
          ];
        },
      },
    } as unknown as PrismaClient;

    const store = new PrismaWorkerBugAnalysisStore(fakePrisma, 500);
    const matches = await store.searchSemanticChunks('ws-1', {
      queryVector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
      embeddingDimension: 3,
      repositoryId: 'repo-1',
      limit: 5,
    });

    expect(capturedFindManyArgs).toHaveLength(1);
    expect(capturedFindManyArgs[0]?.take).toBe(500);
    expect(capturedFindManyArgs[0]?.where).toMatchObject({
      workspaceId: 'ws-1',
      repositoryId: 'repo-1',
      sourceType: 'GITHUB_CODE',
      embeddingDimension: 3,
      embeddingModel: 'text-embedding-3-small',
      codeFile: { workspaceId: 'ws-1', sourceType: 'GITHUB_CODE', isDeleted: false },
      repository: {
        workspaceId: 'ws-1',
        selected: true,
        installation: {
          workspaceId: 'ws-1',
          status: 'ACTIVE',
          integration: { workspaceId: 'ws-1', status: 'ACTIVE' },
        },
      },
    });
    expect(matches).toHaveLength(2);
    expect(matches[0]?.chunk.id).toBe('chk-high');
    expect(matches[0]?.similarity).toBeCloseTo(1, 5);

    const logger = createLogger({ service: 'worker-test', level: 'silent' });
    expect(createOptionalAiChatProvider(loadAiSdkConfig({}), logger)).toBeUndefined();
    expect(
      createOptionalAiChatProvider(
        loadAiSdkConfig({ AI_PROVIDER: 'openai' }),
        logger,
      ),
    ).toBeUndefined();
    const configuredChat = createOptionalAiChatProvider(
      loadAiSdkConfig({
        AI_PROVIDER: 'openai',
        AI_API_KEY: 'test-ai-key',
        AI_MODEL: 'gpt-4o-mini',
      }),
      logger,
    );
    expect(configuredChat).toBeDefined();
    expect(configuredChat?.providerName).toBe('openai');
    expect(configuredChat?.model).toBe('gpt-4o-mini');

    const bugRawQueries: Array<{ sql: string; params: unknown[] }> = [];
    const bugHydratedCalls: Array<Record<string, unknown>> = [];
    const bugRawFakePrisma = {
      $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
        bugRawQueries.push({ sql, params });
        if (sql.includes('code_chunks_fts')) {
          return [{ id: 'fts-1' }, { id: 'fts-2' }, { id: 'fts-3' }, { id: 'fts-4' }];
        }
        return [{ id: 'camel-zzz' }];
      },
      codeChunk: {
        findMany: async (args: Record<string, unknown>) => {
          bugHydratedCalls.push(args);
          return [
            {
              id: 'camel-zzz',
              workspaceId: 'ws-1',
              repositoryId: 'repo-1',
              codeFileId: 'cf-camel',
              branch: 'main',
              commitSha: 'sha-1',
              filePath: 'src/zzz_camel.ts',
              chunkIndex: 0,
              startLine: 1,
              endLine: 3,
              content: 'export function issueTokenValidator() { return true; }',
              symbols: ['issueTokenValidator'],
              imports: [],
              references: [],
              indexVersion: 'v1',
              repository: { fullName: 'acme/repo' },
            },
          ];
        },
      },
    } as unknown as PrismaClient;

    const rawBugStore = new PrismaWorkerBugAnalysisStore(bugRawFakePrisma, 500);
    const lexicalChunks = await rawBugStore.listAuthorizedCodeChunks('ws-1', {
      repositoryId: 'repo-1',
      limit: 4,
      queryTokens: ['token'],
    });
    expect(bugRawQueries).toHaveLength(2);
    expect(bugRawQueries[1]!.sql).toContain('NOT IN (?, ?, ?, ?)');
    expect(bugRawQueries[1]!.params).toContain('fts-1');
    expect(bugRawQueries[1]!.params).toContain('fts-4');
    expect(bugRawQueries[1]!.params[bugRawQueries[1]!.params.length - 1]).toBe(4);
    expect(bugHydratedCalls).toHaveLength(1);
    const bugHydratedWhere = bugHydratedCalls[0]!.where as { id?: { in?: string[] } };
    expect(bugHydratedWhere.id?.in).toEqual(['fts-1', 'fts-2', 'fts-3', 'camel-zzz']);
    expect(lexicalChunks.map((c) => c.id)).toContain('camel-zzz');
  });

  it('uses EmbeddingProvider during BugAnalysisRunner retrieval and gracefully falls back to lexical retrieval on transient embedding error', async () => {
    const { store, state } = createInMemoryBugStore();
    const searchSemanticSpy = vi.spyOn(store, 'searchSemanticChunks').mockResolvedValue([
      {
        chunk: createChunk({
          id: 'chunk-sem',
          codeFileId: 'cf-sem',
          filePath: 'src/auth/session.ts',
        }),
        similarity: 0.91,
      },
    ]);

    const embeddingProvider: EmbeddingProvider = {
      providerName: 'openai',
      model: 'text-embedding-3-small',
      configuredDimension: 3,
      embedBatch: vi.fn(async () => ({
        model: 'text-embedding-3-small',
        dimension: 3,
        embeddings: [[0.1, 0.2, 0.3]],
      })),
    };

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'medium' as const,
          observedEvidence: [],
          hypotheses: [
            {
              rank: 1,
              title: 'Verify token validation',
              hypothesis: 'Check token trimming',
              confidence: 0.75,
              supportingEvidence: ['src/auth/token.ts'],
              contradictingEvidence: [],
              verificationStep: 'Run token tests',
              citations: [validCitation({ startLine: 1, endLine: 4 })],
            },
          ],
          suggestedNextStep: 'Verify session.ts and token.ts',
          insufficientContext: false,
          patchPreview: null,
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      embeddingProvider,
      limits: DEFAULT_QUEUE_LIMITS,
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
    });

    const res = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(searchSemanticSpy).toHaveBeenCalledTimes(1);
    expect(res.retrievedChunkCount).toBe(2);
    expect(state.committed).toHaveLength(1);

    vi.mocked(embeddingProvider.embedBatch).mockRejectedValueOnce(
      new AiProviderError('Embedding service temporarily unavailable', {
        provider: 'openai',
        statusCode: 503,
        retryable: true,
      }),
    );
    state.context.job.status = 'PROCESSING';
    state.context.job.leaseOwner = 'worker-1';
    const fallbackRes = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );
    expect(fallbackRes.retrievedChunkCount).toBe(1);
    expect(fallbackRes.status).toBe('ANALYZED');

    await expect(runner.processAiAnalysis({ invalid: true })).rejects.toBeInstanceOf(
      JobValidationError,
    );
  });

  it('reclaims expired AI_ANALYSIS leases with aiAnalysisJobPayloadSchema validation and marks BugReport FAILED if payload is unavailable', async () => {
    const jobs = new Map<string, Record<string, unknown>>([
      [
        'job-ai-reclaim',
        {
          id: 'job-ai-reclaim',
          jobType: 'AI_ANALYSIS',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          syncRunId: null,
          bugReportId: 'bug-reclaim-1',
          idempotencyKey: 'ws-1:bug:bug-reclaim-1:regenerate:patch-prev-1:AI_ANALYSIS',
          commitSha: null,
          branch: null,
          attempts: 1,
          maxAttempts: 4,
          dispatchGeneration: 0,
          bullmqJobId: buildBullmqJobId('job-ai-reclaim', 0),
          status: 'PROCESSING',
          leaseOwner: 'dead-worker',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          bugReport: { createdByUserId: 'user-owner-1' },
          syncRun: null,
        },
      ],
      [
        'job-ai-unrecoverable',
        {
          id: 'job-ai-unrecoverable',
          jobType: 'AI_ANALYSIS',
          workspaceId: 'ws-1',
          repositoryId: null,
          syncRunId: null,
          bugReportId: 'bug-reclaim-2',
          idempotencyKey: 'custom-unparseable-key',
          commitSha: null,
          branch: null,
          attempts: 1,
          maxAttempts: 4,
          dispatchGeneration: 0,
          bullmqJobId: buildBullmqJobId('job-ai-unrecoverable', 0),
          status: 'PROCESSING',
          leaseOwner: 'dead-worker',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          bugReport: null,
          syncRun: null,
        },
      ],
    ]);

    const bugReports = new Map<string, Record<string, unknown>>([
      ['bug-reclaim-1', { id: 'bug-reclaim-1', workspaceId: 'ws-1', status: 'ANALYZING' }],
      ['bug-reclaim-2', { id: 'bug-reclaim-2', workspaceId: 'ws-1', status: 'ANALYZING' }],
    ]);

    const fakePrisma = {
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
      indexingJob: {
        findMany: async () => Array.from(jobs.values()),
        findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = jobs.get(String(where.id));
          if (!row) return { count: 0 };
          if (where.status === 'PROCESSING' && row.status !== 'PROCESSING') return { count: 0 };
          if (
            where.dispatchGeneration !== undefined &&
            row.dispatchGeneration !== where.dispatchGeneration
          ) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      bugReport: {
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = bugReports.get(String(where.id));
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);
    const coordinator = new WorkerJobCoordinator({
      leaseStore,
      slotLocks: new RedisSlotLockManager(new InMemoryRedisSlotClient()),
      limits: DEFAULT_QUEUE_LIMITS,
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 15_000,
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
    });

    const requeued: Array<{ nextBullmqJobId: string; resolvedPayload: unknown }> = [];
    const reclaimResult = await coordinator.reclaimExpiredLeases({
      resolvePayload: async ({ fallbackPayload }) => fallbackPayload,
      requeueJob: async ({ nextBullmqJobId, resolvedPayload }) => {
        requeued.push({ nextBullmqJobId, resolvedPayload });
      },
    });

    expect(reclaimResult).toEqual({ reclaimed: 1, failedExhausted: 1 });
    expect(requeued).toHaveLength(1);
    expect(requeued[0]?.nextBullmqJobId).toBe(buildBullmqJobId('job-ai-reclaim', 1));
    expect(requeued[0]?.resolvedPayload).toEqual({
      indexingJobId: 'job-ai-reclaim',
      workspaceId: 'ws-1',
      bugReportId: 'bug-reclaim-1',
      mode: 'regenerate',
      targetPatchId: 'patch-prev-1',
      actorUserId: 'user-owner-1',
    });
    expect(jobs.get('job-ai-reclaim')?.status).toBe('QUEUED');
    expect(jobs.get('job-ai-reclaim')?.dispatchGeneration).toBe(1);
    expect(bugReports.get('bug-reclaim-1')?.status).toBe('ANALYZING');

    expect(jobs.get('job-ai-unrecoverable')?.status).toBe('FAILED');
    expect(jobs.get('job-ai-unrecoverable')?.errorCode).toBe('RECLAIM_PAYLOAD_UNAVAILABLE');
    expect(bugReports.get('bug-reclaim-2')?.status).toBe('FAILED');
  });

  it('drops ungrounded or uncited code_excerpt items from observedEvidence while keeping log/stack_frame/test_output items without invalid citations', async () => {
    const { store, state } = createInMemoryBugStore();

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'high' as const,
          observedEvidence: [
            {
              kind: 'code_excerpt' as const,
              summary: 'Missing citation code excerpt must be dropped',
              excerpt: 'const secret = 1;',
            },
            {
              kind: 'code_excerpt' as const,
              summary: 'Hallucinated file code excerpt must be dropped',
              excerpt: 'export function fake() {}',
              citation: validCitation({ filePath: 'src/does-not-exist.ts' }),
            },
            {
              kind: 'code_excerpt' as const,
              summary: 'Valid retrieved code excerpt must be retained',
              excerpt: 'if (!token) throw new TokenValidationError("missing");',
              citation: validCitation({ startLine: 1, endLine: 4 }),
            },
            {
              kind: 'log' as const,
              summary: 'Error log entry',
              excerpt: 'TokenValidationError: missing',
            },
            {
              kind: 'test_output' as const,
              summary: 'Test failure with invalid citation stripped',
              excerpt: 'FAIL auth.test.ts',
              citation: validCitation({ startLine: 999, endLine: 1005 }),
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Grounded hypothesis',
              hypothesis: 'verifyToken rejects empty tokens',
              confidence: 0.8,
              supportingEvidence: ['Line 2 throws TokenValidationError'],
              contradictingEvidence: [],
              verificationStep: 'Run unit test',
              citations: [validCitation({ startLine: 1, endLine: 4 })],
            },
          ],
          suggestedNextStep: 'Verify verifyToken',
          insufficientContext: false,
          patchPreview: null,
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(result.status).toBe('ANALYZED');
    const evidence = state.committed[0]?.observedEvidence ?? [];
    expect(evidence).toHaveLength(3);
    expect(evidence.map((e) => e.kind)).toEqual(['code_excerpt', 'log', 'test_output']);
    expect(evidence[0]?.summary).toBe('Valid retrieved code excerpt must be retained');
    expect(evidence[0]?.citation?.filePath).toBe('src/auth/token.ts');
    expect(evidence[1]?.citation).toBeUndefined();
    expect(evidence[2]?.citation).toBeUndefined();
  });

  it('forces NEEDS_MORE_CONTEXT and declines PatchProposal when retrieved chunks > 0 but zero valid code citations exist', async () => {
    const { store, state } = createInMemoryBugStore();

    const chatProvider: AiChatProvider = {
      providerName: 'openai',
      model: 'gpt-4o-mini',
      generateStructured: vi.fn(async () => ({
        model: 'gpt-4o-mini',
        data: {
          severity: 'high' as const,
          observedEvidence: [
            {
              kind: 'code_excerpt' as const,
              summary: 'Hallucinated code excerpt is dropped',
              excerpt: 'return false;',
              citation: validCitation({ filePath: 'src/hallucinated.ts' }),
            },
            {
              kind: 'log' as const,
              summary: 'Observed log line',
              excerpt: 'TokenValidationError: missing',
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Ungrounded hypothesis',
              hypothesis: 'Speculation without valid citations',
              confidence: 0.7,
              supportingEvidence: ['log only'],
              contradictingEvidence: [],
              verificationStep: 'Inspect code',
              citations: [
                validCitation({ filePath: 'src/nonexistent.ts', startLine: 1, endLine: 3 }),
              ],
            },
          ],
          suggestedNextStep: 'Verify repository index',
          insufficientContext: false,
          patchPreview: {
            title: 'Should not be persisted without citations',
            summary: 'Ungrounded patch',
            unifiedDiff: [
              '--- a/src/auth/token.ts',
              '+++ b/src/auth/token.ts',
              '@@ -1,2 +1,2 @@',
              ' export function verifyToken(token: string) {',
              '-  if (!token) throw new TokenValidationError("missing");',
              '+  if (!token.trim()) throw new TokenValidationError("missing");',
            ].join('\n'),
            affectedFiles: ['src/auth/token.ts'],
          },
        },
      })),
    };

    const runner = new BugAnalysisRunner({
      store,
      chatProvider,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(result.llmCalled).toBe(true);
    expect(result.retrievedChunkCount).toBe(1);
    expect(result.status).toBe('NEEDS_MORE_CONTEXT');
    expect(result.insufficientContext).toBe(true);
    expect(result.patchProposalId).toBeNull();
    expect(state.committed[0]?.status).toBe('NEEDS_MORE_CONTEXT');
    expect(state.committed[0]?.insufficientContext).toBe(true);
    expect(state.committed[0]?.patchProposal).toBeNull();
    expect(state.committed[0]?.observedEvidence).toHaveLength(1);
    expect(state.committed[0]?.observedEvidence[0]?.kind).toBe('log');
    expect(state.committed[0]?.findings[0]?.citations).toEqual([]);
  });

  it('populates redacted observedEvidence from stackTrace, logs, and testFailureOutput when 0 chunks are retrieved', async () => {
    const { store, state } = createInMemoryBugStore({
      chunks: [],
      bugReport: {
        stackTrace: 'TypeError: boom\n    at verifyToken (src/auth/token.ts:12:5)',
        logs: '[ERROR] auth failed with token=ghp_' + 'secret123456789012345678901234',
        testFailureOutput: 'FAIL token.spec.ts expected API_KEY=sk-' + 'proj-secret12345678901234567890',
      },
    });

    const generateStructured = vi.fn();
    const runner = new BugAnalysisRunner({
      store,
      chatProvider: {
        providerName: 'openai',
        model: 'gpt-4o-mini',
        generateStructured,
      },
      limits: DEFAULT_QUEUE_LIMITS,
    });

    const result = await runner.processAiAnalysis(
      {
        indexingJobId: 'job-ai-1',
        workspaceId: 'ws-1',
        bugReportId: 'bug-1',
        mode: 'analyze',
        actorUserId: 'user-1',
      },
      { leaseOwner: 'worker-1' },
    );

    expect(generateStructured).not.toHaveBeenCalled();
    expect(result.status).toBe('NEEDS_MORE_CONTEXT');
    expect(result.insufficientContext).toBe(true);
    const evidence = state.committed[0]?.observedEvidence ?? [];
    expect(evidence.some((item) => item.kind === 'log')).toBe(true);
    expect(evidence.some((item) => item.kind === 'stack_frame')).toBe(true);
    expect(evidence.some((item) => item.kind === 'test_output')).toBe(true);
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain('ghp_secret');
    expect(serialized).not.toContain('sk-proj-secret');
  });

  it('transitions BugReport.status from ANALYZING to FAILED on AI_ANALYSIS cancellation across leaseStore and analysisStore without clobbering active sibling jobs', async () => {
    const createCancelFakePrisma = (
      initialJobs: Array<Record<string, unknown>>,
      initialReports: Array<Record<string, unknown>>,
    ) => {
      const jobs = new Map<string, Record<string, unknown>>(
        initialJobs.map((j) => [String(j.id), { ...j }]),
      );
      const bugReports = new Map<string, Record<string, unknown>>(
        initialReports.map((b) => [String(b.id), { ...b }]),
      );

      const matchesWhere = (
        row: Record<string, unknown>,
        where: Record<string, unknown>,
      ): boolean => {
        for (const [k, cond] of Object.entries(where)) {
          if (k === 'OR' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) {
              return false;
            }
            continue;
          }
          if (cond === undefined) continue;
          if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
            const obj = cond as Record<string, unknown>;
            if ('in' in obj && Array.isArray(obj.in)) {
              if (!obj.in.includes(row[k])) return false;
              continue;
            }
            if ('notIn' in obj && Array.isArray(obj.notIn)) {
              if (obj.notIn.includes(row[k])) return false;
              continue;
            }
            if ('not' in obj) {
              if (row[k] === obj.not) return false;
              continue;
            }
          }
          if (row[k] !== cond) return false;
        }
        return true;
      };

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
          findFirst: async ({ where }: { where: Record<string, unknown> }) =>
            Array.from(jobs.values()).find((j) => matchesWhere(j, where)) ?? null,
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of jobs.values()) {
              if (matchesWhere(row, where)) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        bugReport: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of bugReports.values()) {
              if (matchesWhere(row, where)) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        },
      } as unknown as PrismaClient;

      return { jobs, bugReports, fakePrisma };
    };

    const acquireSingle = createCancelFakePrisma(
      [
        {
          id: 'job-cancel-acquire',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'CANCELLED',
          attempts: 0,
          maxAttempts: 4,
          cancelRequested: true,
          pauseRequested: false,
          startedAt: null,
          syncRunId: null,
          bugReportId: 'bug-1',
          bullmqJobId: 'job-cancel-acquire__g0',
          dispatchGeneration: 0,
          leaseOwner: null,
        },
      ],
      [{ id: 'bug-1', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    const acquireLeaseStore = new PrismaWorkerLeaseStore(acquireSingle.fakePrisma);
    const acquireResult = await acquireLeaseStore.acquireJobAttempt({
      indexingJobId: 'job-cancel-acquire',
      bullmqJobId: 'job-cancel-acquire__g0',
      leaseOwner: 'w-1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(acquireResult).toMatchObject({
      allowed: false,
      reason: 'cancelled',
      bugReportId: 'bug-1',
    });
    expect(acquireSingle.bugReports.get('bug-1')?.status).toBe('FAILED');

    const acquireWithSibling = createCancelFakePrisma(
      [
        {
          id: 'job-cancel-1',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'QUEUED',
          attempts: 0,
          maxAttempts: 4,
          cancelRequested: true,
          pauseRequested: false,
          startedAt: null,
          syncRunId: null,
          bugReportId: 'bug-1',
          bullmqJobId: 'job-cancel-1__g0',
          dispatchGeneration: 0,
          leaseOwner: null,
        },
        {
          id: 'job-active-sibling',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PROCESSING',
          attempts: 1,
          maxAttempts: 4,
          cancelRequested: false,
          pauseRequested: false,
          startedAt: new Date(),
          syncRunId: null,
          bugReportId: 'bug-1',
          bullmqJobId: 'job-active-sibling__g0',
          dispatchGeneration: 0,
          leaseOwner: 'w-2',
        },
      ],
      [{ id: 'bug-1', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    await new PrismaWorkerLeaseStore(acquireWithSibling.fakePrisma).acquireJobAttempt({
      indexingJobId: 'job-cancel-1',
      bullmqJobId: 'job-cancel-1__g0',
      leaseOwner: 'w-1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(acquireWithSibling.jobs.get('job-cancel-1')?.status).toBe('CANCELLED');
    expect(acquireWithSibling.bugReports.get('bug-1')?.status).toBe('ANALYZING');

    const leaseCancel = createCancelFakePrisma(
      [
        {
          id: 'job-lease-cancel',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PROCESSING',
          cancelRequested: true,
          bugReportId: 'bug-2',
          leaseOwner: 'w-1',
        },
      ],
      [{ id: 'bug-2', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    await new PrismaWorkerLeaseStore(leaseCancel.fakePrisma).markJobCancelled({
      indexingJobId: 'job-lease-cancel',
      workspaceId: 'ws-1',
      bugReportId: 'bug-2',
      leaseOwner: 'w-1',
      reason: 'Cancelled at safe point',
    });
    expect(leaseCancel.jobs.get('job-lease-cancel')?.status).toBe('CANCELLED');
    expect(leaseCancel.bugReports.get('bug-2')?.status).toBe('FAILED');

    const leaseCancelSibling = createCancelFakePrisma(
      [
        {
          id: 'job-lease-cancel',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PROCESSING',
          cancelRequested: true,
          bugReportId: 'bug-2',
          leaseOwner: 'w-1',
        },
        {
          id: 'job-lease-sibling',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'QUEUED',
          cancelRequested: false,
          bugReportId: 'bug-2',
          leaseOwner: null,
        },
      ],
      [{ id: 'bug-2', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    await new PrismaWorkerLeaseStore(leaseCancelSibling.fakePrisma).markJobCancelled({
      indexingJobId: 'job-lease-cancel',
      leaseOwner: 'w-1',
    });
    expect(leaseCancelSibling.bugReports.get('bug-2')?.status).toBe('ANALYZING');

    const analysisCancel = createCancelFakePrisma(
      [
        {
          id: 'job-analysis-cancel',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PROCESSING',
          cancelRequested: true,
          bugReportId: 'bug-3',
          leaseOwner: 'w-1',
        },
      ],
      [{ id: 'bug-3', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    await new PrismaWorkerBugAnalysisStore(analysisCancel.fakePrisma).markJobCancelled(
      'job-analysis-cancel',
      'Cancelled by user',
    );
    expect(analysisCancel.jobs.get('job-analysis-cancel')?.status).toBe('CANCELLED');
    expect(analysisCancel.bugReports.get('bug-3')?.status).toBe('FAILED');

    const analysisCancelSibling = createCancelFakePrisma(
      [
        {
          id: 'job-analysis-cancel',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PROCESSING',
          cancelRequested: true,
          bugReportId: 'bug-3',
          leaseOwner: 'w-1',
        },
        {
          id: 'job-analysis-paused',
          workspaceId: 'ws-1',
          jobType: 'AI_ANALYSIS',
          status: 'PAUSED',
          cancelRequested: false,
          bugReportId: 'bug-3',
          leaseOwner: null,
        },
      ],
      [{ id: 'bug-3', workspaceId: 'ws-1', status: 'ANALYZING' }],
    );
    await new PrismaWorkerBugAnalysisStore(analysisCancelSibling.fakePrisma).markJobCancelled(
      'job-analysis-cancel',
      'Cancelled by user',
    );
    expect(analysisCancelSibling.bugReports.get('bug-3')?.status).toBe('ANALYZING');
  });
});
