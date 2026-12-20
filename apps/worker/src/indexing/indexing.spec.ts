import {
  AiConfigurationError,
  AiProviderError,
  AiRateLimitError,
  loadAiSdkConfig,
  type EmbeddingProvider,
} from '@atlas/ai-sdk';
import { DEFAULT_QUEUE_LIMITS } from '@atlas/contracts';
import { createLogger } from '@atlas/logger';
import type { IndexingJobLogEntry, QueueLimitsConfig } from '@atlas/shared-types';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  GithubAuthError,
  GithubNotFoundError,
  GithubRateLimitError,
  GithubTransientError,
  type GithubBlobContent,
  type GithubCompareResult,
  type GithubTreeResult,
  type WorkerGithubPort,
} from '../github/github-app-client';
import {
  buildBullmqJobId,
  IncrementalIndexer,
  PrismaWorkerIndexingStore,
  StaleLeaseError,
  type CommitIndexBatchInput,
  type EnqueueCodeIndexJobInput,
  type ExistingCodeFileRecord,
  type JobPolicyState,
  type WorkerIndexingStore,
  type WorkerQueueBridge,
} from './incremental-indexer';
import {
  createOptionalEmbeddingProvider,
  PrismaWorkerLeaseStore,
  RedisSlotLockManager,
  WorkerJobCoordinator,
  type BullMqJobLike,
  type RedisSlotClient,
  type WorkerLeaseStore,
  type WorkerRequeuePort,
} from '../workers/bullmq-runner';
import { encodeFloat32Vector, type PrismaClient } from '@atlas/database';
import { Job as BullMqRealJob } from 'bullmq';
import {
  classifyJobError,
  computeBackoffDelayMs,
  computeEffectiveRetryDelayMs,
  InstallationRevokedError,
  IntegrationDisconnectedError,
  JobCancelledError,
  JobPausedError,
  JobValidationError,
  RepositoryDeselectedError,
} from './backoff';
import { chunkCodeFile, computeContentHash, redactCodeContent } from './chunker';
import { containsBinaryNullBytes, evaluateFileCandidate, isPathExcluded } from './file-filter';

interface InMemoryRepoState {
  policy: JobPolicyState;
  files: Map<
    string,
    ExistingCodeFileRecord & {
      chunks: Array<{ content: string; startLine: number; endLine: number }>;
      commitSha: string;
    }
  >;
  logs: Map<string, IndexingJobLogEntry[]>;
  syncRuns: Map<
    string,
    {
      status: string;
      isFullFallback: boolean;
      filesProcessed: number;
      filesSkipped: number;
      bytesProcessed: number;
    }
  >;
  jobs: Map<
    string,
    {
      status: string;
      attempts: number;
      maxAttempts: number;
      leaseOwner?: string | null;
      cancelRequested?: boolean;
      pauseRequested?: boolean;
    }
  >;
  commitCalls: number;
}

function createInMemoryStore(overrides?: Partial<JobPolicyState>): {
  store: WorkerIndexingStore;
  state: InMemoryRepoState;
} {
  const defaultPolicy: JobPolicyState = {
    workspaceId: 'ws-1',
    repositoryId: 'repo-1',
    installationId: 'inst-db-1',
    repositorySelected: true,
    installationActive: true,
    integrationActive: true,
    cancelRequested: false,
    pauseRequested: false,
    jobStatus: 'PROCESSING',
    repository: {
      id: 'repo-1',
      owner: 'acme',
      name: 'atlas-demo',
      fullName: 'acme/atlas-demo',
      defaultBranch: 'main',
      lastIndexedCommitSha: null,
      lastKnownCommitSha: 'commit-head',
    },
    installation: {
      id: 'inst-db-1',
      externalInstallationId: '9001',
    },
    ...overrides,
  };

  const state: InMemoryRepoState = {
    policy: defaultPolicy,
    files: new Map(),
    logs: new Map(),
    syncRuns: new Map([
      [
        'sync-1',
        {
          status: 'QUEUED',
          isFullFallback: false,
          filesProcessed: 0,
          filesSkipped: 0,
          bytesProcessed: 0,
        },
      ],
    ]),
    jobs: new Map([
      ['job-sync-1', { status: 'PROCESSING', attempts: 1, maxAttempts: 4 }],
      ['job-index-1', { status: 'PROCESSING', attempts: 1, maxAttempts: 4 }],
    ]),
    commitCalls: 0,
  };

  const store: WorkerIndexingStore = {
    getJobPolicyState: async () => ({
      ...state.policy,
      repository: { ...state.policy.repository },
      installation: { ...state.policy.installation },
    }),
    findExistingCodeFiles: async () =>
      Array.from(state.files.values()).map((f) => ({
        id: f.id,
        filePath: f.filePath,
        contentHash: f.contentHash,
        isDeleted: f.isDeleted,
      })),
    appendJobLog: async (jobId, entry) => {
      const existing = state.logs.get(jobId) ?? [];
      state.logs.set(jobId, [...existing, entry]);
    },
    markSyncRunProcessing: async (syncRunId, details) => {
      const run = state.syncRuns.get(syncRunId);
      if (run) {
        run.status = 'PROCESSING';
        if (details.isFullFallback !== undefined) {
          run.isFullFallback = details.isFullFallback;
        }
      }
    },
    recordSyncDiscoveryStats: async (syncRunId, stats) => {
      const run = state.syncRuns.get(syncRunId);
      if (run) {
        run.isFullFallback = stats.isFullFallback;
        run.filesSkipped = stats.filesSkipped;
      }
    },
    completeRepoSyncWithNoChanges: async (params) => {
      const job = state.jobs.get(params.indexingJobId);
      if (params.leaseOwner) {
        if (!job || job.leaseOwner !== params.leaseOwner || job.status !== 'PROCESSING') {
          if (
            job?.leaseOwner === params.leaseOwner &&
            (job.cancelRequested || job.status === 'CANCELLED')
          ) {
            throw new JobCancelledError('Job cancelled before no-change sync completion');
          }
          if (
            job?.leaseOwner === params.leaseOwner &&
            (job.pauseRequested || job.status === 'PAUSED')
          ) {
            throw new JobPausedError('Job paused before no-change sync completion');
          }
          throw new StaleLeaseError('Worker lease lost before no-change sync completion');
        }
        if (job.cancelRequested) {
          throw new JobCancelledError('Job cancelled before no-change sync completion');
        }
        if (job.pauseRequested) {
          throw new JobPausedError('Job paused before no-change sync completion');
        }
      }
      state.policy.repository.lastIndexedCommitSha = params.targetCommitSha;
      const run = state.syncRuns.get(params.syncRunId);
      if (run) {
        run.status = 'COMPLETED';
        run.filesSkipped = params.filesSkipped;
        run.isFullFallback = params.isFullFallback;
      }
      if (job) {
        job.status = 'COMPLETED';
        job.leaseOwner = null;
      }
    },
    enqueueOrDeduplicateCodeIndexJob: async (input: EnqueueCodeIndexJobInput) => ({
      indexingJobId: 'job-index-1',
      dispatchGeneration: 0,
      bullmqJobId: buildBullmqJobId('job-index-1', 0),
      status: 'QUEUED',
      deduplicated: false,
      payload: {
        indexingJobId: 'job-index-1',
        syncRunId: input.syncRunId,
        workspaceId: input.workspaceId,
        repositoryId: input.repositoryId,
        installationId: input.installationId,
        branch: input.branch,
        baseCommitSha: input.baseCommitSha,
        targetCommitSha: input.targetCommitSha,
        isFullFallback: input.isFullFallback,
        changedFiles: input.changedFiles,
      },
    }),
    completeRepoSyncJob: async (jobId, leaseOwner) => {
      const job = state.jobs.get(jobId);
      if (leaseOwner) {
        if (!job || job.leaseOwner !== leaseOwner || job.status !== 'PROCESSING') {
          if (
            job?.leaseOwner === leaseOwner &&
            (job.cancelRequested || job.status === 'CANCELLED')
          ) {
            throw new JobCancelledError('Job cancelled before REPO_SYNC completion');
          }
          if (job?.leaseOwner === leaseOwner && (job.pauseRequested || job.status === 'PAUSED')) {
            throw new JobPausedError('Job paused before REPO_SYNC completion');
          }
          throw new StaleLeaseError('Worker lease lost before REPO_SYNC completion');
        }
        if (job.cancelRequested) {
          throw new JobCancelledError('Job cancelled before REPO_SYNC completion');
        }
        if (job.pauseRequested) {
          throw new JobPausedError('Job paused before REPO_SYNC completion');
        }
      }
      if (job) {
        job.status = 'COMPLETED';
        job.leaseOwner = null;
      }
    },
    commitIndexBatch: async (input: CommitIndexBatchInput) => {
      const job = state.jobs.get(input.indexingJobId);
      if (input.leaseOwner) {
        if (!job || job.leaseOwner !== input.leaseOwner || job.status !== 'PROCESSING') {
          if (
            job?.leaseOwner === input.leaseOwner &&
            (job.cancelRequested || job.status === 'CANCELLED')
          ) {
            throw new JobCancelledError('Job cancelled before commit completion');
          }
          if (
            job?.leaseOwner === input.leaseOwner &&
            (job.pauseRequested || job.status === 'PAUSED')
          ) {
            throw new JobPausedError('Job paused before commit completion');
          }
          throw new StaleLeaseError('Worker lease lost before commit completion');
        }
        if (job.cancelRequested) {
          throw new JobCancelledError('Job cancelled before commit completion');
        }
        if (job.pauseRequested) {
          throw new JobPausedError('Job paused before commit completion');
        }
      }

      state.commitCalls += 1;
      for (const delPath of input.deletes) {
        const existing = state.files.get(delPath);
        if (existing) {
          existing.isDeleted = true;
          existing.chunks = [];
          existing.commitSha = input.targetCommitSha;
        }
      }
      for (const rename of input.renames) {
        const existing = state.files.get(rename.previousPath);
        if (existing) {
          state.files.delete(rename.previousPath);
          existing.filePath = rename.filePath;
          existing.commitSha = input.targetCommitSha;
          state.files.set(rename.filePath, existing);
        }
      }
      for (const upsert of input.upserts) {
        if (upsert.previousPath && upsert.previousPath !== upsert.filePath) {
          const prev = state.files.get(upsert.previousPath);
          if (prev) {
            prev.isDeleted = true;
            prev.chunks = [];
          }
        }
        state.files.set(upsert.filePath, {
          id: `cf-${upsert.filePath}`,
          filePath: upsert.filePath,
          contentHash: upsert.contentHash,
          isDeleted: false,
          commitSha: input.targetCommitSha,
          chunks: upsert.chunks.map((c) => ({
            content: c.content,
            startLine: c.startLine,
            endLine: c.endLine,
          })),
        });
      }
      state.policy.repository.lastIndexedCommitSha = input.targetCommitSha;
      const run = state.syncRuns.get(input.syncRunId);
      if (run) {
        run.status = 'COMPLETED';
        run.filesProcessed = input.filesProcessed;
        run.filesSkipped += input.filesSkipped;
        run.bytesProcessed = input.bytesProcessed;
      }
      if (job) {
        job.status = 'COMPLETED';
        job.leaseOwner = null;
      }
    },
    markJobCancelled: async (jobId, syncRunId) => {
      const job = state.jobs.get(jobId);
      if (job) {
        job.status = 'CANCELLED';
      }
      if (syncRunId) {
        const run = state.syncRuns.get(syncRunId);
        if (run) {
          run.status = 'CANCELLED';
        }
      }
    },
    markJobPaused: async (jobId, _reason, syncRunId, leaseOwner) => {
      const job = state.jobs.get(jobId);
      if (job && (!leaseOwner || job.leaseOwner === leaseOwner || job.status === 'PAUSED')) {
        job.status = 'PAUSED';
        job.pauseRequested = true;
        job.leaseOwner = null;
      }
      if (syncRunId) {
        const run = state.syncRuns.get(syncRunId);
        if (run) {
          run.status = 'PAUSED';
        }
      }
    },
  };

  return { store, state };
}

