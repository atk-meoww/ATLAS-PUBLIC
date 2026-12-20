import { describe, expect, it } from 'vitest';
import {
  MAX_HANDOFF_DIFF_BYTES,
  antigravityHandoffBundleSchema,
  exportHandoffBundleSchema,
  handoffBundleDetailSchema,
  handoffBundleStatusSchema,
  handoffBundleSummarySchema,
  handoffImportReviewSummarySchema,
  handoffReviewDecisionSchema,
  importHandoffResultSchema,
  listHandoffBundlesQuerySchema,
  listHandoffBundlesResponseSchema,
  validateRelativeRepoPath,
} from './index';

describe('path-safety and handoff contracts', () => {
  describe('validateRelativeRepoPath', () => {
    it('accepts safe relative repository paths and normalizes Windows separators', () => {
      expect(validateRelativeRepoPath('src/auth/session.guard.ts')).toEqual({
        valid: true,
        normalizedPath: 'src/auth/session.guard.ts',
      });
      expect(validateRelativeRepoPath('apps\\api\\src\\main.ts')).toEqual({
        valid: true,
        normalizedPath: 'apps/api/src/main.ts',
      });
      expect(validateRelativeRepoPath('  README.md  ')).toEqual({
        valid: true,
        normalizedPath: 'README.md',
      });
    });

    it('rejects empty, traversal, POSIX absolute, Windows drive, UNC, .git, and control chars', () => {
      const invalidPaths = [
        '',
        '   ',
        '../etc/passwd',
        'src/../../secret.txt',
        'foo\\..\\bar.ts',
        './src/app.ts',
        'src//app.ts',
        'src/dir/',
        '/etc/passwd',
        '\\Windows\\System32\\drivers\\etc\\hosts',
        'C:\\Windows\\win.ini',
        'C:/Users/dev/secret.txt',
        'd:relative.txt',
        '\\\\server\\share\\file.ts',
        '//server/share/file.ts',
        '.git',
        '.git/config',
        'sub/.GIT/hooks/pre-commit',
        'src/app.ts\0',
        'src/app.ts\n',
        'src/app.ts\r',
        'src/\x07bell.ts',
      ];

      for (const candidate of invalidPaths) {
        const result = validateRelativeRepoPath(candidate);
        expect(result.valid, `Expected rejection for path: ${JSON.stringify(candidate)}`).toBe(
          false,
        );
      }
    });
  });

  describe('export and query schemas', () => {
    it('validates exportHandoffBundleSchema with bounded driveItemIds and maxFileSlices', () => {
      const parsed = exportHandoffBundleSchema.parse({
        repositoryId: 'repo_1',
        title: 'Investigate session cookie crash',
        objective: 'Guard null cookies before reading atlas_session',
        driveItemIds: ['drv_1'],
        maxFileSlices: 10,
      });
      expect(parsed.repositoryId).toBe('repo_1');
      expect(parsed.maxFileSlices).toBe(10);

      expect(() =>
        exportHandoffBundleSchema.parse({
          repositoryId: 'repo_1',
          title: 'Too many docs',
          objective: 'Test cap',
          driveItemIds: Array.from({ length: 11 }, (_, idx) => `drv_${idx}`),
        }),
      ).toThrow();

      expect(() =>
        exportHandoffBundleSchema.parse({
          repositoryId: 'repo_1',
          title: 'Invalid slices',
          objective: 'Test cap',
          maxFileSlices: 21,
        }),
      ).toThrow();
    });

    it('validates listHandoffBundlesQuerySchema defaults and status enum', () => {
      expect(listHandoffBundlesQuerySchema.parse({})).toEqual({ limit: 50 });
      expect(
        listHandoffBundlesQuerySchema.parse({
          repositoryId: '  repo_1 ',
          status: 'imported',
          limit: '20',
        }),
      ).toEqual({
        repositoryId: 'repo_1',
        status: 'imported',
        limit: 20,
      });

      for (const status of ['exported', 'imported', 'approved', 'rejected', 'stale']) {
        expect(handoffBundleStatusSchema.parse(status)).toBe(status);
      }
      expect(() => handoffBundleStatusSchema.parse('auto_applied')).toThrow();
    });
  });

  describe('importHandoffResultSchema', () => {
    const validDiff = [
      '--- a/src/auth/session.guard.ts',
      '+++ b/src/auth/session.guard.ts',
      '@@ -10,1 +10,2 @@',
      '+if (!cookies) return false;',
      ' const token = cookies.atlas_session;',
    ].join('\n');

    it('accepts valid SHA, diff within 524288 bytes, and safe reportedFiles', () => {
      const parsed = importHandoffResultSchema.parse({
        baseCommitSha: 'abcdef1234567',
        summary: 'Added null check for parsed cookies',
        unifiedDiff: validDiff,
        reportedFiles: ['src/auth/session.guard.ts'],
        verificationStatus: 'passed',
        verificationNotes: 'pnpm --filter @atlas/api test passed',
      });

      expect(parsed.baseCommitSha).toBe('abcdef1234567');
      expect(parsed.verificationStatus).toBe('passed');
      expect(parsed.reportedFiles).toEqual(['src/auth/session.guard.ts']);

      const defaulted = importHandoffResultSchema.parse({
        baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
        summary: 'Minimal import',
        unifiedDiff: validDiff,
      });
      expect(defaulted.verificationStatus).toBe('not_run');
    });

    it('rejects invalid baseCommitSha values', () => {
      for (const badSha of ['abc123', 'zzzzzzz', 'not-a-sha', 'g'.repeat(40), 'a'.repeat(65)]) {
        expect(() =>
          importHandoffResultSchema.parse({
            baseCommitSha: badSha,
            summary: 'Test',
            unifiedDiff: validDiff,
          }),
        ).toThrow();
      }
    });

    it('enforces the 524288-byte unifiedDiff limit (including multi-byte UTF-8) and 200 reportedFiles cap', () => {
      const exactAscii = 'a'.repeat(MAX_HANDOFF_DIFF_BYTES);
      expect(
        importHandoffResultSchema.parse({
          baseCommitSha: 'abcdef1',
          summary: 'Max ASCII size',
          unifiedDiff: exactAscii,
        }).unifiedDiff.length,
      ).toBe(MAX_HANDOFF_DIFF_BYTES);

      const oversizedAscii = 'a'.repeat(MAX_HANDOFF_DIFF_BYTES + 1);
      expect(() =>
        importHandoffResultSchema.parse({
          baseCommitSha: 'abcdef1',
          summary: 'Too large ASCII',
          unifiedDiff: oversizedAscii,
        }),
      ).toThrow();

      const multiByteOverLimit = 'é'.repeat(300000);
      expect(() =>
        importHandoffResultSchema.parse({
          baseCommitSha: 'abcdef1',
          summary: 'Too large UTF-8',
          unifiedDiff: multiByteOverLimit,
        }),
      ).toThrow();

      expect(() =>
        importHandoffResultSchema.parse({
          baseCommitSha: 'abcdef1',
          summary: 'Too many reported files',
          unifiedDiff: validDiff,
          reportedFiles: Array.from({ length: 201 }, (_, idx) => `src/file_${idx}.ts`),
        }),
      ).toThrow();
    });

    it('rejects path traversal, Windows drive, UNC, POSIX absolute, and .git paths in reportedFiles', () => {
      const unsafeFiles = [
        '../etc/passwd',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        'C:/Users/dev/secret.txt',
        '\\\\server\\share\\file.ts',
        '//server/share/file.ts',
        '.git/config',
        'sub/.GIT/HEAD',
      ];

      for (const unsafeFile of unsafeFiles) {
        expect(() =>
          importHandoffResultSchema.parse({
            baseCommitSha: 'abcdef1',
            summary: 'Unsafe file path test',
            unifiedDiff: validDiff,
            reportedFiles: [unsafeFile],
          }),
        ).toThrow();
      }
    });
  });

  describe('bundle and review response schemas', () => {
    it('validates AntigravityHandoffBundle preserving evidence/hypothesis split and strict document sourceTag', () => {
      const now = '2026-12-19T01:00:00.000Z';
      const bundleJson = antigravityHandoffBundleSchema.parse({
        bundleVersion: '1.0',
        taskId: 'task_auth_001',
        workspaceId: 'ws_1',
        project: {
          id: 'proj_1',
          name: 'Core API',
          slug: 'core-api',
        },
        repository: {
          id: 'repo_1',
          fullName: 'acme/atlas',
          owner: 'acme',
          name: 'atlas',
        },
        branch: 'main',
        commitSha: 'abcdef1234567',
        objective: 'Fix null cookie dereference in SessionGuard',
        bugReport: {
          bugReportId: 'bug_1',
          title: 'TypeError on malformed cookie header',
          severity: 'high',
          status: 'analyzed',
          baseCommitSha: 'abcdef1234567',
          insufficientContext: false,
          staleContextWarning: null,
          observedEvidence: [
            {
              kind: 'stack_frame',
              summary: 'Crash at SessionGuard.canActivate line 18',
              excerpt: 'const token = cookies.atlas_session;',
              citation: {
                repository: 'acme/atlas',
                branch: 'main',
                commitSha: 'abcdef1234567',
                filePath: 'apps/api/src/auth/session.guard.ts',
                startLine: 15,
                endLine: 22,
              },
            },
          ],
          hypotheses: [
            {
              rank: 1,
              title: 'Unchecked cookies object when header is absent',
              hypothesis: 'SessionGuard assumes cookies is always an object.',
              confidence: 0.9,
              supportingEvidence: ['Stack frame points directly to cookies.atlas_session'],
              contradictingEvidence: [],
              verificationStep: 'Add unit test for missing cookie header',
              citations: [
                {
                  repository: 'acme/atlas',
                  branch: 'main',
                  commitSha: 'abcdef1234567',
                  filePath: 'apps/api/src/auth/session.guard.ts',
                  startLine: 15,
                  endLine: 22,
                },
              ],
            },
          ],
          suggestedNextStep: 'Guard cookies before reading atlas_session.',
        },
        relevantFileSlices: [
          {
            filePath: 'apps/api/src/auth/session.guard.ts',
            startLine: 10,
            endLine: 30,
            contentHash: 'sha256_slice_1',
            excerpt: 'const token = cookies.atlas_session;',
          },
        ],
        documentReferences: [
          {
            driveItemId: 'drv_1',
            title: 'Session Security Spec.md',
            mimeType: 'text/markdown',
            sourceTag: 'document',
            excerpt: 'All protected routes must fail closed when session cookie is missing.',
          },
        ],
        constraints: [
          'Verify all edits against baseCommitSha before committing.',
          'Do NOT auto-apply changes; return unified diff + verification notes to ATLAS for human review.',
        ],
        exportedAt: now,
      });

      expect(bundleJson.documentReferences[0]?.sourceTag).toBe('document');
      expect(bundleJson.bugReport?.observedEvidence).toHaveLength(1);
      expect(bundleJson.bugReport?.hypotheses).toHaveLength(1);

      expect(() =>
        antigravityHandoffBundleSchema.parse({
          ...bundleJson,
          documentReferences: [
            {
              driveItemId: 'drv_1',
              title: 'Session Security Spec.md',
              mimeType: 'text/markdown',
              sourceTag: 'code',
              excerpt: 'Sneaky code tag',
            },
          ],
        }),
      ).toThrow();

      const bundleSummary = handoffBundleSummarySchema.parse({
        id: 'bnd_1',
        workspaceId: 'ws_1',
        projectId: 'proj_1',
        repositoryId: 'repo_1',
        bugReportId: 'bug_1',
        createdByUserId: 'usr_1',
        bundleVersion: '1.0',
        taskId: 'task_auth_001',
        title: 'Investigate session cookie crash',
        objective: 'Fix null cookie dereference in SessionGuard',
        branch: 'main',
        baseCommitSha: 'abcdef1234567',
        constraints: bundleJson.constraints,
        status: 'imported',
        createdAt: now,
        updatedAt: now,
      });

      const importReview = handoffImportReviewSummarySchema.parse({
        id: 'hir_1',
        handoffBundleId: bundleSummary.id,
        workspaceId: 'ws_1',
        repositoryId: 'repo_1',
        importedByUserId: 'usr_1',
        reportedBaseCommitSha: 'abcdef1234567',
        currentRepoCommitSha: 'abcdef1234567',
        isStaleCommit: false,
        summary: 'Added null check',
        reportNotes: 'Verified unit tests locally.',
        unifiedDiff:
          '--- a/apps/api/src/auth/session.guard.ts\n+++ b/apps/api/src/auth/session.guard.ts\n@@ -18,1 +18,2 @@\n+if (!cookies) return false;\n const token = cookies.atlas_session;',
        affectedFiles: ['apps/api/src/auth/session.guard.ts'],
        status: 'preview',
        verificationStatus: 'not_run',
        importerReportedVerification: 'passed',
        verificationNotes: 'vitest passed',
        reviewedByUserId: null,
        reviewedAt: null,
        reviewComment: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(
        handoffBundleDetailSchema.parse({
          bundle: bundleSummary,
          bundleJson,
          bundleMarkdown: '# Antigravity Handoff Bundle',
          importReviews: [importReview],
        }).importReviews,
      ).toHaveLength(1);

      expect(
        listHandoffBundlesResponseSchema.parse({
          items: [bundleSummary],
          total: 1,
        }).total,
      ).toBe(1);

      expect(handoffReviewDecisionSchema.parse({ comment: '  Looks good  ' })).toEqual({
        comment: 'Looks good',
      });
    });
  });
});
