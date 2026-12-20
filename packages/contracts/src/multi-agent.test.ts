import { describe, expect, it } from 'vitest';
import {
  aiMultiAgentBudgetConfigSchema,
  analystInputSchema,
  analystOutputSchema,
  bugAnalysisStageTraceSummarySchema,
  bugReportDetailSchema,
  listBugReportTracesResponseSchema,
  multiAgentStageNameSchema,
  multiAgentStageStatusSchema,
  plannerInputSchema,
  plannerOutputSchema,
  retrieverInputSchema,
  retrieverOutputSchema,
  reviewerInputSchema,
  reviewerOutputSchema,
} from './index';

describe('multi-agent contracts', () => {
  it('validates stage names, statuses, and budget configuration bounds', () => {
    for (const stage of ['planner', 'retriever', 'analyst', 'reviewer']) {
      expect(multiAgentStageNameSchema.parse(stage)).toBe(stage);
    }
    expect(() => multiAgentStageNameSchema.parse('executor')).toThrow();

    for (const status of ['completed', 'skipped', 'failed', 'downgraded']) {
      expect(multiAgentStageStatusSchema.parse(status)).toBe(status);
    }

    expect(
      aiMultiAgentBudgetConfigSchema.parse({
        maxStages: 4,
        maxTokens: 16000,
        stageTimeoutMs: 20000,
      }),
    ).toEqual({
      maxStages: 4,
      maxTokens: 16000,
      stageTimeoutMs: 20000,
    });

    expect(() =>
      aiMultiAgentBudgetConfigSchema.parse({
        maxStages: 5,
        maxTokens: 16000,
        stageTimeoutMs: 20000,
      }),
    ).toThrow();
    expect(() =>
      aiMultiAgentBudgetConfigSchema.parse({
        maxStages: 4,
        maxTokens: 100,
        stageTimeoutMs: 20000,
      }),
    ).toThrow();
    expect(() =>
      aiMultiAgentBudgetConfigSchema.parse({
        maxStages: 4,
        maxTokens: 16000,
        stageTimeoutMs: 500,
      }),
    ).toThrow();
  });

  it('validates planner, retriever, analyst, and reviewer stage schemas strictly', () => {
    expect(
      plannerInputSchema.parse({
        bugReportId: 'bug_1',
        title: 'Null dereference in guard',
        severity: 'high',
        hasTargetRepository: true,
        parsedErrorClasses: ['TypeError'],
        parsedFilePaths: ['apps/api/src/auth/session.guard.ts'],
        parsedSearchTerms: ['SessionGuard', 'canActivate'],
      }).bugReportId,
    ).toBe('bug_1');

    expect(
      plannerOutputSchema.parse({
        focusAreas: ['Session cookie parsing'],
        searchQueries: ['SessionGuard canActivate'],
        candidateFilePaths: ['apps/api/src/auth/session.guard.ts'],
        targetSymbols: ['SessionGuard'],
        rationale: 'Stack trace points directly to SessionGuard.canActivate.',
      }).focusAreas,
    ).toEqual(['Session cookie parsing']);

    expect(() =>
      plannerOutputSchema.parse({
        focusAreas: [],
        searchQueries: ['q'],
        candidateFilePaths: [],
        targetSymbols: [],
        rationale: 'empty focusAreas',
      }),
    ).toThrow();

    expect(() =>
      plannerOutputSchema.parse({
        focusAreas: ['auth'],
        searchQueries: ['q'],
        candidateFilePaths: [],
        targetSymbols: [],
        rationale: 'extra field rejected',
        shellCommand: 'rm -rf /',
      }),
    ).toThrow();

    expect(
      retrieverInputSchema.parse({
        workspaceId: 'ws_1',
        repositoryId: 'repo_1',
        searchQueries: ['SessionGuard'],
        candidateFilePaths: ['apps/api/src/auth/session.guard.ts'],
        targetSymbols: ['SessionGuard'],
        limit: 12,
      }).limit,
    ).toBe(12);

    const validCitation = {
      repository: 'acme/atlas',
      branch: 'main',
      commitSha: 'abcdef1234567',
      filePath: 'apps/api/src/auth/session.guard.ts',
      startLine: 10,
      endLine: 24,
    };

    expect(
      retrieverOutputSchema.parse({
        authorizedRepoCount: 1,
        retrievedChunkCount: 2,
        sources: ['lexical', 'structural'],
        staleContextWarning: null,
        chunkCitationsPreview: [validCitation],
      }).retrievedChunkCount,
    ).toBe(2);

    expect(() =>
      retrieverOutputSchema.parse({
        authorizedRepoCount: 1,
        retrievedChunkCount: 2,
        sources: ['drive'],
        staleContextWarning: null,
        chunkCitationsPreview: [],
      }),
    ).toThrow();

    expect(
      analystInputSchema.parse({
        bugReportId: 'bug_1',
        targetRepository: {
          fullName: 'acme/atlas',
          branch: 'main',
          baseCommitSha: 'abcdef1234567',
        },
        retrievedChunkCount: 2,
        planRationale: 'Inspect SessionGuard.',
      }).retrievedChunkCount,
    ).toBe(2);

    expect(
      analystOutputSchema.parse({
        severity: 'high',
        observedEvidence: [
          {
            kind: 'code_excerpt',
            summary: 'Accesses cookies without null guard',
            excerpt: 'const token = cookies.atlas_session;',
            citation: validCitation,
          },
        ],
        hypotheses: [
          {
            rank: 1,
            title: 'Missing null guard',
            hypothesis: 'cookies may be undefined when header is malformed.',
            confidence: 0.85,
            supportingEvidence: ['Stack frame in SessionGuard'],
            contradictingEvidence: [],
            verificationStep: 'Add unit test with malformed header.',
            citations: [validCitation],
          },
        ],
        suggestedNextStep: 'Verify malformed cookie handling in SessionGuard.',
        insufficientContext: false,
        patchPreview: null,
      }).severity,
    ).toBe('high');

    expect(
      reviewerInputSchema.parse({
        bugReportId: 'bug_1',
        baseCommitSha: 'abcdef1234567',
        candidateEvidenceCount: 1,
        candidateHypothesisCount: 1,
        hasPatchPreview: false,
      }).candidateEvidenceCount,
    ).toBe(1);

    expect(
      reviewerOutputSchema.parse({
        approvedForPresentation: true,
        downgradedToInsufficientContext: false,
        validCitationCount: 2,
        rejectedCitationCount: 0,
        downgradedHypothesisRanks: [],
        patchRejectedReason: null,
        reviewNotes: ['All citations verified against retrieved GitHub chunks.'],
      }).approvedForPresentation,
    ).toBe(true);

    expect(() =>
      reviewerOutputSchema.parse({
        approvedForPresentation: true,
        downgradedToInsufficientContext: false,
        validCitationCount: 1,
        rejectedCitationCount: 0,
        downgradedHypothesisRanks: [],
        patchRejectedReason: null,
        reviewNotes: [],
        autoApplyPatch: true,
      }),
    ).toThrow();
  });

  it('validates stage trace DTOs and keeps BugReportDetail backwards-compatible when stageTraces is omitted', () => {
    const now = '2026-12-21T01:00:00.000Z';
    const trace = bugAnalysisStageTraceSummarySchema.parse({
      id: 'trace_1',
      workspaceId: 'ws_1',
      bugReportId: 'bug_1',
      indexingJobId: 'job_1',
      runId: 'run_1',
      stageOrder: 1,
      stageName: 'planner',
      status: 'completed',
      model: 'gpt-4o-mini',
      promptTokens: 150,
      completionTokens: 60,
      durationMs: 320,
      inputSummary: { title: 'Null dereference' },
      outputSummary: { focusAreas: ['SessionGuard'] },
      validationWarnings: [],
      createdAt: now,
    });

    expect(listBugReportTracesResponseSchema.parse({ items: [trace], total: 1 }).total).toBe(1);

    const detailWithoutTraces = bugReportDetailSchema.parse({
      report: {
        id: 'bug_1',
        workspaceId: 'ws_1',
        repositoryId: 'repo_1',
        createdByUserId: 'usr_1',
        title: 'Bug',
        description: 'Desc',
        stackTrace: null,
        logs: null,
        testFailureOutput: null,
        metadata: null,
        severity: 'medium',
        status: 'open',
        baseCommitSha: null,
        observedEvidence: [],
        suggestedNextStep: null,
        insufficientContext: false,
        staleContextWarning: null,
        createdAt: now,
        updatedAt: now,
      },
      findings: [],
      patchProposals: [],
      latestJob: null,
    });
    expect(detailWithoutTraces.stageTraces).toEqual([]);
  });
});
