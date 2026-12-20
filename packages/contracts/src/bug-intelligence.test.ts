import { describe, expect, it } from 'vitest';
import {
  analyzeBugReportResponseSchema,
  bugAnalysisAiOutputSchema,
  bugFindingSummarySchema,
  bugHypothesisSchema,
  bugObservedEvidenceKindSchema,
  bugObservedEvidenceSchema,
  bugReportDetailSchema,
  bugReportStatusSchema,
  bugReportSummarySchema,
  bugSeveritySchema,
  createBugReportSchema,
  listBugReportsQuerySchema,
  listBugReportsResponseSchema,
  patchProposalStatusSchema,
  patchProposalSummarySchema,
  patchReviewDecisionSchema,
  patchVerificationStatusSchema,
  regeneratePatchResponseSchema,
} from './index';

describe('bug intelligence contracts', () => {
  const now = '2026-12-18T18:00:00.000Z';

  const sampleCitation = {
    repository: 'acme-org/atlas',
    branch: 'main',
    commitSha: 'abcdef1234567890',
    filePath: 'apps/api/src/auth/auth.service.ts',
    startLine: 40,
    endLine: 55,
    excerpt: 'if (!session) throw new UnauthorizedException();',
  };

  const sampleJob = {
    id: 'job_ai_1',
    workspaceId: 'ws_1',
    repositoryId: 'repo_1',
    syncRunId: null,
    jobType: 'AI_ANALYSIS' as const,
    status: 'QUEUED' as const,
    commitSha: 'abcdef1234567890',
    branch: 'main',
    idempotencyKey: 'ws_1:bug:bug_1:analyze:latest:AI_ANALYSIS',
    dispatchGeneration: 0,
    bullmqJobId: 'job_ai_1:g0',
    attempts: 0,
    maxAttempts: 4,
    pauseRequested: false,
    cancelRequested: false,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastHeartbeatAt: null,
    nextRetryAt: null,
    errorCode: null,
    errorMessage: null,
    isPermanentFailure: false,
    logs: [],
    queuedAt: now,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  };

  it('validates bug intelligence enum schemas', () => {
    expect(bugSeveritySchema.parse('critical')).toBe('critical');
    expect(bugSeveritySchema.parse('low')).toBe('low');
    expect(() => bugSeveritySchema.parse('CRITICAL')).toThrow();

    expect(bugReportStatusSchema.parse('open')).toBe('open');
    expect(bugReportStatusSchema.parse('analyzing')).toBe('analyzing');
    expect(bugReportStatusSchema.parse('needs_more_context')).toBe('needs_more_context');
    expect(bugReportStatusSchema.parse('failed')).toBe('failed');
    expect(bugReportStatusSchema.parse('resolved')).toBe('resolved');
    expect(() => bugReportStatusSchema.parse('ANALYZING')).toThrow();

    expect(patchProposalStatusSchema.parse('preview')).toBe('preview');
    expect(patchProposalStatusSchema.parse('approved')).toBe('approved');
    expect(patchProposalStatusSchema.parse('rejected')).toBe('rejected');
    expect(patchProposalStatusSchema.parse('stale')).toBe('stale');
    expect(() => patchProposalStatusSchema.parse('applied')).toThrow();

    expect(patchVerificationStatusSchema.parse('not_run')).toBe('not_run');
    expect(patchVerificationStatusSchema.parse('passed')).toBe('passed');
    expect(patchVerificationStatusSchema.parse('failed')).toBe('failed');
    expect(() => patchVerificationStatusSchema.parse('skipped')).toThrow();

    expect(bugObservedEvidenceKindSchema.parse('stack_frame')).toBe('stack_frame');
    expect(bugObservedEvidenceKindSchema.parse('code_excerpt')).toBe('code_excerpt');
  });

  it('requires at least one diagnostic signal in createBugReportSchema', () => {
    expect(
      createBugReportSchema.parse({
        title: '  Login fails on expired token  ',
        stackTrace:
          'TypeError: Cannot read properties of null\n at AuthService.verify (auth.service.ts:45:12)',
      }),
    ).toEqual({
      title: 'Login fails on expired token',
      severity: 'medium',
      stackTrace:
        'TypeError: Cannot read properties of null\n at AuthService.verify (auth.service.ts:45:12)',
    });

    expect(
      createBugReportSchema.parse({
        title: 'CI unit test failure',
        repositoryId: '  repo_1  ',
        severity: 'high',
        description: '   ',
        testFailureOutput: 'FAIL auth.spec.ts > rejects expired sessions',
        metadata: { environment: 'ci' },
      }),
    ).toEqual({
      title: 'CI unit test failure',
      repositoryId: 'repo_1',
      severity: 'high',
      testFailureOutput: 'FAIL auth.spec.ts > rejects expired sessions',
      metadata: { environment: 'ci' },
    });

    expect(() =>
      createBugReportSchema.parse({
        title: 'No diagnostic signals',
      }),
    ).toThrow(/At least one diagnostic signal/);

    expect(() =>
      createBugReportSchema.parse({
        title: 'Whitespace-only signals',
        description: '   ',
        stackTrace: '',
        logs: '  \n ',
        testFailureOutput: null,
      }),
    ).toThrow(/At least one diagnostic signal/);

    expect(() =>
      createBugReportSchema.parse({
        title: '   ',
        logs: 'ERR_CONNECTION_REFUSED',
      }),
    ).toThrow();
  });

  it('validates listBugReportsQuerySchema and patchReviewDecisionSchema', () => {
    expect(listBugReportsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(
      listBugReportsQuerySchema.parse({
        status: 'analyzing',
        severity: 'high',
        repositoryId: ' repo_1 ',
        limit: '20',
      }),
    ).toEqual({
      status: 'analyzing',
      severity: 'high',
      repositoryId: 'repo_1',
      limit: 20,
    });
    expect(
      listBugReportsQuerySchema.parse({
        status: '',
        severity: '',
        repositoryId: '   ',
        limit: '',
      }),
    ).toEqual({ limit: 50 });

    expect(patchReviewDecisionSchema.parse({})).toEqual({});
    expect(patchReviewDecisionSchema.parse({ comment: '   ' })).toEqual({});
    expect(patchReviewDecisionSchema.parse({ comment: '  Looks safe to test locally  ' })).toEqual({
      comment: 'Looks safe to test locally',
    });
  });

  it('validates bugObservedEvidenceSchema, bugHypothesisSchema, and strict bugAnalysisAiOutputSchema', () => {
    const evidence = bugObservedEvidenceSchema.parse({
      kind: 'code_excerpt',
      summary: 'Session lookup does not guard against null return before accessing userId',
      excerpt: 'if (!session) throw new UnauthorizedException();',
      citation: sampleCitation,
    });
    expect(evidence.citation?.filePath).toBe('apps/api/src/auth/auth.service.ts');

    const hypothesis = bugHypothesisSchema.parse({
      rank: 1,
      title: 'Expired session record triggers null dereference',
      hypothesis: 'When a session is revoked concurrently, getSession returns null.',
      confidence: 0.82,
      supportingEvidence: ['Stack frame points to auth.service.ts:45'],
      contradictingEvidence: ['No reproduction under single-request load'],
      verificationStep: 'Add unit test simulating concurrent session revocation before lookup.',
      citations: [sampleCitation],
    });
    expect(hypothesis.confidence).toBe(0.82);

    expect(() =>
      bugHypothesisSchema.parse({
        ...hypothesis,
        confidence: 1.5,
      }),
    ).toThrow();

    const aiOutput = bugAnalysisAiOutputSchema.parse({
      severity: 'high',
      observedEvidence: [evidence],
      hypotheses: [hypothesis],
      suggestedNextStep: 'Verify concurrent revocation with an isolated unit test.',
      insufficientContext: false,
      patchPreview: {
        title: 'Guard null session lookup',
        summary: 'Throw UnauthorizedException before dereferencing session.userId.',
        unifiedDiff:
          '--- a/apps/api/src/auth/auth.service.ts\n+++ b/apps/api/src/auth/auth.service.ts\n@@ -44,1 +44,2 @@\n+if (!session) throw new UnauthorizedException();\n',
        affectedFiles: ['apps/api/src/auth/auth.service.ts'],
      },
    });
    expect(aiOutput.patchPreview?.affectedFiles).toEqual(['apps/api/src/auth/auth.service.ts']);

    const insufficientOutput = bugAnalysisAiOutputSchema.parse({
      severity: 'medium',
      observedEvidence: [
        {
          kind: 'log',
          summary: 'Generic timeout observed in worker log',
          excerpt: 'Error: ETIMEDOUT',
        },
      ],
      hypotheses: [],
      suggestedNextStep: 'Select and index the worker repository before re-running analysis.',
      insufficientContext: true,
      patchPreview: null,
    });
    expect(insufficientOutput.insufficientContext).toBe(true);

    expect(() =>
      bugAnalysisAiOutputSchema.parse({
        ...insufficientOutput,
        confirmedRootCause: 'Should not be allowed by strict schema',
      }),
    ).toThrow();

    expect(() =>
      bugAnalysisAiOutputSchema.parse({
        ...aiOutput,
        patchPreview: {
          ...aiOutput.patchPreview,
          autoApply: true,
        },
      }),
    ).toThrow();
  });

  it('validates bug report, finding, patch proposal, list, detail, and async dispatch responses', () => {
    const report = bugReportSummarySchema.parse({
      id: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      createdByUserId: 'usr_1',
      title: 'Auth crash on null session',
      description: 'Observed 500 during concurrent logout',
      stackTrace: 'TypeError at auth.service.ts:45',
      logs: null,
      testFailureOutput: null,
      metadata: { source: 'api' },
      severity: 'high',
      status: 'analyzed',
      baseCommitSha: 'abcdef1234567890',
      observedEvidence: [
        {
          kind: 'stack_frame',
          summary: 'Crash at auth.service.ts:45',
          excerpt: 'TypeError at auth.service.ts:45',
        },
      ],
      suggestedNextStep: 'Review the preview diff and run auth unit tests.',
      insufficientContext: false,
      staleContextWarning: null,
      createdAt: now,
      updatedAt: now,
    });

    const finding = bugFindingSummarySchema.parse({
      id: 'find_1',
      bugReportId: 'bug_1',
      workspaceId: 'ws_1',
      rank: 1,
      title: 'Null session dereference',
      hypothesis: 'Concurrent logout removes session before handler reads userId.',
      confidence: 0.85,
      supportingEvidence: ['Stack frame matches auth.service.ts:45'],
      contradictingEvidence: [],
      verificationStep: 'Run auth.spec.ts with concurrent logout.',
      citations: [sampleCitation],
      createdAt: now,
    });

    const patch = patchProposalSummarySchema.parse({
      id: 'patch_1',
      bugReportId: 'bug_1',
      workspaceId: 'ws_1',
      repositoryId: 'repo_1',
      baseCommitSha: 'abcdef1234567890',
      targetBranch: 'main',
      title: 'Guard null session',
      summary: 'Return 401 when session is missing.',
      unifiedDiff:
        '--- a/apps/api/src/auth/auth.service.ts\n+++ b/apps/api/src/auth/auth.service.ts\n@@ -44,1 +44,2 @@\n+if (!session) throw new UnauthorizedException();\n',
      affectedFiles: ['apps/api/src/auth/auth.service.ts'],
      status: 'preview',
      verificationStatus: 'not_run',
      verificationNotes:
        'Tests were not executed automatically in P0; review diff and verify locally after explicit approval.',
      reviewedByUserId: null,
      reviewedAt: null,
      reviewComment: null,
      supersededById: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(
      listBugReportsResponseSchema.parse({
        items: [report],
        total: 1,
      }).items,
    ).toHaveLength(1);

    expect(
      bugReportDetailSchema.parse({
        report,
        findings: [finding],
        patchProposals: [patch],
        latestJob: sampleJob,
      }).patchProposals[0]?.verificationStatus,
    ).toBe('not_run');

    expect(
      analyzeBugReportResponseSchema.parse({
        report: { ...report, status: 'analyzing' },
        job: sampleJob,
        deduplicated: false,
      }).report.status,
    ).toBe('analyzing');

    expect(
      regeneratePatchResponseSchema.parse({
        patch: { ...patch, status: 'stale' },
        job: sampleJob,
        deduplicated: true,
      }).deduplicated,
    ).toBe(true);
  });
});