class InMemoryRedisSlotClient implements RedisSlotClient {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();
  private nowMs = 1_000_000;

  advanceTime(ms: number): void {
    this.nowMs += ms;
  }

  private getActive(key: string): { value: string; expiresAt: number } | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= this.nowMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  async set(
    key: string,
    value: string,
    _expiryMode: 'PX',
    time: number,
    _setMode: 'NX',
  ): Promise<'OK' | null> {
    if (this.getActive(key)) {
      return null;
    }
    this.store.set(key, { value, expiresAt: this.nowMs + time });
    return 'OK';
  }

  async eval(script: string, _numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    const key = String(args[0]);
    const ownerToken = String(args[1]);
    const active = this.getActive(key);
    if (!active || active.value !== ownerToken) {
      return 0;
    }
    if (script.includes('PEXPIRE')) {
      const ttl = Number(args[2]);
      active.expiresAt = this.nowMs + ttl;
      return 1;
    }
    if (script.includes('DEL')) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
}

describe('Phase 4 Worker Indexing & Queue', () => {
  describe('file-filter.ts exclusions & budgets', () => {
    it('excludes .git, node_modules, build dirs, secrets, lockfiles, sourcemaps, and binaries', () => {
      const excluded = [
        '.git/config',
        'node_modules/lodash/index.js',
        'apps/web/.next/server/app.js',
        'dist/main.js',
        'build/bundle.js',
        'coverage/lcov.info',
        'target/debug/app',
        'vendor/pkg/mod.go',
        '.env',
        '.env.local',
        '.env.production',
        'certs/server.pem',
        'certs/private.key',
        'keys/id_rsa',
        'keys/id_ed25519.pub',
        '.npmrc',
        '.pypirc',
        '.netrc',
        'pnpm-lock.yaml',
        'package-lock.json',
        'yarn.lock',
        'public/app.min.js',
        'public/app.js.map',
        'assets/logo.png',
        'bin/module.wasm',
      ];

      for (const path of excluded) {
        expect(isPathExcluded(path).excluded, `expected ${path} to be excluded`).toBe(true);
      }

      expect(isPathExcluded('src/services/auth.ts').excluded).toBe(false);
      expect(isPathExcluded('packages/contracts/src/jobs.ts').excluded).toBe(false);
    });

    it('rejects null-byte binary buffers and files larger than maxFileSizeBytes', () => {
      const limits: QueueLimitsConfig = { ...DEFAULT_QUEUE_LIMITS, maxFileSizeBytes: 100 };

      expect(
        evaluateFileCandidate(
          {
            filePath: 'src/binary-disguised.ts',
            buffer: Buffer.from([0x61, 0x62, 0x00, 0x63]),
          },
          limits,
        ),
      ).toEqual({ excluded: true, reason: 'binary_null_bytes' });

      expect(
        evaluateFileCandidate(
          {
            filePath: 'src/huge.ts',
            byteSize: 101,
          },
          limits,
        ),
      ).toEqual({ excluded: true, reason: 'exceeds_max_file_size_bytes' });

      expect(containsBinaryNullBytes(Buffer.from('const x = 1;\n', 'utf8'))).toBe(false);
    });
  });

  describe('chunker.ts secret redaction & line ranges', () => {
    it('redacts GitHub tokens, AWS keys, PEM keys, env assignments, JWTs, Google keys, and URL creds', () => {
      const fakeJwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890';
      const fakeGoogleKey = 'AIza' + 'SyD-TestKeyValue1234567890abcdefghi';
      const raw = [
        'const gh = "ghp_' + '1234567890abcdef123456";',
        'const aws = "AKIA' + 'IOSFODNN7EXAMPLE";',
        'API_KEY="super-secret-api-value"',
        `const jwt = "${fakeJwt}";`,
        `const gKey = "${fakeGoogleKey}";`,
        'const db = "https://atlas:mysecretpass@db.internal.example:8443/atlas";',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
      ].join('\n');

      const redacted = redactCodeContent(raw);
      expect(redacted).not.toContain('ghp_' + '1234567890abcdef123456');
      expect(redacted).not.toContain('AKIA' + 'IOSFODNN7EXAMPLE');
      expect(redacted).not.toContain('super-secret-api-value');
      expect(redacted).not.toContain(fakeJwt);
      expect(redacted).not.toContain(fakeGoogleKey);
      expect(redacted).not.toContain('mysecretpass');
      expect(redacted).not.toContain('MIIEowIBAAKCAQEA');

      const chunked = chunkCodeFile({
        filePath: 'src/secrets.ts',
        rawContent: raw,
        indexVersion: 'v1',
        maxLinesPerChunk: 3,
        overlapLines: 1,
      });

      expect(chunked.chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunked.chunks[0]?.startLine).toBe(1);
      for (const chunk of chunked.chunks) {
        expect(chunk.content).not.toContain('ghp_' + '1234567890abcdef123456');
        expect(chunk.content).not.toContain('super-secret-api-value');
        expect(chunk.content).not.toContain('mysecretpass');
      }
    });
  });

  describe('IncrementalIndexer (REPO_SYNC & CODE_INDEX)', () => {
    it('processes only changed/renamed/deleted files on incremental compare and skips unchanged contentHash', async () => {
      const unchangedContent = 'export const stable = true;\n';
      const { store, state } = createInMemoryStore({
        repository: {
          id: 'repo-1',
          owner: 'acme',
          name: 'atlas-demo',
          fullName: 'acme/atlas-demo',
          defaultBranch: 'main',
          lastIndexedCommitSha: 'commit-base',
          lastKnownCommitSha: 'commit-head',
        },
      });

      state.files.set('src/unchanged.ts', {
        id: 'cf-1',
        filePath: 'src/unchanged.ts',
        contentHash: computeContentHash(unchangedContent),
        isDeleted: false,
        commitSha: 'commit-base',
        chunks: [{ content: unchangedContent, startLine: 1, endLine: 1 }],
      });
      state.files.set('src/old-helper.ts', {
        id: 'cf-2',
        filePath: 'src/old-helper.ts',
        contentHash: computeContentHash('export const helper = 1;\n'),
        isDeleted: false,
        commitSha: 'commit-base',
        chunks: [{ content: 'export const helper = 1;\n', startLine: 1, endLine: 1 }],
      });
      state.files.set('src/removed.ts', {
        id: 'cf-3',
        filePath: 'src/removed.ts',
        contentHash: computeContentHash('export const old = 1;\n'),
        isDeleted: false,
        commitSha: 'commit-base',
        chunks: [{ content: 'export const old = 1;\n', startLine: 1, endLine: 1 }],
      });

      const blobs: Record<string, string> = {
        'blob-unchanged': unchangedContent,
        'blob-modified': 'export const updated = 42;\n',
        'blob-renamed': 'export const helper = 1;\n',
      };

      const dispatched: unknown[] = [];
      const queueBridge: WorkerQueueBridge = {
        dispatchCodeIndex: async (payload) => {
          dispatched.push(payload);
        },
      };

      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(async (): Promise<GithubCompareResult> => ({
          status: 'ahead',
          totalCommits: 1,
          truncated: false,
          files: [
            { filename: 'src/unchanged.ts', status: 'modified', sha: 'blob-unchanged' },
            { filename: 'src/updated.ts', status: 'added', sha: 'blob-modified' },
            {
              filename: 'src/new-helper.ts',
              previousFilename: 'src/old-helper.ts',
              status: 'renamed',
              sha: 'blob-renamed',
            },
            { filename: 'src/removed.ts', status: 'removed' },
            { filename: '.env.production', status: 'added', sha: 'blob-secret' },
            { filename: 'node_modules/pkg/a.js', status: 'added', sha: 'blob-nm' },
          ],
        })),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha): Promise<GithubBlobContent> => {
          const text = blobs[sha] ?? '';
          const buf = Buffer.from(text, 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const indexer = new IncrementalIndexer({
        store,
        github,
        queueBridge,
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      const syncResult = await indexer.processRepoSync({
        indexingJobId: 'job-sync-1',
        syncRunId: 'sync-1',
        workspaceId: 'ws-1',
        repositoryId: 'repo-1',
        installationId: 'inst-db-1',
        trigger: 'MANUAL',
        branch: 'main',
        baseCommitSha: 'commit-base',
        targetCommitSha: 'commit-head',
      });

      expect(syncResult.outcome).toBe('dispatched_code_index');
      expect(syncResult.isFullFallback).toBe(false);
      expect(syncResult.filesSkipped).toBe(2);
      expect(dispatched).toHaveLength(1);
      expect(github.getCommitTree).not.toHaveBeenCalled();

      const indexResult = await indexer.processCodeIndex(dispatched[0]);
      expect(indexResult.filesProcessed).toBe(2);
      expect(indexResult.filesSkipped).toBe(1);
      expect(state.files.get('src/removed.ts')?.isDeleted).toBe(true);
      expect(state.files.get('src/old-helper.ts')).toBeUndefined();
      expect(state.files.get('src/new-helper.ts')?.commitSha).toBe('commit-head');
      expect(state.files.get('src/updated.ts')?.chunks[0]?.content).toContain('updated = 42');
      expect(state.policy.repository.lastIndexedCommitSha).toBe('commit-head');
    });

    it('falls back to full tree index with explicit job log when baseline commit is missing', async () => {
      const { store, state } = createInMemoryStore();
      const dispatched: unknown[] = [];

      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(async (): Promise<GithubTreeResult> => ({
          sha: 'commit-head',
          truncated: false,
          entries: [
            { path: 'src/index.ts', mode: '100644', type: 'blob', sha: 'b1', size: 24 },
            { path: '.env', mode: '100644', type: 'blob', sha: 'b2', size: 12 },
          ],
        })),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          const buf = Buffer.from('export const x = 1;\n', 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const indexer = new IncrementalIndexer({
        store,
        github,
        queueBridge: {
          dispatchCodeIndex: async (payload) => {
            dispatched.push(payload);
          },
        },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      const result = await indexer.processRepoSync({
        indexingJobId: 'job-sync-1',
        syncRunId: 'sync-1',
        workspaceId: 'ws-1',
        repositoryId: 'repo-1',
        installationId: 'inst-db-1',
        trigger: 'MANUAL',
        branch: 'main',
        baseCommitSha: null,
        targetCommitSha: 'commit-head',
      });

      expect(result.isFullFallback).toBe(true);
      expect(result.changedFileCount).toBe(1);
      expect(result.filesSkipped).toBe(1);
      expect(github.compareCommits).not.toHaveBeenCalled();

      const logs = state.logs.get('job-sync-1') ?? [];
      expect(logs.some((entry) => entry.event === 'full_index_fallback')).toBe(true);
    });

    it('aborts cleanly at cancel/pause safe-point without partial writes to prior committed index', async () => {
      const priorContent = 'export const committed = true;\n';
      const { store, state } = createInMemoryStore({
        repository: {
          id: 'repo-1',
          owner: 'acme',
          name: 'atlas-demo',
          fullName: 'acme/atlas-demo',
          defaultBranch: 'main',
          lastIndexedCommitSha: 'commit-v1',
          lastKnownCommitSha: 'commit-v2',
        },
      });
      state.files.set('src/app.ts', {
        id: 'cf-existing',
        filePath: 'src/app.ts',
        contentHash: computeContentHash(priorContent),
        isDeleted: false,
        commitSha: 'commit-v1',
        chunks: [{ content: priorContent, startLine: 1, endLine: 1 }],
      });

      let blobCalls = 0;
      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          blobCalls += 1;
          if (blobCalls === 1) {
            state.policy.cancelRequested = true;
          }
          const buf = Buffer.from(`// ${sha}\nexport const v2 = true;\n`, 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const indexer = new IncrementalIndexer({
        store,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
        blobBatchSize: 1,
      });

      await expect(
        indexer.processCodeIndex({
          indexingJobId: 'job-index-1',
          syncRunId: 'sync-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          installationId: 'inst-db-1',
          branch: 'main',
          baseCommitSha: 'commit-v1',
          targetCommitSha: 'commit-v2',
          isFullFallback: false,
          changedFiles: [
            { action: 'upsert', filePath: 'src/app.ts', blobSha: 'b1' },
            { action: 'upsert', filePath: 'src/other.ts', blobSha: 'b2' },
          ],
        }),
      ).rejects.toBeInstanceOf(JobCancelledError);

      expect(state.commitCalls).toBe(0);
      expect(state.policy.repository.lastIndexedCommitSha).toBe('commit-v1');
      expect(state.files.get('src/app.ts')?.chunks[0]?.content).toBe(priorContent);
      expect(state.files.get('src/other.ts')).toBeUndefined();
      expect(state.jobs.get('job-index-1')?.status).toBe('CANCELLED');
    });
  });

  describe('backoff.ts error classification & exponential backoff', () => {
    it('classifies permanent errors vs retryable errors', () => {
      const permanentErrors = [
        new RepositoryDeselectedError(),
        new InstallationRevokedError(),
        new IntegrationDisconnectedError(),
        new GithubNotFoundError('missing'),
        new GithubAuthError('bad jwt'),
        new JobCancelledError(),
        new JobValidationError('bad payload'),
      ];

      for (const err of permanentErrors) {
        expect(classifyJobError(err).kind).toBe('permanent');
      }

      const rateLimit = classifyJobError(new GithubRateLimitError('slow down', 45));
      expect(rateLimit.kind).toBe('retryable');
      expect(rateLimit.retryAfterMs).toBe(45_000);

      expect(classifyJobError(new GithubTransientError('503')).kind).toBe('retryable');
    });

    it('classifies @atlas/ai-sdk configuration, provider, and rate-limit errors with redaction', () => {
      const configErr = classifyJobError(
        new AiConfigurationError('EMBEDDING_API_KEY is invalid: sk-' + 'testsecret1234567890abcd'),
      );
      expect(configErr.kind).toBe('permanent');
      expect(configErr.code).toBe('AI_CONFIGURATION_ERROR');
      expect(configErr.message).not.toContain('sk-' + 'testsecret1234567890abcd');
      expect(configErr.message).toContain('[REDACTED]');

      const permanentStatusCodes = [400, 401, 403, 404, 422];
      for (const statusCode of permanentStatusCodes) {
        const providerPerm = classifyJobError(
          new AiProviderError(`HTTP ${statusCode} with Bearer tok_secret_value_123456`, {
            provider: 'openai',
            statusCode,
            retryable: statusCode === 403,
          }),
        );
        expect(providerPerm.kind).toBe('permanent');
        expect(providerPerm.code).toBe('AI_PROVIDER_ERROR');
        expect(providerPerm.message).not.toContain('tok_secret_value_123456');
        expect(providerPerm.message).toContain('Bearer [REDACTED]');
      }

      const nonRetryableProviderErr = classifyJobError(
        new AiProviderError('Embedding dimension mismatch for openai: expected 1536, got 768', {
          provider: 'openai',
          retryable: false,
        }),
      );
      expect(nonRetryableProviderErr.kind).toBe('permanent');
      expect(nonRetryableProviderErr.code).toBe('AI_PROVIDER_ERROR');

      const server500Err = classifyJobError(
        new AiProviderError('AI provider (openai) returned HTTP 500: upstream failure', {
          provider: 'openai',
          statusCode: 500,
          retryable: true,
        }),
      );
      expect(server500Err.kind).toBe('retryable');
      expect(server500Err.code).toBe('AI_PROVIDER_TRANSIENT_ERROR');

      const networkErr = classifyJobError(
        new AiProviderError('AI provider (openai) request failed: ECONNRESET', {
          provider: 'openai',
          retryable: true,
        }),
      );
      expect(networkErr.kind).toBe('retryable');
      expect(networkErr.code).toBe('AI_PROVIDER_TRANSIENT_ERROR');

      const rateLimitWithHeader = classifyJobError(
        new AiRateLimitError(
          'AI provider (openai) rate limited (429): sk-' + 'ratelimitsecret12345678',
          {
            provider: 'openai',
            statusCode: 429,
            retryAfterSeconds: 30,
          },
        ),
      );
      expect(rateLimitWithHeader.kind).toBe('retryable');
      expect(rateLimitWithHeader.code).toBe('AI_RATE_LIMIT');
      expect(rateLimitWithHeader.retryAfterMs).toBe(30_000);
      expect(rateLimitWithHeader.message).not.toContain('sk-' + 'ratelimitsecret12345678');
      expect(rateLimitWithHeader.message).toContain('[REDACTED]');
      expect(
        computeEffectiveRetryDelayMs({
          attempt: 1,
          baseMs: 5_000,
          maxMs: 300_000,
          retryAfterMs: rateLimitWithHeader.retryAfterMs,
          randomFn: () => 0,
        }),
      ).toBe(30_000);

      const rateLimitWithoutHeader = classifyJobError(
        new AiRateLimitError('AI provider (openai) rate limited (429)', {
          provider: 'openai',
          statusCode: 429,
        }),
      );
      expect(rateLimitWithoutHeader.kind).toBe('retryable');
      expect(rateLimitWithoutHeader.code).toBe('AI_RATE_LIMIT');
      expect(rateLimitWithoutHeader.retryAfterMs).toBeUndefined();
    });

    it('grows backoff exponentially with cap, jitter, and Retry-After precedence', () => {
      expect(computeBackoffDelayMs(1, 5_000, 300_000, () => 0)).toBe(5_000);
      expect(computeBackoffDelayMs(2, 5_000, 300_000, () => 0)).toBe(10_000);
      expect(computeBackoffDelayMs(3, 5_000, 300_000, () => 0)).toBe(20_000);
      expect(computeBackoffDelayMs(10, 5_000, 300_000, () => 0)).toBe(300_000);
      expect(computeBackoffDelayMs(1, 5_000, 300_000, () => 0.9999)).toBe(6_250);

      expect(
        computeEffectiveRetryDelayMs({
          attempt: 1,
          baseMs: 5_000,
          maxMs: 300_000,
          retryAfterMs: 45_000,
          randomFn: () => 0,
        }),
      ).toBe(45_000);
    });
  });

  describe('bullmq-runner.ts workspace slot isolation, permanent fail, & lease reclaim', () => {
    it('defers Workspace A when slot is busy without incrementing attempts and allows Workspace B to run', async () => {
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      const jobRecords = new Map<
        string,
        { status: string; attempts: number; maxAttempts: number; dispatchGeneration: number }
      >([
        ['job-a1', { status: 'QUEUED', attempts: 0, maxAttempts: 4, dispatchGeneration: 0 }],
        ['job-a2', { status: 'QUEUED', attempts: 0, maxAttempts: 4, dispatchGeneration: 0 }],
        ['job-b1', { status: 'QUEUED', attempts: 0, maxAttempts: 4, dispatchGeneration: 0 }],
      ]);

      const leaseStore: WorkerLeaseStore = {
        acquireJobAttempt: async ({ indexingJobId }) => {
          const rec = jobRecords.get(indexingJobId);
          if (!rec) return { allowed: false, reason: 'not_found' };
          rec.attempts += 1;
          rec.status = 'PROCESSING';
          return { allowed: true, attempts: rec.attempts, maxAttempts: rec.maxAttempts };
        },
        renewJobLease: async () => {},
        markJobScheduledRetry: async ({ indexingJobId }) => {
          const rec = jobRecords.get(indexingJobId);
          if (rec) rec.status = 'QUEUED';
        },
        markJobCancelled: async ({ indexingJobId }) => {
          const rec = jobRecords.get(indexingJobId);
          if (rec) rec.status = 'CANCELLED';
        },
        markJobPaused: async ({ indexingJobId }) => {
          const rec = jobRecords.get(indexingJobId);
          if (rec) rec.status = 'PAUSED';
        },
        markJobPermanentFailure: async ({ indexingJobId }) => {
          const rec = jobRecords.get(indexingJobId);
          if (rec) rec.status = 'FAILED';
        },
        listExpiredProcessingJobs: async () => [],
        reclaimJobForRetry: async () => false,
      };

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        slotDeferralMs: 1_500,
        logger,
      });

      let releaseA1!: () => void;
      const a1Entered = new Promise<void>((resolve) => {
        void coordinator.executeWithLeaseAndSlot(
          { id: buildBullmqJobId('job-a1', 0), data: {}, moveToDelayed: vi.fn() },
          'tok-a1',
          {
            indexingJobId: 'job-a1',
            slotPrefix: 'atlas:slot:sync:workspace:ws-A',
            maxSlots: 1,
          },
          () =>
            new Promise<string>((done) => {
              resolve();
              releaseA1 = () => done('ok-a1');
            }),
        );
      });

      await a1Entered;

      const a2MoveToDelayed = vi.fn(async () => {});
      const jobA2: BullMqJobLike = {
        id: buildBullmqJobId('job-a2', 0),
        data: {},
        moveToDelayed: a2MoveToDelayed,
      };

      await expect(
        coordinator.executeWithLeaseAndSlot(
          jobA2,
          'tok-a2',
          {
            indexingJobId: 'job-a2',
            slotPrefix: 'atlas:slot:sync:workspace:ws-A',
            maxSlots: 1,
          },
          async () => 'should-not-run',
        ),
      ).rejects.toBeInstanceOf(DelayedError);

      expect(a2MoveToDelayed).toHaveBeenCalledTimes(1);
      expect(jobRecords.get('job-a2')?.attempts).toBe(0);

      const b1Result = await coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-b1', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-b1',
        {
          indexingJobId: 'job-b1',
          slotPrefix: 'atlas:slot:sync:workspace:ws-B',
          maxSlots: 1,
        },
        async () => 'ok-b1',
      );
      expect(b1Result).toBe('ok-b1');
      expect(jobRecords.get('job-b1')?.attempts).toBe(1);

      releaseA1();
    });

    it('enforces owner-token Lua release and reclaims expired leases with incremented dispatchGeneration', async () => {
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      const slotKey = await slotLocks.acquireSlot('atlas:slot:test', 1, 'owner-1', 5_000);
      expect(slotKey).toBe('atlas:slot:test:0');
      expect(await slotLocks.renewSlot(slotKey!, 'owner-2', 5_000)).toBe(false);
      expect(await slotLocks.releaseSlot(slotKey!, 'owner-2')).toBe(false);
      expect(await slotLocks.releaseSlot(slotKey!, 'owner-1')).toBe(true);

      const permFailures: string[] = [];
      const reclaimedCalls: Array<{ nextBullmqJobId: string; nextGeneration: number }> = [];
      const requeued: Array<{ nextBullmqJobId: string }> = [];

      const leaseStore: WorkerLeaseStore = {
        acquireJobAttempt: async () => ({ allowed: true, attempts: 1, maxAttempts: 4 }),
        renewJobLease: async () => {},
        markJobScheduledRetry: async () => {},
        markJobCancelled: async () => {},
        markJobPaused: async () => {},
        markJobPermanentFailure: async ({ indexingJobId }) => {
          permFailures.push(indexingJobId);
        },
        listExpiredProcessingJobs: async () => [
          {
            id: 'stale-job-1',
            jobType: 'REPO_SYNC',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            syncRunId: 'sync-1',
            commitSha: 'sha-1',
            branch: 'main',
            attempts: 1,
            maxAttempts: 4,
            dispatchGeneration: 0,
            bullmqJobId: buildBullmqJobId('stale-job-1', 0),
            syncRun: {
              id: 'sync-1',
              installationId: 'inst-1',
              trigger: 'MANUAL',
              targetBranch: 'main',
              baseCommitSha: null,
              targetCommitSha: 'sha-1',
            },
          },
          {
            id: 'exhausted-job-2',
            jobType: 'REPO_SYNC',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            syncRunId: 'sync-2',
            commitSha: 'sha-2',
            branch: 'main',
            attempts: 4,
            maxAttempts: 4,
            dispatchGeneration: 2,
            bullmqJobId: buildBullmqJobId('exhausted-job-2', 2),
            syncRun: null,
          },
        ],
        reclaimJobForRetry: async ({ indexingJobId, nextGeneration, nextBullmqJobId }) => {
          reclaimedCalls.push({ nextBullmqJobId, nextGeneration });
          return indexingJobId === 'stale-job-1';
        },
      };

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger,
      });

      const requeuePort: WorkerRequeuePort = {
        resolvePayload: async ({ fallbackPayload }) => fallbackPayload,
        requeueJob: async (params) => {
          requeued.push({ nextBullmqJobId: params.nextBullmqJobId });
        },
      };

      const reclaimResult = await coordinator.reclaimExpiredLeases(requeuePort);
      expect(reclaimResult).toEqual({ reclaimed: 1, failedExhausted: 1 });
      expect(reclaimedCalls).toEqual([
        { nextBullmqJobId: buildBullmqJobId('stale-job-1', 1), nextGeneration: 1 },
      ]);
      expect(requeued).toEqual([{ nextBullmqJobId: buildBullmqJobId('stale-job-1', 1) }]);
      expect(permFailures).toEqual(['exhausted-job-2']);

      await expect(
        coordinator.executeWithLeaseAndSlot(
          { id: buildBullmqJobId('job-perm', 0), data: {}, moveToDelayed: vi.fn() },
          'tok-perm',
          { indexingJobId: 'job-perm', slotPrefix: 'atlas:slot:perm', maxSlots: 1 },
          async () => {
            throw new RepositoryDeselectedError();
          },
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(permFailures).toContain('job-perm');
    });
  });

  describe('Phase 4 Gate 2 regression fixes', () => {
    it('builds BullMQ-compliant jobIds without colons and passes BullMQ Job.validateOptions', () => {
      const id = buildBullmqJobId('cm4job123', 2);
      expect(id).toBe('cm4job123__g2');
      expect(id).not.toContain(':');

      const validateOptions = (
        BullMqRealJob.prototype as unknown as {
          validateOptions: (opts: { jobId: string }) => void;
        }
      ).validateOptions;
      expect(() => validateOptions.call({ opts: { jobId: id } }, { jobId: id })).not.toThrow();
      expect(() =>
        validateOptions.call({ opts: { jobId: 'cm4job123:g2' } }, { jobId: 'cm4job123:g2' }),
      ).toThrow('Custom Id cannot contain :');
    });

    it('finalizes JobCancelledError as CANCELLED via markJobCancelled without calling markJobPermanentFailure or throwing', async () => {
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      const cancelledCalls: Array<{ indexingJobId: string; syncRunId?: string | null }> = [];
      const permFailCalls: string[] = [];

      const leaseStore: WorkerLeaseStore = {
        acquireJobAttempt: async () => ({
          allowed: true,
          attempts: 1,
          maxAttempts: 4,
          syncRunId: 'sync-cancel-1',
        }),
        renewJobLease: async () => {},
        markJobScheduledRetry: async () => {},
        markJobCancelled: async ({ indexingJobId, syncRunId }) => {
          cancelledCalls.push({ indexingJobId, syncRunId });
        },
        markJobPaused: async () => {},
        markJobPermanentFailure: async ({ indexingJobId }) => {
          permFailCalls.push(indexingJobId);
        },
        listExpiredProcessingJobs: async () => [],
        reclaimJobForRetry: async () => false,
      };

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger,
      });

      const result = await coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-cancel-1', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-cancel',
        {
          indexingJobId: 'job-cancel-1',
          syncRunId: 'sync-cancel-1',
          slotPrefix: 'atlas:slot:cancel',
          maxSlots: 1,
        },
        async () => {
          throw new JobCancelledError('Cancelled at safe point');
        },
      );

      expect(result).toBeUndefined();
      expect(cancelledCalls).toEqual([
        { indexingJobId: 'job-cancel-1', syncRunId: 'sync-cancel-1' },
      ]);
      expect(permFailCalls).toEqual([]);
    });

    it('rejects terminal/paused/stale-generation acquireJobAttempt, syncs cancelled SyncRun, and guards markJobPermanentFailure against CANCELLED', async () => {
      type JobRow = {
        id: string;
        status: string;
        attempts: number;
        maxAttempts: number;
        cancelRequested: boolean;
        pauseRequested: boolean;
        startedAt: Date | null;
        syncRunId: string | null;
        bullmqJobId: string | null;
        dispatchGeneration: number;
        leaseOwner: string | null;
        leaseExpiresAt: Date | null;
        errorCode: string | null;
      };
      type SyncRunRow = {
        id: string;
        status: string;
        errorCode: string | null;
      };

      const jobs = new Map<string, JobRow>([
        [
          'job-completed',
          {
            id: 'job-completed',
            status: 'COMPLETED',
            attempts: 1,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: new Date(),
            syncRunId: 'sync-1',
            bullmqJobId: 'job-completed__g0',
            dispatchGeneration: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: null,
          },
        ],
        [
          'job-failed',
          {
            id: 'job-failed',
            status: 'FAILED',
            attempts: 4,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: new Date(),
            syncRunId: 'sync-2',
            bullmqJobId: 'job-failed__g0',
            dispatchGeneration: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: 'ERR',
          },
        ],
        [
          'job-stale',
          {
            id: 'job-stale',
            status: 'QUEUED',
            attempts: 1,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: new Date(),
            syncRunId: 'sync-3',
            bullmqJobId: 'job-stale__g1',
            dispatchGeneration: 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: null,
          },
        ],
        [
          'job-cancelled',
          {
            id: 'job-cancelled',
            status: 'CANCELLED',
            attempts: 1,
            maxAttempts: 4,
            cancelRequested: true,
            pauseRequested: false,
            startedAt: new Date(),
            syncRunId: 'sync-cancelled',
            bullmqJobId: 'job-cancelled__g0',
            dispatchGeneration: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            errorCode: 'JOB_CANCELLED',
          },
        ],
      ]);

      const syncRuns = new Map<string, SyncRunRow>([
        ['sync-cancelled', { id: 'sync-cancelled', status: 'PROCESSING', errorCode: null }],
      ]);

      const matchesFilter = (val: unknown, cond: unknown): boolean => {
        if (cond === undefined) return true;
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
          const obj = cond as Record<string, unknown>;
          if ('in' in obj && Array.isArray(obj.in)) {
            return obj.in.includes(val);
          }
          if ('notIn' in obj && Array.isArray(obj.notIn)) {
            return !obj.notIn.includes(val);
          }
        }
        return val === cond;
      };

      const matchesJobWhere = (row: JobRow, where: Record<string, unknown>): boolean => {
        for (const [k, v] of Object.entries(where)) {
          if (k === 'OR' && Array.isArray(v)) {
            if (!v.some((sub) => matchesJobWhere(row, sub as Record<string, unknown>))) {
              return false;
            }
            continue;
          }
          if (!matchesFilter((row as Record<string, unknown>)[k], v)) {
            return false;
          }
        }
        return true;
      };

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of jobs.values()) {
              if (matchesJobWhere(row, where)) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        syncRun: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of syncRuns.values()) {
              const matches = Object.entries(where).every(([k, v]) =>
                matchesFilter((row as Record<string, unknown>)[k], v),
              );
              if (matches) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        },
      } as unknown as PrismaClient;

      const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);

      await expect(
        leaseStore.acquireJobAttempt({
          indexingJobId: 'job-completed',
          bullmqJobId: 'job-completed__g0',
          leaseOwner: 'w1',
          leaseExpiresAt: new Date(Date.now() + 10_000),
        }),
      ).resolves.toMatchObject({ allowed: false, reason: 'completed' });

      await expect(
        leaseStore.acquireJobAttempt({
          indexingJobId: 'job-failed',
          bullmqJobId: 'job-failed__g0',
          leaseOwner: 'w1',
          leaseExpiresAt: new Date(Date.now() + 10_000),
        }),
      ).resolves.toMatchObject({ allowed: false, reason: 'failed' });

      await expect(
        leaseStore.acquireJobAttempt({
          indexingJobId: 'job-stale',
          bullmqJobId: 'job-stale__g0',
          leaseOwner: 'w1',
          leaseExpiresAt: new Date(Date.now() + 10_000),
        }),
      ).resolves.toMatchObject({ allowed: false, reason: 'stale_generation' });

      await expect(
        leaseStore.acquireJobAttempt({
          indexingJobId: 'job-cancelled',
          bullmqJobId: 'job-cancelled__g0',
          leaseOwner: 'w1',
          leaseExpiresAt: new Date(Date.now() + 10_000),
        }),
      ).resolves.toMatchObject({ allowed: false, reason: 'cancelled' });

      expect(syncRuns.get('sync-cancelled')?.status).toBe('CANCELLED');

      await leaseStore.markJobPermanentFailure({
        indexingJobId: 'job-cancelled',
        syncRunId: 'sync-cancelled',
        errorCode: 'ERR_SHOULD_NOT_OVERWRITE',
        errorMessage: 'should not overwrite',
        isPermanentFailure: true,
      });
      expect(jobs.get('job-cancelled')?.status).toBe('CANCELLED');
      expect(syncRuns.get('sync-cancelled')?.status).toBe('CANCELLED');
    });

    it('marks CODE_INDEX/AI_ANALYSIS FAILED instead of QUEUED during reclaimExpiredLeases if payload is unavailable', async () => {
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      const reclaimCalls: string[] = [];
      const permFailures: Array<{
        indexingJobId: string;
        syncRunId?: string | null;
        errorCode: string;
      }> = [];

      const leaseStore: WorkerLeaseStore = {
        acquireJobAttempt: async () => ({ allowed: true, attempts: 1, maxAttempts: 4 }),
        renewJobLease: async () => {},
        markJobScheduledRetry: async () => {},
        markJobCancelled: async () => {},
        markJobPaused: async () => {},
        markJobPermanentFailure: async (params) => {
          permFailures.push({
            indexingJobId: params.indexingJobId,
            syncRunId: params.syncRunId,
            errorCode: params.errorCode,
          });
        },
        listExpiredProcessingJobs: async () => [
          {
            id: 'code-index-lost',
            jobType: 'CODE_INDEX',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            syncRunId: 'sync-lost',
            commitSha: 'sha-1',
            branch: 'main',
            attempts: 1,
            maxAttempts: 4,
            dispatchGeneration: 0,
            bullmqJobId: buildBullmqJobId('code-index-lost', 0),
            syncRun: null,
          },
        ],
        reclaimJobForRetry: async ({ indexingJobId }) => {
          reclaimCalls.push(indexingJobId);
          return true;
        },
      };

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger,
      });

      const requeued: string[] = [];
      const result = await coordinator.reclaimExpiredLeases({
        resolvePayload: async () => null,
        requeueJob: async ({ nextBullmqJobId }) => {
          requeued.push(nextBullmqJobId);
        },
      });

      expect(result).toEqual({ reclaimed: 0, failedExhausted: 1 });
      expect(reclaimCalls).toEqual([]);
      expect(requeued).toEqual([]);
      expect(permFailures).toEqual([
        {
          indexingJobId: 'code-index-lost',
          syncRunId: 'sync-lost',
          errorCode: 'RECLAIM_PAYLOAD_UNAVAILABLE',
        },
      ]);
    });

    it('re-dispatches QUEUED deduplicated CODE_INDEX job on REPO_SYNC retry and filters enqueueOrDeduplicateCodeIndexJob by workspaceId', async () => {
      const { store } = createInMemoryStore();
      let enqueueCalls = 0;
      store.enqueueOrDeduplicateCodeIndexJob = async (input) => {
        enqueueCalls += 1;
        return {
          indexingJobId: 'job-index-stranded',
          dispatchGeneration: 0,
          bullmqJobId: buildBullmqJobId('job-index-stranded', 0),
          status: 'QUEUED',
          deduplicated: enqueueCalls > 1,
          payload: {
            indexingJobId: 'job-index-stranded',
            syncRunId: input.syncRunId,
            workspaceId: input.workspaceId,
            repositoryId: input.repositoryId,
            installationId: input.installationId,
            branch: input.branch,
            baseCommitSha: input.baseCommitSha,
            targetCommitSha: input.targetCommitSha,
            isFullFallback: input.isFullFallback,
            changedFiles: input.changedFiles,
          },
        };
      };

      let dispatchAttempts = 0;
      const dispatchedIds: string[] = [];
      const queueBridge: WorkerQueueBridge = {
        dispatchCodeIndex: async (_payload, opts) => {
          dispatchAttempts += 1;
          if (dispatchAttempts === 1) {
            throw new Error('Redis ECONNRESET');
          }
          dispatchedIds.push(opts.jobId);
        },
      };

      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(async () => ({
          sha: 'commit-head',
          truncated: false,
          entries: [{ path: 'src/a.ts', mode: '100644', type: 'blob', sha: 'b1', size: 10 }],
        })),
        getBlobContent: vi.fn(),
      };

      const indexer = new IncrementalIndexer({
        store,
        github,
        queueBridge,
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      const payload = {
        indexingJobId: 'job-sync-1',
        syncRunId: 'sync-1',
        workspaceId: 'ws-1',
        repositoryId: 'repo-1',
        installationId: 'inst-db-1',
        trigger: 'MANUAL' as const,
        branch: 'main',
        baseCommitSha: null,
        targetCommitSha: 'commit-head',
      };

      await expect(indexer.processRepoSync(payload)).rejects.toThrow('Redis ECONNRESET');
      const retryResult = await indexer.processRepoSync(payload);
      expect(retryResult.outcome).toBe('dispatched_code_index');
      expect(dispatchedIds).toEqual([buildBullmqJobId('job-index-stranded', 0)]);

      const seenWhere: Array<Record<string, unknown>> = [];
      const fakePrisma = {
        indexingJob: {
          findFirst: async ({ where }: { where: Record<string, unknown> }) => {
            seenWhere.push(where);
            return {
              id: 'existing-ci',
              status: 'QUEUED',
              dispatchGeneration: 0,
              bullmqJobId: 'existing-ci__g0',
            };
          },
        },
      } as unknown as PrismaClient;
      const prismaStore = new PrismaWorkerIndexingStore(fakePrisma);
      const dedupRes = await prismaStore.enqueueOrDeduplicateCodeIndexJob({
        workspaceId: 'ws-explicit',
        repositoryId: 'repo-1',
        syncRunId: 'sync-1',
        installationId: 'inst-1',
        branch: 'main',
        baseCommitSha: null,
        targetCommitSha: 'sha-head',
        maxAttempts: 4,
        isFullFallback: false,
        changedFiles: [],
      });
      expect(seenWhere[0]?.workspaceId).toBe('ws-explicit');
      expect(dedupRes.status).toBe('QUEUED');
      expect(dedupRes.bullmqJobId).toBe('existing-ci__g0');
    });

    it('hardens chunker secret redaction and file-filter case-insensitive dirs and .env* exclusions', () => {
      const sample = [
        'const API_KEY: string = "super-secret-ts-value";',
        'const TOKEN = `template-secret-value`;',
        'API_SECRET="my secret with spaces"',
        '-----BEGIN PGP PRIVATE KEY BLOCK-----\nsecret-pgp-body\n-----END PGP PRIVATE KEY BLOCK-----',
      ].join('\n');

      const redacted = redactCodeContent(sample);
      expect(redacted).toContain('const API_KEY: string = "[REDACTED]";');
      expect(redacted).toContain('const TOKEN = `[REDACTED]`;');
      expect(redacted).toContain('API_SECRET="[REDACTED]"');
      expect(redacted).not.toContain('super-secret-ts-value');
      expect(redacted).not.toContain('template-secret-value');
      expect(redacted).not.toContain('my secret with spaces');
      expect(redacted).not.toContain('secret-pgp-body');

      expect(isPathExcluded('Node_Modules/pkg/index.js').excluded).toBe(true);
      expect(isPathExcluded('DIST/bundle.js').excluded).toBe(true);
      expect(isPathExcluded('.envrc').excluded).toBe(true);
      expect(isPathExcluded('.env_prod').excluded).toBe(true);
      expect(isPathExcluded('.ENV.local').excluded).toBe(true);
    });

    it('rejects truncated trees in processRepoSync, enforces pre-fetch budget & UTF-8 byte limits in processCodeIndex, and handles renames without P2002', async () => {
      const { store } = createInMemoryStore();
      const githubTruncated: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(async () => ({
          sha: 'commit-head',
          truncated: true,
          entries: [],
        })),
        getBlobContent: vi.fn(),
      };

      const indexerTruncated = new IncrementalIndexer({
        store,
        github: githubTruncated,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      await expect(
        indexerTruncated.processRepoSync({
          indexingJobId: 'job-sync-1',
          syncRunId: 'sync-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          installationId: 'inst-db-1',
          trigger: 'MANUAL',
          branch: 'main',
          baseCommitSha: null,
          targetCommitSha: 'commit-head',
        }),
      ).rejects.toBeInstanceOf(JobValidationError);

      const { store: codeStore } = createInMemoryStore();
      let getBlobCalls = 0;
      const githubUtf8: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          getBlobCalls += 1;
          if (sha === 'sha-invalid-utf8') {
            return {
              sha,
              size: 60,
              encoding: 'base64',
              buffer: Buffer.alloc(60, 0xff),
            };
          }
          const buf = Buffer.from('export const ok = 1;\n', 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const tightLimits: QueueLimitsConfig = {
        ...DEFAULT_QUEUE_LIMITS,
        maxFileSizeBytes: 100,
        maxFilesPerJob: 1,
        maxTotalBytesPerJob: 100,
      };
      const indexerBudget = new IncrementalIndexer({
        store: codeStore,
        github: githubUtf8,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: tightLimits,
        indexVersion: 'v1',
      });

      const budgetResult = await indexerBudget.processCodeIndex({
        indexingJobId: 'job-index-1',
        syncRunId: 'sync-1',
        workspaceId: 'ws-1',
        repositoryId: 'repo-1',
        installationId: 'inst-db-1',
        branch: 'main',
        baseCommitSha: 'c1',
        targetCommitSha: 'c2',
        isFullFallback: false,
        changedFiles: [
          { action: 'upsert', filePath: 'src/bad-utf8.ts', blobSha: 'sha-invalid-utf8' },
          { action: 'upsert', filePath: 'src/first-valid.ts', blobSha: 'sha-valid-1' },
          { action: 'upsert', filePath: 'src/second-never-fetched.ts', blobSha: 'sha-valid-2' },
        ],
      });

      expect(budgetResult.filesProcessed).toBe(1);
      expect(budgetResult.filesSkipped).toBe(2);
      expect(budgetResult.bytesProcessed).toBeLessThanOrEqual(100);
      expect(getBlobCalls).toBe(2);

      const codeFiles = new Map<
        string,
        {
          id: string;
          workspaceId: string;
          repositoryId: string;
          filePath: string;
          isDeleted: boolean;
          branch: string;
          commitSha: string;
        }
      >([
        [
          'cf-a',
          {
            id: 'cf-a',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            filePath: 'src/a.ts',
            isDeleted: false,
            branch: 'main',
            commitSha: 'c1',
          },
        ],
        [
          'cf-b',
          {
            id: 'cf-b',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            filePath: 'src/b.ts',
            isDeleted: false,
            branch: 'main',
            commitSha: 'c1',
          },
        ],
        [
          'cf-c',
          {
            id: 'cf-c',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            filePath: 'src/c.ts',
            isDeleted: false,
            branch: 'main',
            commitSha: 'c1',
          },
        ],
      ]);

      const assertNoUniqueViolation = (excludeId: string, filePath: string) => {
        for (const row of codeFiles.values()) {
          if (row.id !== excludeId && row.filePath === filePath) {
            const err = new Error('Unique constraint failed') as Error & { code: string };
            err.code = 'P2002';
            throw err;
          }
        }
      };

      const fakeCommitPrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
          fn(fakeCommitPrisma),
        codeFile: {
          findUnique: async ({
            where,
          }: {
            where: { workspaceId_repositoryId_filePath: { filePath: string } };
          }) => {
            const target = where.workspaceId_repositoryId_filePath.filePath;
            return Array.from(codeFiles.values()).find((f) => f.filePath === target) ?? null;
          },
          update: async ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const row = codeFiles.get(where.id)!;
            if (typeof data.filePath === 'string') {
              assertNoUniqueViolation(where.id, data.filePath);
            }
            Object.assign(row, data);
            return row;
          },
          delete: async ({ where }: { where: { id: string } }) => {
            const row = codeFiles.get(where.id)!;
            codeFiles.delete(where.id);
            return row;
          },
          upsert: async () => ({ id: 'unused' }),
        },
        codeChunk: {
          deleteMany: async () => ({ count: 0 }),
          updateMany: async () => ({ count: 0 }),
          createMany: async () => ({ count: 0 }),
        },
        indexingJob: {
          updateMany: async () => ({ count: 1 }),
        },
        githubRepository: {
          updateMany: async () => ({ count: 1 }),
        },
        syncRun: {
          updateMany: async () => ({ count: 1 }),
        },
      } as unknown as PrismaClient;

      const commitStore = new PrismaWorkerIndexingStore(fakeCommitPrisma);
      await expect(
        commitStore.commitIndexBatch({
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          syncRunId: 'sync-1',
          indexingJobId: 'job-index-1',
          branch: 'main',
          targetCommitSha: 'c2',
          upserts: [],
          renames: [
            { previousPath: 'src/a.ts', filePath: 'src/b.ts' },
            { previousPath: 'src/b.ts', filePath: 'src/c.ts' },
          ],
          deletes: [],
          filesProcessed: 2,
          filesSkipped: 0,
          bytesProcessed: 20,
        }),
      ).resolves.toBeUndefined();

      expect(codeFiles.get('cf-a')?.filePath).toBe('src/b.ts');
      expect(codeFiles.get('cf-b')?.filePath).toBe('src/c.ts');
      expect(codeFiles.has('cf-c')).toBe(false);
    });

    it('fences zombie worker commits with StaleLeaseError so zero CodeFile/CodeChunk/lastIndexedCommitSha writes commit and new owner job is untouched', async () => {
      type JobRow = {
        id: string;
        workspaceId: string;
        status: string;
        attempts: number;
        maxAttempts: number;
        cancelRequested: boolean;
        pauseRequested: boolean;
        startedAt: Date | null;
        completedAt: Date | null;
        syncRunId: string | null;
        bullmqJobId: string | null;
        dispatchGeneration: number;
        leaseOwner: string | null;
        leaseExpiresAt: Date | null;
        lastHeartbeatAt: Date | null;
        nextRetryAt: Date | null;
        errorCode: string | null;
        errorMessage: string | null;
        isPermanentFailure: boolean;
      };
      type SyncRunRow = {
        id: string;
        workspaceId: string;
        status: string;
        completedAt: Date | null;
        filesProcessed: number;
        filesSkipped: number;
        bytesProcessed: number;
        errorCode: string | null;
        errorMessage: string | null;
      };
      type RepoRow = {
        id: string;
        workspaceId: string;
        lastIndexedCommitSha: string | null;
        lastSyncedAt: Date | null;
      };
      type CodeFileRow = {
        id: string;
        workspaceId: string;
        repositoryId: string;
        filePath: string;
        contentHash: string;
        isDeleted: boolean;
        branch: string;
        commitSha: string;
      };
      type CodeChunkRow = {
        id: string;
        codeFileId: string;
        filePath: string;
        content: string;
      };

      const jobs = new Map<string, JobRow>([
        [
          'job-zombie-ci',
          {
            id: 'job-zombie-ci',
            workspaceId: 'ws-1',
            status: 'QUEUED',
            attempts: 0,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: null,
            completedAt: null,
            syncRunId: 'sync-zombie',
            bullmqJobId: buildBullmqJobId('job-zombie-ci', 0),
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
        [
          'job-zombie-sync',
          {
            id: 'job-zombie-sync',
            workspaceId: 'ws-1',
            status: 'PROCESSING',
            attempts: 1,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: new Date(),
            completedAt: null,
            syncRunId: 'sync-zombie',
            bullmqJobId: buildBullmqJobId('job-zombie-sync', 1),
            dispatchGeneration: 1,
            leaseOwner: 'worker-2-active',
            leaseExpiresAt: new Date(Date.now() + 60_000),
            lastHeartbeatAt: new Date(),
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            isPermanentFailure: false,
          },
        ],
      ]);

      const syncRuns = new Map<string, SyncRunRow>([
        [
          'sync-zombie',
          {
            id: 'sync-zombie',
            workspaceId: 'ws-1',
            status: 'PROCESSING',
            completedAt: null,
            filesProcessed: 0,
            filesSkipped: 0,
            bytesProcessed: 0,
            errorCode: null,
            errorMessage: null,
          },
        ],
      ]);

      const repos = new Map<string, RepoRow>([
        [
          'repo-1',
          {
            id: 'repo-1',
            workspaceId: 'ws-1',
            lastIndexedCommitSha: 'commit-v1',
            lastSyncedAt: null,
          },
        ],
      ]);

      const codeFiles = new Map<string, CodeFileRow>([
        [
          'cf-existing',
          {
            id: 'cf-existing',
            workspaceId: 'ws-1',
            repositoryId: 'repo-1',
            filePath: 'src/app.ts',
            contentHash: computeContentHash('export const v1 = 1;\n'),
            isDeleted: false,
            branch: 'main',
            commitSha: 'commit-v1',
          },
        ],
      ]);
      const codeChunks = new Map<string, CodeChunkRow>([
        [
          'chk-1',
          {
            id: 'chk-1',
            codeFileId: 'cf-existing',
            filePath: 'src/app.ts',
            content: 'export const v1 = 1;\n',
          },
        ],
      ]);

      const matchesFilter = (val: unknown, cond: unknown): boolean => {
        if (cond === undefined) return true;
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
          const obj = cond as Record<string, unknown>;
          if ('in' in obj && Array.isArray(obj.in)) {
            return obj.in.includes(val);
          }
          if ('notIn' in obj && Array.isArray(obj.notIn)) {
            return !obj.notIn.includes(val);
          }
          if ('lt' in obj && obj.lt instanceof Date) {
            return val instanceof Date && val.getTime() < obj.lt.getTime();
          }
          if ('increment' in obj && typeof obj.increment === 'number') {
            return true;
          }
        }
        return val === cond;
      };

      const matchesRowWhere = (
        row: Record<string, unknown>,
        where: Record<string, unknown>,
      ): boolean => {
        for (const [k, v] of Object.entries(where)) {
          if (k === 'OR' && Array.isArray(v)) {
            if (!v.some((sub) => matchesRowWhere(row, sub as Record<string, unknown>))) {
              return false;
            }
            continue;
          }
          if (!matchesFilter(row[k], v)) {
            return false;
          }
        }
        return true;
      };

      const applyUpdateData = (row: Record<string, unknown>, data: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(data)) {
          if (v === undefined) continue;
          if (
            v &&
            typeof v === 'object' &&
            !Array.isArray(v) &&
            !(v instanceof Date) &&
            'increment' in v
          ) {
            const inc = (v as { increment: number }).increment;
            row[k] = Number(row[k] ?? 0) + inc;
          } else {
            row[k] = v;
          }
        }
      };

      let chunkSeq = 1;
      let fileSeq = 1;
      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
          findFirst: async ({ where }: { where: Record<string, unknown> }) =>
            Array.from(jobs.values()).find((j) =>
              matchesRowWhere(j as unknown as Record<string, unknown>, where),
            ) ?? null,
          findMany: async ({ where }: { where: Record<string, unknown> }) =>
            Array.from(jobs.values())
              .filter((j) => matchesRowWhere(j as unknown as Record<string, unknown>, where))
              .map((j) => ({
                ...j,
                jobType: 'CODE_INDEX' as const,
                repositoryId: 'repo-1',
                commitSha: 'commit-v2',
                branch: 'main',
                syncRun: null,
              })),
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of jobs.values()) {
              if (matchesRowWhere(row as unknown as Record<string, unknown>, where)) {
                applyUpdateData(row as unknown as Record<string, unknown>, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        githubRepository: {
          findFirst: async ({ where }: { where: Record<string, unknown> }) => {
            const repo = Array.from(repos.values()).find((r) =>
              matchesRowWhere(r as unknown as Record<string, unknown>, where),
            );
            if (!repo) return null;
            return {
              ...repo,
              owner: 'acme',
              name: 'atlas-demo',
              fullName: 'acme/atlas-demo',
              defaultBranch: 'main',
              selected: true,
              installationId: 'inst-db-1',
              lastKnownCommitSha: 'commit-v2',
              installation: {
                id: 'inst-db-1',
                installationId: '9001',
                status: 'ACTIVE',
                integration: { status: 'ACTIVE' },
              },
            };
          },
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of repos.values()) {
              if (matchesRowWhere(row as unknown as Record<string, unknown>, where)) {
                applyUpdateData(row as unknown as Record<string, unknown>, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        syncRun: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of syncRuns.values()) {
              if (matchesRowWhere(row as unknown as Record<string, unknown>, where)) {
                applyUpdateData(row as unknown as Record<string, unknown>, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        codeFile: {
          findMany: async () => Array.from(codeFiles.values()),
          findUnique: async ({
            where,
          }: {
            where: { workspaceId_repositoryId_filePath: { filePath: string } };
          }) =>
            Array.from(codeFiles.values()).find(
              (f) => f.filePath === where.workspaceId_repositoryId_filePath.filePath,
            ) ?? null,
          upsert: async ({
            where,
            create,
            update,
          }: {
            where: { workspaceId_repositoryId_filePath: { filePath: string } };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const existing = Array.from(codeFiles.values()).find(
              (f) => f.filePath === where.workspaceId_repositoryId_filePath.filePath,
            );
            if (existing) {
              Object.assign(existing, update);
              return existing;
            }
            const created = { id: `cf-${++fileSeq}`, ...create } as CodeFileRow;
            codeFiles.set(created.id, created);
            return created;
          },
          update: async ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const row = codeFiles.get(where.id)!;
            Object.assign(row, data);
            return row;
          },
          delete: async ({ where }: { where: { id: string } }) => {
            const row = codeFiles.get(where.id)!;
            codeFiles.delete(where.id);
            return row;
          },
        },
        codeChunk: {
          deleteMany: async ({ where }: { where: { codeFileId: string } }) => {
            let count = 0;
            for (const [id, chunk] of codeChunks.entries()) {
              if (chunk.codeFileId === where.codeFileId) {
                codeChunks.delete(id);
                count += 1;
              }
            }
            return { count };
          },
          updateMany: async () => ({ count: 0 }),
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            for (const item of data) {
              const id = `chk-${++chunkSeq}`;
              codeChunks.set(id, {
                id,
                codeFileId: String(item.codeFileId),
                filePath: String(item.filePath),
                content: String(item.content),
              });
            }
            return { count: data.length };
          },
        },
      } as unknown as PrismaClient;

      const indexingStore = new PrismaWorkerIndexingStore(fakePrisma);
      const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);
      const markPermSpy = vi.spyOn(leaseStore, 'markJobPermanentFailure');
      const markRetrySpy = vi.spyOn(leaseStore, 'markJobScheduledRetry');

      await expect(
        indexingStore.completeRepoSyncWithNoChanges({
          indexingJobId: 'job-zombie-sync',
          syncRunId: 'sync-zombie',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          targetCommitSha: 'commit-v2',
          filesSkipped: 0,
          isFullFallback: false,
          leaseOwner: 'worker-1-stale',
        }),
      ).rejects.toBeInstanceOf(StaleLeaseError);
      await expect(
        indexingStore.completeRepoSyncJob('job-zombie-sync', 'worker-1-stale'),
      ).rejects.toBeInstanceOf(StaleLeaseError);
      expect(repos.get('repo-1')?.lastIndexedCommitSha).toBe('commit-v1');
      expect(jobs.get('job-zombie-sync')?.status).toBe('PROCESSING');
      expect(jobs.get('job-zombie-sync')?.leaseOwner).toBe('worker-2-active');

      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });
      const nowMs = Date.now();
      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 1_000,
        heartbeatIntervalMs: 60_000,
        logger,
        nowFn: () => nowMs,
      });

      let simulatedReclaim = false;
      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          const buf = Buffer.from('export const v2 = 2;\n', 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const indexer = new IncrementalIndexer({
        store: indexingStore,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      const origCommit = indexingStore.commitIndexBatch.bind(indexingStore);
      vi.spyOn(indexingStore, 'commitIndexBatch').mockImplementationOnce(async (input) => {
        if (!simulatedReclaim) {
          simulatedReclaim = true;
          const job = jobs.get('job-zombie-ci')!;
          job.leaseExpiresAt = new Date(nowMs - 5_000);
          await coordinator.reclaimExpiredLeases(
            {
              resolvePayload: async () => ({}),
              requeueJob: async () => {},
            },
            new Date(nowMs),
          );
          await leaseStore.acquireJobAttempt({
            indexingJobId: 'job-zombie-ci',
            bullmqJobId: buildBullmqJobId('job-zombie-ci', 1),
            leaseOwner: 'worker-2-new',
            leaseExpiresAt: new Date(nowMs + 60_000),
          });
        }
        return origCommit(input);
      });

      const result = await coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-zombie-ci', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-zombie',
        {
          indexingJobId: 'job-zombie-ci',
          workspaceId: 'ws-1',
          syncRunId: 'sync-zombie',
          slotPrefix: 'atlas:slot:index:repo:repo-1',
          maxSlots: 1,
        },
        ({ abortSignal, leaseOwner }) =>
          indexer.processCodeIndex(
            {
              indexingJobId: 'job-zombie-ci',
              syncRunId: 'sync-zombie',
              workspaceId: 'ws-1',
              repositoryId: 'repo-1',
              installationId: 'inst-db-1',
              branch: 'main',
              baseCommitSha: 'commit-v1',
              targetCommitSha: 'commit-v2',
              isFullFallback: false,
              changedFiles: [{ action: 'upsert', filePath: 'src/app.ts', blobSha: 'b-v2' }],
            },
            { abortSignal, leaseOwner },
          ),
      );

      expect(result).toBeUndefined();
      expect(markPermSpy).not.toHaveBeenCalled();
      expect(markRetrySpy).not.toHaveBeenCalled();

      expect(repos.get('repo-1')?.lastIndexedCommitSha).toBe('commit-v1');
      expect(codeFiles.get('cf-existing')?.commitSha).toBe('commit-v1');
      expect(codeChunks.get('chk-1')?.content).toBe('export const v1 = 1;\n');
      expect(codeFiles.size).toBe(1);
      expect(codeChunks.size).toBe(1);

      expect(jobs.get('job-zombie-ci')?.status).toBe('PROCESSING');
      expect(jobs.get('job-zombie-ci')?.leaseOwner).toBe('worker-2-new');
      expect(syncRuns.get('sync-zombie')?.status).toBe('PROCESSING');
    });

    it('transitions IndexingJob and SyncRun to PAUSED via markJobPaused on JobPausedError pre-commit race and fences stale leaseOwner', async () => {
      type JobRow = {
        id: string;
        workspaceId: string;
        status: string;
        attempts: number;
        maxAttempts: number;
        cancelRequested: boolean;
        pauseRequested: boolean;
        startedAt: Date | null;
        completedAt: Date | null;
        syncRunId: string | null;
        bullmqJobId: string | null;
        dispatchGeneration: number;
        leaseOwner: string | null;
        leaseExpiresAt: Date | null;
        lastHeartbeatAt: Date | null;
        nextRetryAt: Date | null;
        errorCode: string | null;
        errorMessage: string | null;
        isPermanentFailure: boolean;
      };
      type SyncRunRow = {
        id: string;
        workspaceId: string;
        status: string;
      };

      const jobs = new Map<string, JobRow>([
        [
          'job-pause-race',
          {
            id: 'job-pause-race',
            workspaceId: 'ws-1',
            status: 'QUEUED',
            attempts: 0,
            maxAttempts: 4,
            cancelRequested: false,
            pauseRequested: false,
            startedAt: null,
            completedAt: null,
            syncRunId: 'sync-pause-race',
            bullmqJobId: buildBullmqJobId('job-pause-race', 0),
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
      const syncRuns = new Map<string, SyncRunRow>([
        ['sync-pause-race', { id: 'sync-pause-race', workspaceId: 'ws-1', status: 'PROCESSING' }],
      ]);
      const repos = new Map([
        [
          'repo-1',
          {
            id: 'repo-1',
            workspaceId: 'ws-1',
            lastIndexedCommitSha: 'commit-v1',
            lastSyncedAt: null,
          },
        ],
      ]);
      const codeFiles = new Map<string, Record<string, unknown>>();

      const matchesFilter = (val: unknown, cond: unknown): boolean => {
        if (cond === undefined) return true;
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
          const obj = cond as Record<string, unknown>;
          if ('in' in obj && Array.isArray(obj.in)) return obj.in.includes(val);
          if ('notIn' in obj && Array.isArray(obj.notIn)) return !obj.notIn.includes(val);
        }
        return val === cond;
      };
      const matchesRowWhere = (
        row: Record<string, unknown>,
        where: Record<string, unknown>,
      ): boolean => {
        for (const [k, v] of Object.entries(where)) {
          if (k === 'OR' && Array.isArray(v)) {
            if (!v.some((sub) => matchesRowWhere(row, sub as Record<string, unknown>))) {
              return false;
            }
            continue;
          }
          if (!matchesFilter(row[k], v)) return false;
        }
        return true;
      };

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
          findFirst: async ({ where }: { where: Record<string, unknown> }) =>
            Array.from(jobs.values()).find((j) =>
              matchesRowWhere(j as unknown as Record<string, unknown>, where),
            ) ?? null,
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of jobs.values()) {
              if (matchesRowWhere(row as unknown as Record<string, unknown>, where)) {
                for (const [k, v] of Object.entries(data)) {
                  if (v === undefined) continue;
                  if (v && typeof v === 'object' && 'increment' in v) {
                    (row as unknown as Record<string, number>)[k] += (
                      v as { increment: number }
                    ).increment;
                  } else {
                    (row as unknown as Record<string, unknown>)[k] = v;
                  }
                }
                count += 1;
              }
            }
            return { count };
          },
        },
        githubRepository: {
          findFirst: async ({ where }: { where: Record<string, unknown> }) => {
            const repo = Array.from(repos.values()).find((r) =>
              matchesRowWhere(r as unknown as Record<string, unknown>, where),
            );
            if (!repo) return null;
            return {
              ...repo,
              owner: 'acme',
              name: 'atlas-demo',
              fullName: 'acme/atlas-demo',
              defaultBranch: 'main',
              selected: true,
              installationId: 'inst-db-1',
              lastKnownCommitSha: 'commit-v2',
              installation: {
                id: 'inst-db-1',
                installationId: '9001',
                status: 'ACTIVE',
                integration: { status: 'ACTIVE' },
              },
            };
          },
          updateMany: async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(repos.get('repo-1')!, data);
            return { count: 1 };
          },
        },
        syncRun: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of syncRuns.values()) {
              if (matchesRowWhere(row as unknown as Record<string, unknown>, where)) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        },
        codeFile: {
          findMany: async () => [],
          findUnique: async () => null,
          upsert: async ({ create }: { create: Record<string, unknown> }) => {
            codeFiles.set(String(create.filePath), create);
            return { id: 'cf-new' };
          },
        },
        codeChunk: {
          deleteMany: async () => ({ count: 0 }),
          createMany: async () => ({ count: 0 }),
        },
      } as unknown as PrismaClient;

      const indexingStore = new PrismaWorkerIndexingStore(fakePrisma);
      const leaseStore = new PrismaWorkerLeaseStore(fakePrisma);
      const markPausedSpy = vi.spyOn(leaseStore, 'markJobPaused');
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger,
      });

      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          const buf = Buffer.from('export const v2 = 2;\n', 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const indexer = new IncrementalIndexer({
        store: indexingStore,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
      });

      const origCommit = indexingStore.commitIndexBatch.bind(indexingStore);
      vi.spyOn(indexingStore, 'commitIndexBatch').mockImplementationOnce(async (input) => {
        jobs.get('job-pause-race')!.pauseRequested = true;
        return origCommit(input);
      });

      const result = await coordinator.executeWithLeaseAndSlot(
        { id: buildBullmqJobId('job-pause-race', 0), data: {}, moveToDelayed: vi.fn() },
        'tok-pause',
        {
          indexingJobId: 'job-pause-race',
          workspaceId: 'ws-1',
          syncRunId: 'sync-pause-race',
          slotPrefix: 'atlas:slot:index:repo:repo-1',
          maxSlots: 1,
        },
        ({ abortSignal, leaseOwner }) =>
          indexer.processCodeIndex(
            {
              indexingJobId: 'job-pause-race',
              syncRunId: 'sync-pause-race',
              workspaceId: 'ws-1',
              repositoryId: 'repo-1',
              installationId: 'inst-db-1',
              branch: 'main',
              baseCommitSha: 'commit-v1',
              targetCommitSha: 'commit-v2',
              isFullFallback: false,
              changedFiles: [{ action: 'upsert', filePath: 'src/app.ts', blobSha: 'b-v2' }],
            },
            { abortSignal, leaseOwner },
          ),
      );

      expect(result).toBeUndefined();
      expect(markPausedSpy).toHaveBeenCalledTimes(1);
      expect(markPausedSpy.mock.calls[0]?.[0]).toMatchObject({
        indexingJobId: 'job-pause-race',
        syncRunId: 'sync-pause-race',
        workspaceId: 'ws-1',
      });

      expect(jobs.get('job-pause-race')?.status).toBe('PAUSED');
      expect(jobs.get('job-pause-race')?.leaseOwner).toBeNull();
      expect(jobs.get('job-pause-race')?.leaseExpiresAt).toBeNull();
      expect(syncRuns.get('sync-pause-race')?.status).toBe('PAUSED');
      expect(repos.get('repo-1')?.lastIndexedCommitSha).toBe('commit-v1');
      expect(codeFiles.size).toBe(0);

      jobs.get('job-pause-race')!.status = 'PROCESSING';
      jobs.get('job-pause-race')!.pauseRequested = false;
      jobs.get('job-pause-race')!.leaseOwner = 'worker-resumed';
      syncRuns.get('sync-pause-race')!.status = 'PROCESSING';

      await leaseStore.markJobPaused({
        indexingJobId: 'job-pause-race',
        syncRunId: 'sync-pause-race',
        workspaceId: 'ws-1',
        leaseOwner: 'worker-stale',
      });
      expect(jobs.get('job-pause-race')?.status).toBe('PROCESSING');
      expect(jobs.get('job-pause-race')?.leaseOwner).toBe('worker-resumed');
      expect(syncRuns.get('sync-pause-race')?.status).toBe('PROCESSING');
    });
  });

  describe('Phase 5 Wave 2: structural metadata & optional vector embeddings', () => {
    it('populates symbols, imports, and references on chunks after secret redaction', () => {
      const tsSource = [
        "import { Injectable } from '@nestjs/common';",
        "import type { WorkspaceRole } from '@atlas/shared-types';",
        'const API_KEY = "super-secret-value-123";',
        'export interface SessionOptions {',
        '  ttlSeconds: number;',
        '}',
        'export class SessionManager extends BaseManager {',
        '  issue(role: WorkspaceRole) {',
        '    return createToken(new TokenStore(), role);',
        '  }',
        '}',
      ].join('\n');

      const result = chunkCodeFile({
        filePath: 'apps/api/src/auth/session-manager.ts',
        rawContent: tsSource,
        indexVersion: 'v1',
      });

      expect(result.chunks).toHaveLength(1);
      const chunk = result.chunks[0]!;
      expect(chunk.content).not.toContain('super-secret-value-123');
      expect(chunk.imports).toEqual(['@nestjs/common', '@atlas/shared-types']);
      expect(chunk.symbols).toEqual(expect.arrayContaining(['SessionOptions', 'SessionManager']));
      expect(chunk.references).toEqual(
        expect.arrayContaining(['BaseManager', 'TokenStore', 'createToken', 'WorkspaceRole']),
      );
    });

    it('computes bounded batch embeddings over redacted chunks when EmbeddingProvider is configured', async () => {
      const { store, state } = createInMemoryStore();
      const committedBatches: CommitIndexBatchInput[] = [];
      const origCommit = store.commitIndexBatch.bind(store);
      store.commitIndexBatch = async (input) => {
        committedBatches.push(input);
        return origCommit(input);
      };

      const fileOne = [
        "import { helperA } from './helper-a';",
        'const API_KEY = "secret-one-abc";',
        'export function alphaFn() { return helperA(); }',
        'export function betaFn() { return 2; }',
      ].join('\n');
      const fileTwo = 'export class GammaService { run() { return 3; } }\n';

      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          const text = sha === 'blob-1' ? fileOne : fileTwo;
          const buf = Buffer.from(text, 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const embedCalls: string[][] = [];
      const embeddingProvider: EmbeddingProvider = {
        providerName: 'openai',
        model: 'text-embedding-3-small',
        configuredDimension: 3,
        embedBatch: vi.fn(async (texts: string[]) => {
          embedCalls.push(texts);
          return {
            model: 'text-embedding-3-small',
            dimension: 3,
            embeddings: texts.map((_, idx) => [0.1 * (idx + 1), 0.2, 0.3]),
          };
        }),
      };

      const indexer = new IncrementalIndexer({
        store,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
        embeddingProvider,
        embeddingBatchSize: 2,
      });

      const result = await indexer.processCodeIndex({
        indexingJobId: 'job-index-1',
        syncRunId: 'sync-1',
        workspaceId: 'ws-1',
        repositoryId: 'repo-1',
        installationId: 'inst-db-1',
        branch: 'main',
        baseCommitSha: null,
        targetCommitSha: 'commit-embed-1',
        isFullFallback: true,
        changedFiles: [
          { action: 'upsert', filePath: 'src/one.ts', blobSha: 'blob-1' },
          { action: 'upsert', filePath: 'src/two.ts', blobSha: 'blob-2' },
        ],
      });

      expect(result.chunksWritten).toBe(2);
      expect(embedCalls).toHaveLength(1);
      expect(embedCalls[0]?.[0]).not.toContain('secret-one-abc');
      expect(embedCalls[0]?.[0]).toContain('[REDACTED]');

      expect(committedBatches).toHaveLength(1);
      const chunks = committedBatches[0]!.upserts.flatMap((u) => u.chunks);
      expect(chunks).toHaveLength(2);
      for (const chunk of chunks) {
        expect(chunk.embeddingModel).toBe('text-embedding-3-small');
        expect(chunk.embeddingDimension).toBe(3);
        expect(chunk.embedding).toHaveLength(3);
      }
      expect(state.commitCalls).toBe(1);
    });

    it('rejects embedding dimension mismatches without committing partial index writes', async () => {
      const { store, state } = createInMemoryStore();
      const github: WorkerGithubPort = {
        createInstallationAccessToken: vi.fn(async () => ({
          token: 'ghs_tok',
          expiresAt: '2026-12-18T18:00:00Z',
          permissions: {},
        })),
        compareCommits: vi.fn(),
        getCommitTree: vi.fn(),
        getBlobContent: vi.fn(async (_t, _o, _r, sha) => {
          const buf = Buffer.from('export const ok = 1;\n', 'utf8');
          return { sha, size: buf.byteLength, encoding: 'base64', buffer: buf };
        }),
      };

      const mismatchedVectorProvider: EmbeddingProvider = {
        providerName: 'openai',
        model: 'text-embedding-3-small',
        configuredDimension: 4,
        embedBatch: vi.fn(async () => ({
          model: 'text-embedding-3-small',
          dimension: 4,
          embeddings: [[0.1, 0.2]],
        })),
      };

      const indexerMismatch = new IncrementalIndexer({
        store,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
        embeddingProvider: mismatchedVectorProvider,
      });

      await expect(
        indexerMismatch.processCodeIndex({
          indexingJobId: 'job-index-1',
          syncRunId: 'sync-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          installationId: 'inst-db-1',
          branch: 'main',
          baseCommitSha: null,
          targetCommitSha: 'commit-bad-dim',
          isFullFallback: true,
          changedFiles: [{ action: 'upsert', filePath: 'src/a.ts', blobSha: 'b1' }],
        }),
      ).rejects.toThrow(/dimension mismatch/i);
      expect(state.commitCalls).toBe(0);

      const reportedDimMismatchProvider: EmbeddingProvider = {
        providerName: 'openai',
        model: 'text-embedding-3-small',
        configuredDimension: 1536,
        embedBatch: vi.fn(async () => ({
          model: 'text-embedding-3-small',
          dimension: 3,
          embeddings: [[0.1, 0.2, 0.3]],
        })),
      };

      const indexerConfiguredMismatch = new IncrementalIndexer({
        store,
        github,
        queueBridge: { dispatchCodeIndex: vi.fn() },
        limits: DEFAULT_QUEUE_LIMITS,
        indexVersion: 'v1',
        embeddingProvider: reportedDimMismatchProvider,
      });

      await expect(
        indexerConfiguredMismatch.processCodeIndex({
          indexingJobId: 'job-index-1',
          syncRunId: 'sync-1',
          workspaceId: 'ws-1',
          repositoryId: 'repo-1',
          installationId: 'inst-db-1',
          branch: 'main',
          baseCommitSha: null,
          targetCommitSha: 'commit-bad-dim-2',
          isFullFallback: true,
          changedFiles: [{ action: 'upsert', filePath: 'src/a.ts', blobSha: 'b1' }],
        }),
      ).rejects.toBeInstanceOf(JobValidationError);
      expect(state.commitCalls).toBe(0);
    });

    it('persists embeddingModel, embeddingDimension, and Float32 Bytes embedding directly in codeChunk.createMany without $executeRaw, and omits embedding fields when unconfigured', async () => {
      const executeRawCalls: Array<{ strings: readonly string[]; values: unknown[] }> = [];
      const createManyCalls: Array<Array<Record<string, unknown>>> = [];

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          executeRawCalls.push({ strings: [...strings], values });
          return 1;
        },
        indexingJob: {
          updateMany: async () => ({ count: 1 }),
        },
        codeFile: {
          findUnique: async () => null,
          upsert: async () => ({ id: 'cf-1' }),
        },
        codeChunk: {
          deleteMany: async () => ({ count: 0 }),
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            createManyCalls.push(data);
            return { count: data.length };
          },
        },
        githubRepository: {
          updateMany: async () => ({ count: 1 }),
        },
        syncRun: {
          updateMany: async () => ({ count: 1 }),
        },
      } as unknown as PrismaClient;

      const store = new PrismaWorkerIndexingStore(fakePrisma);

      await store.commitIndexBatch({
        workspaceId: 'ws-embed',
        repositoryId: 'repo-1',
        syncRunId: 'sync-1',
        indexingJobId: 'job-1',
        branch: 'main',
        targetCommitSha: 'commit-1',
        upserts: [
          {
            filePath: 'src/auth.ts',
            contentHash: 'hash-1',
            language: 'typescript',
            byteSize: 42,
            lineCount: 2,
            chunks: [
              {
                chunkIndex: 0,
                startLine: 1,
                endLine: 2,
                content: 'export function login() {}',
                contentHash: 'chunk-hash-1',
                symbols: ['login'],
                imports: [],
                references: [],
                indexVersion: 'v1',
                embeddingModel: 'text-embedding-3-small',
                embeddingDimension: 3,
                embedding: [0.1, 0.2, 0.3],
              },
            ],
          },
        ],
        renames: [],
        deletes: [],
        filesProcessed: 1,
        filesSkipped: 0,
        bytesProcessed: 42,
      });

      expect(executeRawCalls).toHaveLength(0);
      expect(createManyCalls).toHaveLength(1);
      expect(createManyCalls[0]).toHaveLength(1);
      expect(createManyCalls[0]![0]?.workspaceId).toBe('ws-embed');
      expect(createManyCalls[0]![0]?.symbols).toEqual(['login']);
      expect(createManyCalls[0]![0]?.embeddingModel).toBe('text-embedding-3-small');
      expect(createManyCalls[0]![0]?.embeddingDimension).toBe(3);
      expect(Buffer.from(createManyCalls[0]![0]?.embedding as Uint8Array)).toEqual(
        encodeFloat32Vector([0.1, 0.2, 0.3]),
      );

      await store.commitIndexBatch({
        workspaceId: 'ws-no-embed',
        repositoryId: 'repo-1',
        syncRunId: 'sync-2',
        indexingJobId: 'job-2',
        branch: 'main',
        targetCommitSha: 'commit-2',
        upserts: [
          {
            filePath: 'src/plain.ts',
            contentHash: 'hash-2',
            language: 'typescript',
            byteSize: 20,
            lineCount: 1,
            chunks: [
              {
                chunkIndex: 0,
                startLine: 1,
                endLine: 1,
                content: 'export const x = 1;',
                contentHash: 'chunk-hash-2',
                symbols: ['x'],
                imports: [],
                references: [],
                indexVersion: 'v1',
              },
            ],
          },
        ],
        renames: [],
        deletes: [],
        filesProcessed: 1,
        filesSkipped: 0,
        bytesProcessed: 20,
      });

      expect(createManyCalls).toHaveLength(2);
      expect(createManyCalls[1]![0]?.embedding).toBeUndefined();
      expect(executeRawCalls).toHaveLength(0);
    });

    it('resolves optional EmbeddingProvider in bullmq-runner only when embedding credentials are configured', () => {
      const logger = createLogger({ service: 'worker-test', level: 'silent' });

      expect(createOptionalEmbeddingProvider(loadAiSdkConfig({}), logger)).toBeUndefined();
      expect(
        createOptionalEmbeddingProvider(
          loadAiSdkConfig({
            EMBEDDING_PROVIDER: 'openai',
          }),
          logger,
        ),
      ).toBeUndefined();

      const provider = createOptionalEmbeddingProvider(
        loadAiSdkConfig({
          EMBEDDING_PROVIDER: 'openai',
          EMBEDDING_API_KEY: 'embed-secret-key',
          EMBEDDING_MODEL: 'text-embedding-3-small',
          EMBEDDING_DIMENSION: '1536',
        }),
        logger,
      );
      expect(provider).toBeDefined();
      expect(provider?.providerName).toBe('openai');
      expect(provider?.model).toBe('text-embedding-3-small');
      expect(provider?.configuredDimension).toBe(1536);
    });
  });
});
