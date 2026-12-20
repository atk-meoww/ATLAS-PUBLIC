import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeFloat32Vector, type PrismaClient } from '@atlas/database';
import { PrismaCodeIntelligenceRepository } from '../../apps/api/src/code-intelligence/code-intelligence.repository';
import { PrismaWorkerBugAnalysisStore } from '../../apps/worker/src/bug-intelligence/bug-analysis-runner';
import {
  createIntegrationPrisma,
  createRunId,
  extractSqliteConstraintCode,
  requireDatabaseIntegrationEnv,
  runPrismaMigrateDeploy,
} from './helpers/runtime';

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

describe('SQLite + FTS5 + Float32 Vector + Prisma Integration', () => {
  const runId = createRunId('db');
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  let prisma: PrismaClient;

  beforeAll(async () => {
    const { databaseUrl } = requireDatabaseIntegrationEnv();
    prisma = createIntegrationPrisma(databaseUrl);
    await prisma.$connect();
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      await prisma.workspace.deleteMany({
        where: { id: { in: createdWorkspaceIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await prisma.$disconnect();
  });

  it('applies SQLite migration idempotently with WAL/busy_timeout/foreign_keys PRAGMAs, 34 tables, and code_chunks_fts', async () => {
    const deployResult = runPrismaMigrateDeploy();
    expect(deployResult.status).toBe(0);

    await prisma.workspace.count();

    const journalRows =
      await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>('PRAGMA journal_mode;');
    expect(journalRows[0]?.journal_mode.toLowerCase()).toBe('wal');

    const busyRows =
      await prisma.$queryRawUnsafe<Array<{ timeout: number | bigint }>>('PRAGMA busy_timeout;');
    expect(Number(busyRows[0]?.timeout)).toBe(5000);

    const fkRows =
      await prisma.$queryRawUnsafe<Array<{ foreign_keys: number | bigint }>>(
        'PRAGMA foreign_keys;',
      );
    expect(Number(fkRows[0]?.foreign_keys)).toBe(1);

    const migrationRows = await prisma.$queryRawUnsafe<
      Array<{
        migration_name: string;
        finished_at: string | number | null;
        rolled_back_at: string | number | null;
      }>
    >(
      'SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name ASC',
    );

    const appliedNames = migrationRows
      .filter((row) => row.finished_at !== null && row.rolled_back_at === null)
      .map((row) => row.migration_name);

    for (const expectedMigration of EXPECTED_MIGRATIONS) {
      expect(appliedNames).toContain(expectedMigration);
    }

    const tableRows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    );
    const tableNames = new Set(tableRows.map((row) => row.name));

    expect(tableNames.has('_prisma_migrations')).toBe(true);
    expect(tableNames.has('code_chunks_fts')).toBe(true);
    for (const expectedTable of EXPECTED_TABLES) {
      expect(tableNames.has(expectedTable), `Missing table: ${expectedTable}`).toBe(true);
    }

    const secIndexRows = await prisma.$queryRawUnsafe<Array<{ name: string; sql: string | null }>>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('local_directory_allowlists_active_device_repo_key', 'local_agent_action_requests_allowlist_id_idx') ORDER BY name ASC",
    );
    expect(secIndexRows.map((row) => row.name)).toEqual([
      'local_agent_action_requests_allowlist_id_idx',
      'local_directory_allowlists_active_device_repo_key',
    ]);
    expect(
      secIndexRows.find((row) => row.name === 'local_directory_allowlists_active_device_repo_key')
        ?.sql,
    ).toContain('WHERE "revoked_at" IS NULL');

    const actionColumns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      'PRAGMA table_info("local_agent_action_requests")',
    );
    const actionColumnNames = new Set(actionColumns.map((col) => col.name));
    expect(actionColumnNames.has('allowlist_id')).toBe(true);
    expect(actionColumnNames.has('approved_root')).toBe(true);

    const handoffColumns = await prisma.$queryRawUnsafe<
      Array<{ name: string; dflt_value: string | null; notnull: number | bigint }>
    >('PRAGMA table_info("handoff_import_reviews")');
    const importerCol = handoffColumns.find((col) => col.name === 'importer_reported_verification');
    expect(importerCol).toBeDefined();
    expect(Number(importerCol?.notnull)).toBe(1);
    expect(importerCol?.dflt_value).toBe("'NOT_RUN'");
  }, 60_000);

  it('enforces indexing_jobs_active_idempotency_key partial unique index in SQLite', async () => {
    const indexRows = await prisma.$queryRawUnsafe<Array<{ name: string; sql: string | null }>>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'indexing_jobs_active_idempotency_key'",
    );
    expect(indexRows).toHaveLength(1);
    expect(indexRows[0]?.sql).toContain("WHERE \"status\" IN ('QUEUED', 'PROCESSING', 'PAUSED')");

    const ws = await prisma.workspace.create({
      data: {
        name: `Idempotency Workspace ${runId}`,
        slug: `${runId}-idem`,
      },
    });
    createdWorkspaceIds.push(ws.id);

    const sharedKey = `${ws.id}:shared-key:${runId}`;

    const completedJob = await prisma.indexingJob.create({
      data: {
        workspaceId: ws.id,
        jobType: 'AI_ANALYSIS',
        status: 'COMPLETED',
        idempotencyKey: sharedKey,
        completedAt: new Date(),
      },
    });
    expect(completedJob.status).toBe('COMPLETED');

    const queuedJob = await prisma.indexingJob.create({
      data: {
        workspaceId: ws.id,
        jobType: 'AI_ANALYSIS',
        status: 'QUEUED',
        idempotencyKey: sharedKey,
      },
    });
    expect(queuedJob.status).toBe('QUEUED');

    let ormDuplicateError: unknown = null;
    try {
      await prisma.indexingJob.create({
        data: {
          workspaceId: ws.id,
          jobType: 'AI_ANALYSIS',
          status: 'QUEUED',
          idempotencyKey: sharedKey,
        },
      });
    } catch (error) {
      ormDuplicateError = error;
    }

    expect(ormDuplicateError).not.toBeNull();
    expect(extractSqliteConstraintCode(ormDuplicateError)).toBe('P2002');

    let rawDuplicateError: unknown = null;
    try {
      await prisma.$executeRawUnsafe(
        'INSERT INTO "indexing_jobs" ("id", "workspace_id", "job_type", "status", "idempotency_key", "updated_at") VALUES (?, ?, \'AI_ANALYSIS\', \'PROCESSING\', ?, CURRENT_TIMESTAMP)',
        `${runId}_dup_job`,
        ws.id,
        sharedKey,
      );
    } catch (error) {
      rawDuplicateError = error;
    }

    expect(rawDuplicateError).not.toBeNull();
    expect(['2067', 'SQLITE_CONSTRAINT_UNIQUE', 'P2002']).toContain(
      extractSqliteConstraintCode(rawDuplicateError),
    );
  });

  it('enforces collaboration_comments_target_check inline CHECK constraint', async () => {
    const user = await prisma.user.create({
      data: {
        email: `check-${runId}@example.com`,
        passwordHash: 'scrypt$16384$8$1$00$00',
        displayName: 'Check Tester',
      },
    });
    createdUserIds.push(user.id);

    const ws = await prisma.workspace.create({
      data: {
        name: `Check Workspace ${runId}`,
        slug: `${runId}-check`,
      },
    });
    createdWorkspaceIds.push(ws.id);

    const integration = await prisma.integration.create({
      data: {
        workspaceId: ws.id,
        provider: 'GITHUB',
        providerAccountId: `chk-acct-${runId}`,
        providerLogin: `chk-org-${runId}`,
        status: 'ACTIVE',
        keyVersion: 'v1',
        connectedByUserId: user.id,
      },
    });
    const installation = await prisma.githubInstallation.create({
      data: {
        workspaceId: ws.id,
        integrationId: integration.id,
        installationId: `chk-inst-${runId}`,
        accountLogin: `chk-org-${runId}`,
        accountType: 'Organization',
        targetId: `chk-tgt-${runId}`,
        permissions: { contents: 'read' },
        status: 'ACTIVE',
      },
    });
    const repo = await prisma.githubRepository.create({
      data: {
        workspaceId: ws.id,
        installationId: installation.id,
        githubRepoId: `chk-repo-${runId}`,
        owner: `chk-org-${runId}`,
        name: 'check-repo',
        fullName: `chk-org-${runId}/check-repo`,
        defaultBranch: 'main',
        selected: true,
        selectedByUserId: user.id,
      },
    });
    const bugReport = await prisma.bugReport.create({
      data: {
        workspaceId: ws.id,
        createdByUserId: user.id,
        title: `Check Bug ${runId}`,
        description: 'Diagnostic info',
      },
    });
    const patchProposal = await prisma.patchProposal.create({
      data: {
        bugReportId: bugReport.id,
        workspaceId: ws.id,
        repositoryId: repo.id,
        baseCommitSha: 'abcdef123456',
        targetBranch: 'main',
        title: 'Guard null',
        summary: 'Add null check',
        unifiedDiff: '--- a/src/a.ts\n+++ b/src/a.ts',
        affectedFiles: ['src/a.ts'],
      },
    });

    const bugComment = await prisma.collaborationComment.create({
      data: {
        workspaceId: ws.id,
        targetType: 'BUG_REPORT',
        bugReportId: bugReport.id,
        patchProposalId: null,
        authorUserId: user.id,
        body: 'Valid bug comment',
      },
    });
    expect(bugComment.targetType).toBe('BUG_REPORT');

    const patchComment = await prisma.collaborationComment.create({
      data: {
        workspaceId: ws.id,
        targetType: 'PATCH_PROPOSAL',
        bugReportId: null,
        patchProposalId: patchProposal.id,
        authorUserId: user.id,
        body: 'Valid patch comment',
      },
    });
    expect(patchComment.targetType).toBe('PATCH_PROPOSAL');

    await expect(
      prisma.collaborationComment.create({
        data: {
          workspaceId: ws.id,
          targetType: 'BUG_REPORT',
          bugReportId: bugReport.id,
          patchProposalId: patchProposal.id,
          authorUserId: user.id,
          body: 'Invalid dual target',
        },
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);

    await expect(
      prisma.collaborationComment.create({
        data: {
          workspaceId: ws.id,
          targetType: 'PATCH_PROPOSAL',
          bugReportId: null,
          patchProposalId: null,
          authorUserId: user.id,
          body: 'Invalid missing target',
        },
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it('executes SQLite FTS5 MATCH lexical queries and Float32 BLOB cosine similarity search', async () => {
    const user = await prisma.user.create({
      data: {
        email: `vec-${runId}@example.com`,
        passwordHash: 'scrypt$16384$8$1$00$00',
        displayName: 'Vector Tester',
      },
    });
    createdUserIds.push(user.id);

    const ws = await prisma.workspace.create({
      data: {
        name: `Vector Workspace ${runId}`,
        slug: `${runId}-vec`,
      },
    });
    createdWorkspaceIds.push(ws.id);

    const integration = await prisma.integration.create({
      data: {
        workspaceId: ws.id,
        provider: 'GITHUB',
        providerAccountId: `acct-${runId}`,
        providerLogin: `org-${runId}`,
        status: 'ACTIVE',
        keyVersion: 'v1',
        connectedByUserId: user.id,
      },
    });

    const installation = await prisma.githubInstallation.create({
      data: {
        workspaceId: ws.id,
        integrationId: integration.id,
        installationId: `inst-${runId}`,
        accountLogin: `org-${runId}`,
        accountType: 'Organization',
        targetId: `tgt-${runId}`,
        permissions: { contents: 'read' },
        status: 'ACTIVE',
      },
    });

    const repo = await prisma.githubRepository.create({
      data: {
        workspaceId: ws.id,
        installationId: installation.id,
        githubRepoId: `gh-${runId}`,
        owner: `org-${runId}`,
        name: 'vector-repo',
        fullName: `org-${runId}/vector-repo`,
        defaultBranch: 'main',
        selected: true,
        selectedByUserId: user.id,
        lastKnownCommitSha: 'abcdef1234567890',
        lastIndexedCommitSha: 'abcdef1234567890',
      },
    });

    const codeFile = await prisma.codeFile.create({
      data: {
        workspaceId: ws.id,
        repositoryId: repo.id,
        sourceType: 'GITHUB_CODE',
        branch: 'main',
        commitSha: 'abcdef1234567890',
        filePath: 'src/vector.ts',
        contentHash: `hash-${runId}`,
        language: 'typescript',
        byteSize: 120,
        lineCount: 10,
      },
    });

    const chunkExactId = `${runId}_chunk_exact`;
    const chunkOrthoId = `${runId}_chunk_ortho`;

    await prisma.codeChunk.createMany({
      data: [
        {
          id: chunkExactId,
          workspaceId: ws.id,
          repositoryId: repo.id,
          codeFileId: codeFile.id,
          sourceType: 'GITHUB_CODE',
          branch: 'main',
          commitSha: 'abcdef1234567890',
          filePath: 'src/vector.ts',
          chunkIndex: 0,
          startLine: 1,
          endLine: 5,
          content: 'export function exactSessionVerifier() { return true; }',
          contentHash: 'h0',
          symbols: ['exactSessionVerifier'],
          imports: ['node:crypto'],
          references: ['timingSafeEqual'],
          indexVersion: 'v1',
          embeddingModel: 'test-embed',
          embeddingDimension: 3,
          embedding: Uint8Array.from(encodeFloat32Vector([1, 0, 0])),
        },
        {
          id: chunkOrthoId,
          workspaceId: ws.id,
          repositoryId: repo.id,
          codeFileId: codeFile.id,
          sourceType: 'GITHUB_CODE',
          branch: 'main',
          commitSha: 'abcdef1234567890',
          filePath: 'src/vector.ts',
          chunkIndex: 1,
          startLine: 6,
          endLine: 10,
          content: 'export function orthogonalHelper() { return false; }',
          contentHash: 'h1',
          symbols: ['orthogonalHelper'],
          imports: [],
          references: [],
          indexVersion: 'v1',
          embeddingModel: 'test-embed',
          embeddingDimension: 3,
          embedding: Uint8Array.from(encodeFloat32Vector([0, 1, 0])),
        },
      ],
    });

    const ftsRows = await prisma.$queryRawUnsafe<Array<{ chunk_id: string }>>(
      'SELECT chunk_id FROM "code_chunks_fts" WHERE workspace_id = ? AND "code_chunks_fts" MATCH ? ORDER BY bm25("code_chunks_fts") ASC',
      ws.id,
      '"exactSessionVerifier" OR "timingSafeEqual"',
    );
    expect(ftsRows.map((row) => row.chunk_id)).toEqual([chunkExactId]);

    const workerStore = new PrismaWorkerBugAnalysisStore(prisma);
    const workerMatches = await workerStore.searchSemanticChunks(ws.id, {
      queryVector: [1, 0, 0],
      embeddingModel: 'test-embed',
      embeddingDimension: 3,
      repositoryId: repo.id,
      limit: 5,
    });

    expect(workerMatches).toHaveLength(2);
    expect(workerMatches[0]?.chunk.id).toBe(chunkExactId);
    expect(workerMatches[0]?.similarity).toBeCloseTo(1, 5);
    expect(workerMatches[1]?.chunk.id).toBe(chunkOrthoId);
    expect(workerMatches[1]?.similarity).toBeCloseTo(0, 5);

    const apiRepo = new PrismaCodeIntelligenceRepository(prisma);
    const apiMatches = await apiRepo.searchSemanticChunks(ws.id, {
      queryVector: [1, 0, 0],
      embeddingModel: 'test-embed',
      embeddingDimension: 3,
      repositoryId: repo.id,
      limit: 5,
    });

    expect(apiMatches).toHaveLength(2);
    expect(apiMatches[0]?.chunk.id).toBe(chunkExactId);
    expect(apiMatches[0]?.similarity).toBeCloseTo(1, 5);
    expect(apiMatches[1]?.chunk.id).toBe(chunkOrthoId);
    expect(apiMatches[1]?.similarity).toBeCloseTo(0, 5);
  });

  it('retains camelCase middle-substring supplement matches when FTS5 hits reach limit and executes findStructuralExpansionChunks on SQLite', async () => {
    const user = await prisma.user.create({
      data: {
        email: `camel-${runId}@example.com`,
        passwordHash: 'scrypt$16384$8$1$00$00',
        displayName: 'Camel Substring Tester',
      },
    });
    createdUserIds.push(user.id);

    const ws = await prisma.workspace.create({
      data: {
        name: `Camel Workspace ${runId}`,
        slug: `${runId}-camel`,
      },
    });
    const otherWs = await prisma.workspace.create({
      data: {
        name: `Camel Other Workspace ${runId}`,
        slug: `${runId}-camel-other`,
      },
    });
    createdWorkspaceIds.push(ws.id, otherWs.id);

    const integration = await prisma.integration.create({
      data: {
        workspaceId: ws.id,
        provider: 'GITHUB',
        providerAccountId: `camel-acct-${runId}`,
        providerLogin: `camel-org-${runId}`,
        status: 'ACTIVE',
        keyVersion: 'v1',
        connectedByUserId: user.id,
      },
    });

    const installation = await prisma.githubInstallation.create({
      data: {
        workspaceId: ws.id,
        integrationId: integration.id,
        installationId: `camel-inst-${runId}`,
        accountLogin: `camel-org-${runId}`,
        accountType: 'Organization',
        targetId: `camel-tgt-${runId}`,
        permissions: { contents: 'read' },
        status: 'ACTIVE',
      },
    });

    const repo = await prisma.githubRepository.create({
      data: {
        workspaceId: ws.id,
        installationId: installation.id,
        githubRepoId: `camel-repo-${runId}`,
        owner: `camel-org-${runId}`,
        name: 'camel-repo',
        fullName: `camel-org-${runId}/camel-repo`,
        defaultBranch: 'main',
        selected: true,
        selectedByUserId: user.id,
        lastKnownCommitSha: 'deadbeef12345678',
        lastIndexedCommitSha: 'deadbeef12345678',
      },
    });

    const ftsChunkIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const filePath = `src/a_fts_${i}.ts`;
      const codeFile = await prisma.codeFile.create({
        data: {
          workspaceId: ws.id,
          repositoryId: repo.id,
          sourceType: 'GITHUB_CODE',
          branch: 'main',
          commitSha: 'deadbeef12345678',
          filePath,
          contentHash: `camel-fts-hash-${i}-${runId}`,
          language: 'typescript',
          byteSize: 80,
          lineCount: 3,
        },
      });
      const chunkId = `${runId}_fts_${i}`;
      ftsChunkIds.push(chunkId);
      await prisma.codeChunk.create({
        data: {
          id: chunkId,
          workspaceId: ws.id,
          repositoryId: repo.id,
          codeFileId: codeFile.id,
          sourceType: 'GITHUB_CODE',
          branch: 'main',
          commitSha: 'deadbeef12345678',
          filePath,
          chunkIndex: 0,
          startLine: 1,
          endLine: 3,
          content: `export function handleToken${i}() { return 'token'; }`,
          contentHash: `camel-fts-ch-${i}-${runId}`,
          symbols: [`handleToken${i}`],
          imports: [],
          references: [],
          indexVersion: 'v1',
        },
      });
    }

    const camelFile = await prisma.codeFile.create({
      data: {
        workspaceId: ws.id,
        repositoryId: repo.id,
        sourceType: 'GITHUB_CODE',
        branch: 'main',
        commitSha: 'deadbeef12345678',
        filePath: 'src/zzz_camel.ts',
        contentHash: `camel-zzz-hash-${runId}`,
        language: 'typescript',
        byteSize: 64,
        lineCount: 2,
      },
    });
    const camelChunkId = `${runId}_zzz_camel`;
    await prisma.codeChunk.create({
      data: {
        id: camelChunkId,
        workspaceId: ws.id,
        repositoryId: repo.id,
        codeFileId: camelFile.id,
        sourceType: 'GITHUB_CODE',
        branch: 'main',
        commitSha: 'deadbeef12345678',
        filePath: 'src/zzz_camel.ts',
        chunkIndex: 0,
        startLine: 1,
        endLine: 2,
        content: 'export function z() { return 1; }',
        contentHash: `camel-zzz-ch-${runId}`,
        symbols: ['issueTokenValidator'],
        imports: [],
        references: [],
        indexVersion: 'v1',
      },
    });

    const apiRepo = new PrismaCodeIntelligenceRepository(prisma);
    const workerStore = new PrismaWorkerBugAnalysisStore(prisma);

    const [apiChunks, workerChunks] = await Promise.all([
      apiRepo.listAuthorizedCodeChunks(ws.id, { queryTokens: ['token'], limit: 5 }),
      workerStore.listAuthorizedCodeChunks(ws.id, { queryTokens: ['token'], limit: 5 }),
    ]);

    expect(apiChunks).toHaveLength(5);
    expect(apiChunks.some((chunk) => chunk.id === camelChunkId)).toBe(true);

    expect(workerChunks).toHaveLength(5);
    expect(workerChunks.some((chunk) => chunk.id === camelChunkId)).toBe(true);

    const [apiExpanded, workerExpanded, foreignExpanded] = await Promise.all([
      apiRepo.findStructuralExpansionChunks(ws.id, {
        repositoryIds: [repo.id],
        excludeChunkIds: [ftsChunkIds[0]!],
        symbolNames: ['issueTokenValidator'],
        filePathCandidates: ['a_fts_1'],
        limit: 5,
      }),
      workerStore.findStructuralExpansionChunks(ws.id, {
        repositoryIds: [repo.id],
        excludeChunkIds: [ftsChunkIds[0]!],
        symbolNames: ['issueTokenValidator'],
        filePathCandidates: ['a_fts_1'],
        limit: 5,
      }),
      apiRepo.findStructuralExpansionChunks(otherWs.id, {
        repositoryIds: [repo.id],
        excludeChunkIds: [],
        symbolNames: ['issueTokenValidator'],
        filePathCandidates: ['a_fts_1'],
        limit: 5,
      }),
    ]);

    expect(apiExpanded.map((chunk) => chunk.id)).toEqual(
      expect.arrayContaining([camelChunkId, ftsChunkIds[1]!]),
    );
    expect(apiExpanded.some((chunk) => chunk.id === ftsChunkIds[0])).toBe(false);

    expect(workerExpanded.map((chunk) => chunk.id)).toEqual(
      expect.arrayContaining([camelChunkId, ftsChunkIds[1]!]),
    );
    expect(workerExpanded.some((chunk) => chunk.id === ftsChunkIds[0])).toBe(false);

    expect(foreignExpanded).toEqual([]);
  });
});
