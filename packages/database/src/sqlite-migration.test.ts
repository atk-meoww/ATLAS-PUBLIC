import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TenantScopeError,
  computeCosineSimilarity,
  createPrismaClient,
  createTenantScopedPrismaClient,
  encodeFloat32Vector,
  normalizeStringArray,
  type PrismaClient,
} from './index';

const EXPECTED_MIGRATIONS = [
  '20261219000000_init_sqlite',
  '20261219010000_security_hardening',
] as const;

const EXPECTED_TABLES = [
  'users',
  'sessions',
  'workspaces',
  'workspace_members',
  'projects',
  'audit_logs',
  'integrations',
  'github_installations',
  'github_repositories',
  'repository_sync_policies',
  'webhook_deliveries',
  'sync_runs',
  'indexing_jobs',
  'code_files',
  'code_chunks',
  'conversations',
  'messages',
  'bug_reports',
  'bug_findings',
  'patch_proposals',
  'drive_items',
  'drive_document_chunks',
  'handoff_bundles',
  'handoff_import_reviews',
  'local_devices',
  'local_agent_pairings',
  'local_directory_allowlists',
  'local_agent_action_requests',
  'virtual_lab_vm_plans',
  'virtual_lab_snapshots',
  'virtual_lab_action_requests',
  'collaboration_comments',
  'workspace_notifications',
  'bug_analysis_stage_traces',
] as const;

function runPrismaMigrateDeploy(databaseUrl: string): void {
  const databasePkgRoot = path.resolve(__dirname, '..');
  const prismaCliPath = require.resolve('prisma/build/index.js');
  const result = spawnSync(
    process.execPath,
    [prismaCliPath, 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
    {
      cwd: databasePkgRoot,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
      },
      encoding: 'utf8',
    },
  );

  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed (exit=${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
}

function getPrismaErrorCodes(error: unknown): { code?: string; metaCode?: string } {
  const err = error as { code?: unknown; meta?: { code?: unknown } };
  return {
    code: typeof err?.code === 'string' ? err.code : undefined,
    metaCode: typeof err?.meta?.code === 'string' ? err.meta.code : undefined,
  };
}

describe('@atlas/database real SQLite migration & runtime test', () => {
  let tempDir: string;
  let dbUrl: string;
  let prisma: PrismaClient;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sqlite-migration-'));
    const dbFile = path.join(tempDir, 'atlas.db').replace(/\\/g, '/');
    dbUrl = `file:${dbFile}`;

    runPrismaMigrateDeploy(dbUrl);
    runPrismaMigrateDeploy(dbUrl);

    prisma = createPrismaClient(dbUrl);
  }, 60000);

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('creates all 34 relational tables plus code_chunks_fts and enables WAL + foreign keys', async () => {
    expect(EXPECTED_TABLES).toHaveLength(34);

    await prisma.workspace.count();

    const journalRows =
      await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>('PRAGMA journal_mode;');
    expect(journalRows[0]?.journal_mode.toLowerCase()).toBe('wal');

    const busyRows =
      await prisma.$queryRawUnsafe<Array<{ timeout: number }>>('PRAGMA busy_timeout;');
    expect(Number(busyRows[0]?.timeout)).toBe(5000);

    const fkRows =
      await prisma.$queryRawUnsafe<Array<{ foreign_keys: number }>>('PRAGMA foreign_keys;');
    expect(Number(fkRows[0]?.foreign_keys)).toBe(1);

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    );
    const tableNames = new Set(tables.map((row) => row.name));

    for (const expectedTable of EXPECTED_TABLES) {
      expect(tableNames.has(expectedTable), `Missing table: ${expectedTable}`).toBe(true);
    }
    expect(tableNames.has('code_chunks_fts')).toBe(true);
    expect(tableNames.has('_prisma_migrations')).toBe(true);

    const migrationRows = await prisma.$queryRawUnsafe<
      Array<{
        migration_name: string;
        finished_at: string | number | null;
        rolled_back_at: string | number | null;
      }>
    >(
      'SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name ASC',
    );
    const appliedMigrations = migrationRows
      .filter((row) => row.finished_at !== null && row.rolled_back_at === null)
      .map((row) => row.migration_name);
    for (const expectedMigration of EXPECTED_MIGRATIONS) {
      expect(appliedMigrations).toContain(expectedMigration);
    }
  });

  it('enforces indexing_jobs_active_idempotency_key partial unique index in SQLite', async () => {
    const indexes = await prisma.$queryRawUnsafe<Array<{ name: string; sql: string | null }>>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'indexing_jobs_active_idempotency_key'`,
    );
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.sql).toContain("WHERE \"status\" IN ('QUEUED', 'PROCESSING', 'PAUSED')");

    await prisma.workspace.create({
      data: {
        id: 'ws-idem-1',
        name: 'Workspace Idem',
        slug: 'ws-idem-1',
      },
    });

    await prisma.indexingJob.create({
      data: {
        id: 'job-completed-1',
        workspaceId: 'ws-idem-1',
        jobType: 'REPO_SYNC',
        status: 'COMPLETED',
        idempotencyKey: 'idem-key-shared',
      },
    });

    await prisma.indexingJob.create({
      data: {
        id: 'job-queued-1',
        workspaceId: 'ws-idem-1',
        jobType: 'REPO_SYNC',
        status: 'QUEUED',
        idempotencyKey: 'idem-key-shared',
      },
    });

    let duplicateErr: unknown;
    try {
      await prisma.indexingJob.create({
        data: {
          id: 'job-queued-2',
          workspaceId: 'ws-idem-1',
          jobType: 'REPO_SYNC',
          status: 'QUEUED',
          idempotencyKey: 'idem-key-shared',
        },
      });
    } catch (error) {
      duplicateErr = error;
    }

    expect(duplicateErr).toBeDefined();
    const { code } = getPrismaErrorCodes(duplicateErr);
    expect(code).toBe('P2002');
  });

  it('enforces H1 partial unique allowlist index and H1/M3 security-hardening columns', async () => {
    const indexes = await prisma.$queryRawUnsafe<Array<{ name: string; sql: string | null }>>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('local_directory_allowlists_active_device_repo_key', 'local_agent_action_requests_allowlist_id_idx') ORDER BY name ASC`,
    );
    expect(indexes.map((row) => row.name)).toEqual([
      'local_agent_action_requests_allowlist_id_idx',
      'local_directory_allowlists_active_device_repo_key',
    ]);
    const allowlistIdx = indexes.find(
      (row) => row.name === 'local_directory_allowlists_active_device_repo_key',
    );
    expect(allowlistIdx?.sql).toContain('WHERE "revoked_at" IS NULL');

    const actionColumns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      `PRAGMA table_info("local_agent_action_requests")`,
    );
    const actionColumnNames = new Set(actionColumns.map((col) => col.name));
    expect(actionColumnNames.has('allowlist_id')).toBe(true);
    expect(actionColumnNames.has('approved_root')).toBe(true);

    const handoffColumns = await prisma.$queryRawUnsafe<
      Array<{ name: string; dflt_value: string | null; notnull: number | bigint }>
    >(`PRAGMA table_info("handoff_import_reviews")`);
    const importerCol = handoffColumns.find((col) => col.name === 'importer_reported_verification');
    expect(importerCol).toBeDefined();
    expect(Number(importerCol?.notnull)).toBe(1);
    expect(importerCol?.dflt_value).toBe("'NOT_RUN'");

    await prisma.user.create({
      data: {
        id: 'user-sec-1',
        email: 'sec-h1@example.com',
        passwordHash: 'hash',
        displayName: 'Sec User',
      },
    });
    await prisma.workspace.create({
      data: {
        id: 'ws-sec-1',
        name: 'Sec Workspace',
        slug: 'ws-sec-1',
      },
    });
    await prisma.integration.create({
      data: {
        id: 'int-sec-1',
        workspaceId: 'ws-sec-1',
        provider: 'GITHUB',
        providerAccountId: 'acct-sec-1',
        providerLogin: 'octocat',
        keyVersion: 'v1',
        scopes: ['repo'],
      },
    });
    await prisma.githubInstallation.create({
      data: {
        id: 'inst-sec-1',
        workspaceId: 'ws-sec-1',
        integrationId: 'int-sec-1',
        installationId: '9911',
        accountLogin: 'octocat',
        accountType: 'User',
        targetId: '1',
        permissions: {},
      },
    });
    await prisma.githubRepository.create({
      data: {
        id: 'repo-sec-1',
        workspaceId: 'ws-sec-1',
        installationId: 'inst-sec-1',
        githubRepoId: '8811',
        owner: 'octocat',
        name: 'atlas',
        fullName: 'octocat/atlas',
        defaultBranch: 'main',
      },
    });
    await prisma.localDevice.create({
      data: {
        id: 'dev-sec-1',
        workspaceId: 'ws-sec-1',
        pairedByUserId: 'user-sec-1',
        deviceName: 'Win11',
        platform: 'windows',
        agentVersion: '0.1.0',
      },
    });

    await prisma.localDirectoryAllowlist.create({
      data: {
        id: 'alw-revoked-1',
        workspaceId: 'ws-sec-1',
        deviceId: 'dev-sec-1',
        repositoryId: 'repo-sec-1',
        localPath: 'D:\\Code\\ATLAS-old',
        approvedByUserId: 'user-sec-1',
        revokedAt: new Date('2026-12-19T00:00:00.000Z'),
      },
    });
    const activeAllowlist = await prisma.localDirectoryAllowlist.create({
      data: {
        id: 'alw-active-1',
        workspaceId: 'ws-sec-1',
        deviceId: 'dev-sec-1',
        repositoryId: 'repo-sec-1',
        localPath: 'D:\\Code\\ATLAS',
        approvedByUserId: 'user-sec-1',
      },
    });

    let duplicateAllowlistErr: unknown;
    try {
      await prisma.localDirectoryAllowlist.create({
        data: {
          id: 'alw-active-2',
          workspaceId: 'ws-sec-1',
          deviceId: 'dev-sec-1',
          repositoryId: 'repo-sec-1',
          localPath: 'D:\\Code\\ATLAS-dup',
          approvedByUserId: 'user-sec-1',
        },
      });
    } catch (error) {
      duplicateAllowlistErr = error;
    }
    expect(duplicateAllowlistErr).toBeDefined();
    expect(getPrismaErrorCodes(duplicateAllowlistErr).code).toBe('P2002');

    const action = await prisma.localAgentActionRequest.create({
      data: {
        id: 'act-sec-1',
        workspaceId: 'ws-sec-1',
        deviceId: 'dev-sec-1',
        repositoryId: 'repo-sec-1',
        allowlistId: activeAllowlist.id,
        approvedRoot: activeAllowlist.localPath,
        requestedByUserId: 'user-sec-1',
        actionType: 'READ_FILE',
        targetPath: 'README.md',
        previewTitle: 'Read README',
        previewDetail: 'Read README.md',
        previewSha256: 'a'.repeat(64),
        expiresAt: new Date('2026-12-20T00:00:00.000Z'),
      },
    });
    expect(action.allowlistId).toBe(activeAllowlist.id);
    expect(action.approvedRoot).toBe('D:\\Code\\ATLAS');

    const bundle = await prisma.handoffBundle.create({
      data: {
        id: 'bnd-sec-1',
        workspaceId: 'ws-sec-1',
        repositoryId: 'repo-sec-1',
        createdByUserId: 'user-sec-1',
        taskId: 'task-sec-1',
        title: 'Handoff',
        objective: 'Check M3 column',
        branch: 'main',
        baseCommitSha: 'abcdef1',
        bundleJson: {},
        bundleMarkdown: '# Handoff',
      },
    });
    const review = await prisma.handoffImportReview.create({
      data: {
        id: 'hir-sec-1',
        handoffBundleId: bundle.id,
        workspaceId: 'ws-sec-1',
        repositoryId: 'repo-sec-1',
        importedByUserId: 'user-sec-1',
        reportedBaseCommitSha: 'abcdef1',
        summary: 'Summary',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b',
        importerReportedVerification: 'PASSED',
      },
    });
    expect(review.verificationStatus).toBe('NOT_RUN');
    expect(review.importerReportedVerification).toBe('PASSED');
  });

  it('enforces collaboration_comments_target_check inline CHECK constraint', async () => {
    await prisma.user.create({
      data: {
        id: 'user-collab-1',
        email: 'collab@example.com',
        passwordHash: 'hash',
        displayName: 'Collab User',
      },
    });
    await prisma.workspace.create({
      data: {
        id: 'ws-collab-1',
        name: 'Collab Workspace',
        slug: 'ws-collab-1',
      },
    });
    await prisma.bugReport.create({
      data: {
        id: 'bug-collab-1',
        workspaceId: 'ws-collab-1',
        createdByUserId: 'user-collab-1',
        title: 'Test Bug',
      },
    });
    await prisma.integration.create({
      data: {
        id: 'int-collab-1',
        workspaceId: 'ws-collab-1',
        provider: 'GITHUB',
        providerAccountId: 'acct-collab',
        providerLogin: 'octocat',
        keyVersion: 'v1',
        scopes: ['repo:read'],
      },
    });
    await prisma.githubInstallation.create({
      data: {
        id: 'inst-collab-1',
        workspaceId: 'ws-collab-1',
        integrationId: 'int-collab-1',
        installationId: '9002',
        accountLogin: 'octocat',
        accountType: 'User',
        targetId: '1',
        permissions: {},
      },
    });
    await prisma.githubRepository.create({
      data: {
        id: 'repo-collab-1',
        workspaceId: 'ws-collab-1',
        installationId: 'inst-collab-1',
        githubRepoId: '778',
        owner: 'octocat',
        name: 'atlas',
        fullName: 'octocat/atlas',
        defaultBranch: 'main',
      },
    });
    await prisma.patchProposal.create({
      data: {
        id: 'patch-collab-1',
        bugReportId: 'bug-collab-1',
        workspaceId: 'ws-collab-1',
        repositoryId: 'repo-collab-1',
        baseCommitSha: 'abc1234',
        targetBranch: 'main',
        title: 'Fix null check',
        summary: 'Guard null',
        unifiedDiff: '--- a/a.ts\n+++ b/a.ts',
        affectedFiles: ['a.ts'],
      },
    });

    await prisma.collaborationComment.create({
      data: {
        id: 'cmt-bug-1',
        workspaceId: 'ws-collab-1',
        targetType: 'BUG_REPORT',
        bugReportId: 'bug-collab-1',
        patchProposalId: null,
        authorUserId: 'user-collab-1',
        body: 'Valid bug comment',
        mentionedUserIds: ['user-collab-1'],
      },
    });

    await prisma.collaborationComment.create({
      data: {
        id: 'cmt-patch-1',
        workspaceId: 'ws-collab-1',
        targetType: 'PATCH_PROPOSAL',
        bugReportId: null,
        patchProposalId: 'patch-collab-1',
        authorUserId: 'user-collab-1',
        body: 'Valid patch comment',
      },
    });

    await expect(
      prisma.collaborationComment.create({
        data: {
          id: 'cmt-bad-1',
          workspaceId: 'ws-collab-1',
          targetType: 'BUG_REPORT',
          bugReportId: 'bug-collab-1',
          patchProposalId: 'patch-collab-1',
          authorUserId: 'user-collab-1',
          body: 'Invalid dual target',
        },
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it('keeps code_chunks_fts synchronized via triggers and supports FTS5 MATCH + Float32 cosine search', async () => {
    await prisma.workspace.create({
      data: {
        id: 'ws-vec-1',
        name: 'Vector Workspace',
        slug: 'ws-vec-1',
      },
    });
    await prisma.integration.create({
      data: {
        id: 'int-vec-1',
        workspaceId: 'ws-vec-1',
        provider: 'GITHUB',
        providerAccountId: 'acct-1',
        providerLogin: 'octocat',
        keyVersion: 'v1',
        scopes: ['repo'],
      },
    });
    await prisma.githubInstallation.create({
      data: {
        id: 'inst-vec-1',
        workspaceId: 'ws-vec-1',
        integrationId: 'int-vec-1',
        installationId: '9001',
        accountLogin: 'octocat',
        accountType: 'User',
        targetId: '1',
        permissions: {},
      },
    });
    await prisma.githubRepository.create({
      data: {
        id: 'repo-vec-1',
        workspaceId: 'ws-vec-1',
        installationId: 'inst-vec-1',
        githubRepoId: '777',
        owner: 'octocat',
        name: 'atlas',
        fullName: 'octocat/atlas',
        defaultBranch: 'main',
        selected: true,
      },
    });
    await prisma.codeFile.create({
      data: {
        id: 'file-vec-1',
        workspaceId: 'ws-vec-1',
        repositoryId: 'repo-vec-1',
        branch: 'main',
        commitSha: 'abc1234',
        filePath: 'src/auth.ts',
        contentHash: 'hash-1',
        byteSize: 120,
        lineCount: 10,
      },
    });

    await prisma.codeChunk.createMany({
      data: [
        {
          id: 'chunk-ortho',
          workspaceId: 'ws-vec-1',
          repositoryId: 'repo-vec-1',
          codeFileId: 'file-vec-1',
          branch: 'main',
          commitSha: 'abc1234',
          filePath: 'src/auth.ts',
          chunkIndex: 0,
          startLine: 1,
          endLine: 5,
          content: 'export function verifyWebhookSignature() { return true; }',
          contentHash: 'ch-0',
          symbols: ['verifyWebhookSignature'],
          imports: ['node:crypto'],
          references: ['timingSafeEqual'],
          indexVersion: 'v1',
          embeddingModel: 'text-embedding-3-small',
          embeddingDimension: 3,
          embedding: encodeFloat32Vector([0, 1, 0]),
        },
        {
          id: 'chunk-match',
          workspaceId: 'ws-vec-1',
          repositoryId: 'repo-vec-1',
          codeFileId: 'file-vec-1',
          branch: 'main',
          commitSha: 'abc1234',
          filePath: 'src/auth.ts',
          chunkIndex: 1,
          startLine: 6,
          endLine: 10,
          content: 'export function issueSessionToken() { return "tok"; }',
          contentHash: 'ch-1',
          symbols: ['issueSessionToken'],
          imports: [],
          references: ['SessionGuard'],
          indexVersion: 'v1',
          embeddingModel: 'text-embedding-3-small',
          embeddingDimension: 3,
          embedding: encodeFloat32Vector([1, 0, 0]),
        },
      ],
    });

    const ftsHits = await prisma.$queryRawUnsafe<Array<{ chunk_id: string }>>(
      `SELECT chunk_id FROM code_chunks_fts WHERE workspace_id = ? AND code_chunks_fts MATCH ? ORDER BY bm25(code_chunks_fts) ASC`,
      'ws-vec-1',
      '"issueSessionToken" OR "SessionGuard"',
    );
    expect(ftsHits.map((r) => r.chunk_id)).toEqual(['chunk-match']);

    await prisma.codeChunk.update({
      where: { id: 'chunk-ortho' },
      data: { symbols: ['updatedSymbolName'] },
    });
    const updatedFtsHits = await prisma.$queryRawUnsafe<Array<{ chunk_id: string }>>(
      `SELECT chunk_id FROM code_chunks_fts WHERE workspace_id = ? AND code_chunks_fts MATCH ?`,
      'ws-vec-1',
      '"updatedSymbolName"',
    );
    expect(updatedFtsHits.map((r) => r.chunk_id)).toEqual(['chunk-ortho']);

    const candidates = await prisma.codeChunk.findMany({
      where: {
        workspaceId: 'ws-vec-1',
        sourceType: 'GITHUB_CODE',
        embedding: { not: null },
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
      },
    });
    expect(candidates).toHaveLength(2);
    expect(
      normalizeStringArray(candidates.find((c) => c.id === 'chunk-match')?.references),
    ).toEqual(['SessionGuard']);

    const scored = candidates
      .map((row) => ({
        id: row.id,
        similarity: row.embedding ? computeCosineSimilarity([1, 0, 0], row.embedding, 3) : null,
      }))
      .sort((a, b) => (b.similarity ?? -1) - (a.similarity ?? -1));

    expect(scored[0]?.id).toBe('chunk-match');
    expect(scored[0]?.similarity).toBeCloseTo(1, 6);
    expect(scored[1]?.id).toBe('chunk-ortho');
    expect(scored[1]?.similarity).toBeCloseTo(0, 6);

    await prisma.codeChunk.delete({ where: { id: 'chunk-ortho' } });
    const afterDeleteHits = await prisma.$queryRawUnsafe<Array<{ chunk_id: string }>>(
      `SELECT chunk_id FROM code_chunks_fts WHERE workspace_id = ? AND code_chunks_fts MATCH ?`,
      'ws-vec-1',
      '"updatedSymbolName"',
    );
    expect(afterDeleteHits).toHaveLength(0);
  });

  it('supports BugAnalysisStageTrace Json defaults and runtime tenant-scoped client enforcement', async () => {
    await prisma.bugAnalysisStageTrace.create({
      data: {
        id: 'trace-1',
        workspaceId: 'ws-collab-1',
        bugReportId: 'bug-collab-1',
        runId: 'run-1',
        stageOrder: 1,
        stageName: 'PLANNER',
        status: 'COMPLETED',
        model: 'gpt-4o-mini',
        promptTokens: 120,
        completionTokens: 45,
        durationMs: 250,
        inputSummary: { title: 'Test Bug' },
        outputSummary: { focusAreas: ['auth'] },
      },
    });

    const trace = await prisma.bugAnalysisStageTrace.findUnique({ where: { id: 'trace-1' } });
    expect(trace?.stageName).toBe('PLANNER');
    expect(normalizeStringArray(trace?.validationWarnings)).toEqual([]);

    const guarded = createTenantScopedPrismaClient(prisma);
    await expect(
      guarded.codeChunk.findMany({ where: { filePath: 'src/auth.ts' } }),
    ).rejects.toThrow(TenantScopeError);

    const scoped = await guarded.codeChunk.findMany({ where: { workspaceId: 'ws-vec-1' } });
    expect(scoped).toHaveLength(1);

    const txCount = await guarded.$transaction(async (tx) => {
      return tx.codeChunk.count({ where: { workspaceId: 'ws-vec-1' } });
    });
    expect(txCount).toBe(1);
  });

  it('initializes SQLite PRAGMAs lazily on raw SQL calls and retries outer $transaction without retrying inner tx ops', async () => {
    const rawFirstClient = createPrismaClient(dbUrl, {
      busyTimeoutMs: 5000,
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5, jitter: false },
    });

    try {
      const fkRows =
        await rawFirstClient.$queryRawUnsafe<Array<{ foreign_keys: number }>>(
          'PRAGMA foreign_keys;',
        );
      expect(Number(fkRows[0]?.foreign_keys)).toBe(1);

      let outerAttempts = 0;
      let innerOpAttempts = 0;
      const result = await rawFirstClient.$transaction(async (tx) => {
        outerAttempts += 1;
        innerOpAttempts += 1;
        const count = await tx.workspace.count();
        if (outerAttempts === 1) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return count;
      });

      expect(result).toBeGreaterThanOrEqual(1);
      expect(outerAttempts).toBe(2);
      expect(innerOpAttempts).toBe(2);
    } finally {
      await rawFirstClient.$disconnect();
    }
  });

  it('keeps SQLite PRAGMAs consistent across 8 concurrent interactive transactions via connection_limit=1', async () => {
    const concurrentClient = createPrismaClient(dbUrl, { busyTimeoutMs: 5000 });
    try {
      const observations = await Promise.all(
        Array.from({ length: 8 }, async () =>
          concurrentClient.$transaction(async (tx) => {
            const fkRows =
              await tx.$queryRawUnsafe<Array<{ foreign_keys: number | bigint }>>(
                'PRAGMA foreign_keys;',
              );
            const syncRows =
              await tx.$queryRawUnsafe<Array<{ synchronous: number | bigint }>>(
                'PRAGMA synchronous;',
              );
            const busyRows =
              await tx.$queryRawUnsafe<Array<{ timeout: number | bigint }>>('PRAGMA busy_timeout;');
            return {
              foreignKeys: Number(fkRows[0]?.foreign_keys),
              synchronous: Number(syncRows[0]?.synchronous),
              busyTimeout: Number(busyRows[0]?.timeout),
            };
          }),
        ),
      );

      expect(observations).toHaveLength(8);
      for (const obs of observations) {
        expect(obs).toEqual({
          foreignKeys: 1,
          synchronous: 1,
          busyTimeout: 5000,
        });
      }
    } finally {
      await concurrentClient.$disconnect();
    }
  });
});
