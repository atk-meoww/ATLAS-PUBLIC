import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  bugObservedEvidenceSchema,
  codeCitationSchema,
  type ListBugReportsQuery,
} from '@atlas/contracts';
import {
  type BugReportStatus as PrismaBugReportStatus,
  type BugSeverity as PrismaBugSeverity,
  type GithubInstallationStatus,
  type IntegrationStatus,
  type MultiAgentStageName as PrismaMultiAgentStageName,
  type MultiAgentStageStatus as PrismaMultiAgentStageStatus,
  normalizeStringArray,
  type PatchProposalStatus as PrismaPatchProposalStatus,
  type PatchVerificationStatus as PrismaPatchVerificationStatus,
  type Prisma,
  PrismaClient,
} from '@atlas/database';
import type {
  BugAnalysisStageTraceSummary,
  BugFindingSummary,
  BugObservedEvidence,
  BugReportDetail,
  BugReportStatus,
  BugReportSummary,
  BugSeverity,
  CodeCitation,
  IndexingJobSummary,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PatchProposalStatus,
  PatchProposalSummary,
  PatchVerificationStatus,
} from '@atlas/shared-types';
import { toIndexingJobSummary } from '../jobs/jobs.repository';

export const BUG_INTELLIGENCE_REPOSITORY_PORT = Symbol('BUG_INTELLIGENCE_REPOSITORY_PORT');

export interface BugRepositoryPolicyContext {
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

export interface PatchProposalWithRepoContext {
  patch: PatchProposalSummary;
  repository: BugRepositoryPolicyContext;
}

export interface CreateBugReportRecordInput {
  workspaceId: string;
  repositoryId: string | null;
  createdByUserId: string;
  title: string;
  description: string | null;
  stackTrace: string | null;
  logs: string | null;
  testFailureOutput: string | null;
  metadata: Record<string, unknown> | null;
  severity: BugSeverity;
  baseCommitSha: string | null;
}

export interface SaveBugAnalysisFindingInput {
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  verificationStep: string;
  citations: CodeCitation[];
}

export interface SaveBugAnalysisPatchInput {
  repositoryId: string;
  baseCommitSha: string;
  targetBranch: string;
  title: string;
  summary: string;
  unifiedDiff: string;
  affectedFiles: string[];
  verificationNotes: string;
}

export interface SaveBugAnalysisResultInput {
  workspaceId: string;
  bugReportId: string;
  severity: BugSeverity;
  status: BugReportStatus;
  baseCommitSha: string | null;
  observedEvidence: BugObservedEvidence[];
  suggestedNextStep: string | null;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  findings: SaveBugAnalysisFindingInput[];
  patchProposal: SaveBugAnalysisPatchInput | null;
  supersedePatchId?: string;
}

export interface PatchDecisionRecordInput {
  workspaceId: string;
  patchId: string;
  actorUserId: string;
  comment: string | null;
  now: Date;
}

export interface BugIntelligenceRepositoryPort {
  findRepositoryPolicyForWorkspace(
    workspaceId: string,
    repositoryId: string,
  ): Promise<BugRepositoryPolicyContext | null>;

  createBugReport(input: CreateBugReportRecordInput): Promise<BugReportSummary>;

  listBugReports(
    workspaceId: string,
    query: ListBugReportsQuery,
  ): Promise<{ items: BugReportSummary[]; total: number }>;

  getBugReportById(workspaceId: string, reportId: string): Promise<BugReportSummary | null>;

  getBugReportDetail(workspaceId: string, reportId: string): Promise<BugReportDetail | null>;

  listBugReportTraces(
    workspaceId: string,
    reportId: string,
  ): Promise<BugAnalysisStageTraceSummary[] | null>;

  findActiveAiAnalysisJob(
    workspaceId: string,
    bugReportId: string,
  ): Promise<IndexingJobSummary | null>;

  markBugReportAnalyzing(
    workspaceId: string,
    reportId: string,
  ): Promise<{ report: BugReportSummary; previousStatus: BugReportStatus } | null>;

  restoreBugReportStatus(
    workspaceId: string,
    reportId: string,
    status: BugReportStatus,
  ): Promise<void>;

  saveAnalysisResult(input: SaveBugAnalysisResultInput): Promise<BugReportDetail>;

  findPatchForWorkspace(
    workspaceId: string,
    patchId: string,
  ): Promise<PatchProposalWithRepoContext | null>;

  approvePatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null>;

  rejectPatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null>;

  markPatchStale(workspaceId: string, patchId: string): Promise<PatchProposalSummary | null>;

  markPatchStaleAndStartRegeneration(
    workspaceId: string,
    patchId: string,
  ): Promise<{
    patch: PatchProposalSummary;
    previousPatchStatus: PatchProposalStatus;
    previousReportStatus: BugReportStatus;
  } | null>;

  revertPatchRegenerationStart(
    workspaceId: string,
    patchId: string,
    previousPatchStatus: PatchProposalStatus,
    bugReportId: string,
    previousReportStatus: BugReportStatus,
  ): Promise<void>;
}

export function mapPrismaBugSeverity(severity: PrismaBugSeverity): BugSeverity {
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

export function toPrismaBugSeverity(severity: BugSeverity): PrismaBugSeverity {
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

export function mapPrismaBugReportStatus(status: PrismaBugReportStatus): BugReportStatus {
  switch (status) {
    case 'OPEN':
      return 'open';
    case 'ANALYZING':
      return 'analyzing';
    case 'ANALYZED':
      return 'analyzed';
    case 'NEEDS_MORE_CONTEXT':
      return 'needs_more_context';
    case 'FAILED':
      return 'failed';
    case 'RESOLVED':
      return 'resolved';
  }
}

export function toPrismaBugReportStatus(status: BugReportStatus): PrismaBugReportStatus {
  switch (status) {
    case 'open':
      return 'OPEN';
    case 'analyzing':
      return 'ANALYZING';
    case 'analyzed':
      return 'ANALYZED';
    case 'needs_more_context':
      return 'NEEDS_MORE_CONTEXT';
    case 'failed':
      return 'FAILED';
    case 'resolved':
      return 'RESOLVED';
  }
}

export function mapPrismaPatchProposalStatus(
  status: PrismaPatchProposalStatus,
): PatchProposalStatus {
  switch (status) {
    case 'PREVIEW':
      return 'preview';
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'STALE':
      return 'stale';
  }
}

export function toPrismaPatchProposalStatus(
  status: PatchProposalStatus,
): PrismaPatchProposalStatus {
  switch (status) {
    case 'preview':
      return 'PREVIEW';
    case 'approved':
      return 'APPROVED';
    case 'rejected':
      return 'REJECTED';
    case 'stale':
      return 'STALE';
  }
}

export function mapPrismaPatchVerificationStatus(
  status: PrismaPatchVerificationStatus,
): PatchVerificationStatus {
  switch (status) {
    case 'NOT_RUN':
      return 'not_run';
    case 'PASSED':
      return 'passed';
    case 'FAILED':
      return 'failed';
  }
}

export function mapPrismaMultiAgentStageName(
  stageName: PrismaMultiAgentStageName,
): MultiAgentStageName {
  switch (stageName) {
    case 'PLANNER':
      return 'planner';
    case 'RETRIEVER':
      return 'retriever';
    case 'ANALYST':
      return 'analyst';
    case 'REVIEWER':
      return 'reviewer';
  }
}

export function mapPrismaMultiAgentStageStatus(
  status: PrismaMultiAgentStageStatus,
): MultiAgentStageStatus {
  switch (status) {
    case 'COMPLETED':
      return 'completed';
    case 'SKIPPED':
      return 'skipped';
    case 'FAILED':
      return 'failed';
    case 'DOWNGRADED':
      return 'downgraded';
  }
}

function normalizeSummaryObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

export function toBugAnalysisStageTraceSummary(row: {
  id: string;
  workspaceId: string;
  bugReportId: string;
  indexingJobId: string | null;
  runId: string;
  stageOrder: number;
  stageName: PrismaMultiAgentStageName;
  status: PrismaMultiAgentStageStatus;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  inputSummary: unknown;
  outputSummary: unknown;
  validationWarnings: unknown;
  createdAt: Date;
}): BugAnalysisStageTraceSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    bugReportId: row.bugReportId,
    indexingJobId: row.indexingJobId,
    runId: row.runId,
    stageOrder: row.stageOrder,
    stageName: mapPrismaMultiAgentStageName(row.stageName),
    status: mapPrismaMultiAgentStageStatus(row.status),
    model: row.model,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    durationMs: row.durationMs,
    inputSummary: normalizeSummaryObject(row.inputSummary),
    outputSummary: normalizeSummaryObject(row.outputSummary),
    validationWarnings: normalizeStringArray(row.validationWarnings),
    createdAt: row.createdAt.toISOString(),
  };
}

interface OrderedTraceRunGroup {
  runId: string;
  latestMs: number;
  maxId: string;
  items: BugAnalysisStageTraceSummary[];
}

function groupAndOrderTraceRuns(
  traces: readonly BugAnalysisStageTraceSummary[],
): OrderedTraceRunGroup[] {
  if (traces.length === 0) {
    return [];
  }

  const byRun = new Map<string, OrderedTraceRunGroup>();
  for (const trace of traces) {
    const parsedMs = Date.parse(trace.createdAt);
    const createdMs = Number.isNaN(parsedMs) ? 0 : parsedMs;
    const existing = byRun.get(trace.runId);
    if (!existing) {
      byRun.set(trace.runId, {
        runId: trace.runId,
        latestMs: createdMs,
        maxId: trace.id,
        items: [trace],
      });
    } else {
      if (createdMs > existing.latestMs) {
        existing.latestMs = createdMs;
      }
      if (trace.id.localeCompare(existing.maxId) > 0) {
        existing.maxId = trace.id;
      }
      existing.items.push(trace);
    }
  }

  return Array.from(byRun.values())
    .sort((a, b) => {
      if (b.latestMs !== a.latestMs) {
        return b.latestMs - a.latestMs;
      }
      const idCmp = b.maxId.localeCompare(a.maxId);
      if (idCmp !== 0) {
        return idCmp;
      }
      return b.runId.localeCompare(a.runId);
    })
    .map((group) => ({
      ...group,
      items: group.items.sort((a, b) => a.stageOrder - b.stageOrder || a.id.localeCompare(b.id)),
    }));
}

export function orderLatestRunStageTraces(
  traces: readonly BugAnalysisStageTraceSummary[],
): BugAnalysisStageTraceSummary[] {
  const groups = groupAndOrderTraceRuns(traces);
  return groups[0]?.items ?? [];
}

export function orderStageTracesGroupedByRun(
  traces: readonly BugAnalysisStageTraceSummary[],
): BugAnalysisStageTraceSummary[] {
  return groupAndOrderTraceRuns(traces).flatMap((group) => group.items);
}

function normalizeObservedEvidence(raw: unknown): BugObservedEvidence[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed = bugObservedEvidenceSchema.array().safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function normalizeCitations(raw: unknown): CodeCitation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed = codeCitationSchema.array().safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function normalizeMetadata(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  return raw as Record<string, unknown>;
}

export function toBugReportSummary(row: {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  createdByUserId: string;
  title: string;
  description: string | null;
  stackTrace: string | null;
  logs: string | null;
  testFailureOutput: string | null;
  metadata: unknown;
  severity: PrismaBugSeverity;
  status: PrismaBugReportStatus;
  baseCommitSha: string | null;
  observedEvidence: unknown;
  suggestedNextStep: string | null;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  createdAt: Date;
  updatedAt: Date;
}): BugReportSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    createdByUserId: row.createdByUserId,
    title: row.title,
    description: row.description,
    stackTrace: row.stackTrace,
    logs: row.logs,
    testFailureOutput: row.testFailureOutput,
    metadata: normalizeMetadata(row.metadata),
    severity: mapPrismaBugSeverity(row.severity),
    status: mapPrismaBugReportStatus(row.status),
    baseCommitSha: row.baseCommitSha,
    observedEvidence: normalizeObservedEvidence(row.observedEvidence),
    suggestedNextStep: row.suggestedNextStep,
    insufficientContext: row.insufficientContext,
    staleContextWarning: row.staleContextWarning,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toBugFindingSummary(row: {
  id: string;
  bugReportId: string;
  workspaceId: string;
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: unknown;
  contradictingEvidence: unknown;
  verificationStep: string;
  citations: unknown;
  createdAt: Date;
}): BugFindingSummary {
  return {
    id: row.id,
    bugReportId: row.bugReportId,
    workspaceId: row.workspaceId,
    rank: row.rank,
    title: row.title,
    hypothesis: row.hypothesis,
    confidence: row.confidence,
    supportingEvidence: normalizeStringArray(row.supportingEvidence),
    contradictingEvidence: normalizeStringArray(row.contradictingEvidence),
    verificationStep: row.verificationStep,
    citations: normalizeCitations(row.citations),
    createdAt: row.createdAt.toISOString(),
  };
}

export function toPatchProposalSummary(row: {
  id: string;
  bugReportId: string;
  workspaceId: string;
  repositoryId: string;
  baseCommitSha: string;
  targetBranch: string;
  title: string;
  summary: string;
  unifiedDiff: string;
  affectedFiles: unknown;
  status: PrismaPatchProposalStatus;
  verificationStatus: PrismaPatchVerificationStatus;
  verificationNotes: string | null;
  reviewedByUserId: string | null;
  reviewedAt: Date | null;
  reviewComment: string | null;
  supersededById: string | null;
  createdAt: Date;
  updatedAt: Date;
}): PatchProposalSummary {
  return {
    id: row.id,
    bugReportId: row.bugReportId,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    baseCommitSha: row.baseCommitSha,
    targetBranch: row.targetBranch,
    title: row.title,
    summary: row.summary,
    unifiedDiff: row.unifiedDiff,
    affectedFiles: normalizeStringArray(row.affectedFiles),
    status: mapPrismaPatchProposalStatus(row.status),
    verificationStatus: mapPrismaPatchVerificationStatus(row.verificationStatus),
    verificationNotes: row.verificationNotes,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    reviewComment: row.reviewComment,
    supersededById: row.supersededById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Prisma repository for workspace-scoped Bug Reports, Bug Findings, and Patch Proposals.
 */
export class PrismaBugIntelligenceRepository implements BugIntelligenceRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async findRepositoryPolicyForWorkspace(
    workspaceId: string,
    repositoryId: string,
  ): Promise<BugRepositoryPolicyContext | null> {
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

  async createBugReport(input: CreateBugReportRecordInput): Promise<BugReportSummary> {
    const row = await this.getClient().bugReport.create({
      data: {
        workspaceId: input.workspaceId,
        repositoryId: input.repositoryId,
        createdByUserId: input.createdByUserId,
        title: input.title,
        description: input.description,
        stackTrace: input.stackTrace,
        logs: input.logs,
        testFailureOutput: input.testFailureOutput,
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        severity: toPrismaBugSeverity(input.severity),
        status: 'OPEN',
        baseCommitSha: input.baseCommitSha,
        observedEvidence: [] as unknown as Prisma.InputJsonValue,
        insufficientContext: false,
      },
    });

    return toBugReportSummary(row);
  }

  async listBugReports(
    workspaceId: string,
    query: ListBugReportsQuery,
  ): Promise<{ items: BugReportSummary[]; total: number }> {
    const prisma = this.getClient();
    const where: Prisma.BugReportWhereInput = {
      workspaceId,
      ...(query.status ? { status: toPrismaBugReportStatus(query.status) } : {}),
      ...(query.severity ? { severity: toPrismaBugSeverity(query.severity) } : {}),
      ...(query.repositoryId ? { repositoryId: query.repositoryId } : {}),
    };

    const [total, rows] = await prisma.$transaction([
      prisma.bugReport.count({ where }),
      prisma.bugReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: query.limit,
      }),
    ]);

    return {
      items: rows.map(toBugReportSummary),
      total,
    };
  }

  async getBugReportById(workspaceId: string, reportId: string): Promise<BugReportSummary | null> {
    const row = await this.getClient().bugReport.findFirst({
      where: { id: reportId, workspaceId },
    });
    return row ? toBugReportSummary(row) : null;
  }

  async getBugReportDetail(workspaceId: string, reportId: string): Promise<BugReportDetail | null> {
    const prisma = this.getClient();
    const row = await prisma.bugReport.findFirst({
      where: { id: reportId, workspaceId },
      include: {
        findings: {
          where: { workspaceId },
          orderBy: { rank: 'asc' },
        },
        patchProposals: {
          where: { workspaceId },
          orderBy: { createdAt: 'desc' },
        },
        indexingJobs: {
          where: { workspaceId, bugReportId: reportId },
          orderBy: { queuedAt: 'desc' },
          take: 1,
        },
        stageTraces: {
          where: { workspaceId },
          orderBy: [{ createdAt: 'desc' }, { runId: 'desc' }, { stageOrder: 'asc' }],
          take: 40,
        },
      },
    });

    if (!row) {
      return null;
    }

    const latestJobRow = row.indexingJobs[0] ?? null;
    const mappedTraces = Array.isArray(row.stageTraces)
      ? row.stageTraces.map(toBugAnalysisStageTraceSummary)
      : [];

    return {
      report: toBugReportSummary(row),
      findings: row.findings.map(toBugFindingSummary),
      patchProposals: row.patchProposals.map(toPatchProposalSummary),
      latestJob: latestJobRow ? toIndexingJobSummary(latestJobRow) : null,
      stageTraces: orderLatestRunStageTraces(mappedTraces),
    };
  }

  async listBugReportTraces(
    workspaceId: string,
    reportId: string,
  ): Promise<BugAnalysisStageTraceSummary[] | null> {
    const prisma = this.getClient();
    const report = await prisma.bugReport.findFirst({
      where: { id: reportId, workspaceId },
      select: { id: true },
    });
    if (!report) {
      return null;
    }

    const rows = await prisma.bugAnalysisStageTrace.findMany({
      where: { workspaceId, bugReportId: reportId },
      orderBy: [{ createdAt: 'desc' }, { runId: 'desc' }, { stageOrder: 'asc' }],
      take: 80,
    });

    return orderStageTracesGroupedByRun(rows.map(toBugAnalysisStageTraceSummary));
  }

  async findActiveAiAnalysisJob(
    workspaceId: string,
    bugReportId: string,
  ): Promise<IndexingJobSummary | null> {
    const row = await this.getClient().indexingJob.findFirst({
      where: {
        workspaceId,
        bugReportId,
        jobType: 'AI_ANALYSIS',
        status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] },
      },
      orderBy: { queuedAt: 'desc' },
    });
    return row ? toIndexingJobSummary(row) : null;
  }

  async markBugReportAnalyzing(
    workspaceId: string,
    reportId: string,
  ): Promise<{ report: BugReportSummary; previousStatus: BugReportStatus } | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existing = await tx.bugReport.findFirst({
        where: { id: reportId, workspaceId },
      });
      if (!existing) {
        return null;
      }

      if (existing.status === 'ANALYZING') {
        throw new ConflictException('Bug report analysis is already in progress');
      }

      const previousStatus = mapPrismaBugReportStatus(existing.status);
      const updatedCount = await tx.bugReport.updateMany({
        where: { id: reportId, workspaceId, status: { not: 'ANALYZING' } },
        data: { status: 'ANALYZING' },
      });
      if (updatedCount.count === 0) {
        throw new ConflictException('Bug report analysis is already in progress');
      }

      const updated = await tx.bugReport.findFirst({
        where: { id: reportId, workspaceId },
      });
      if (!updated) {
        return null;
      }

      return {
        report: toBugReportSummary(updated),
        previousStatus,
      };
    });
  }

  async restoreBugReportStatus(
    workspaceId: string,
    reportId: string,
    status: BugReportStatus,
  ): Promise<void> {
    await this.getClient().bugReport.updateMany({
      where: { id: reportId, workspaceId, status: 'ANALYZING' },
      data: { status: toPrismaBugReportStatus(status) },
    });
  }

  async saveAnalysisResult(input: SaveBugAnalysisResultInput): Promise<BugReportDetail> {
    const prisma = this.getClient();

    return prisma.$transaction(async (tx) => {
      const existing = await tx.bugReport.findFirst({
        where: { id: input.bugReportId, workspaceId: input.workspaceId },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException('Bug report not found');
      }

      await tx.bugReport.updateMany({
        where: { id: input.bugReportId, workspaceId: input.workspaceId },
        data: {
          severity: toPrismaBugSeverity(input.severity),
          status: toPrismaBugReportStatus(input.status),
          baseCommitSha: input.baseCommitSha,
          observedEvidence: input.observedEvidence as unknown as Prisma.InputJsonValue,
          suggestedNextStep: input.suggestedNextStep,
          insufficientContext: input.insufficientContext,
          staleContextWarning: input.staleContextWarning,
        },
      });

      await tx.bugFinding.deleteMany({
        where: { bugReportId: input.bugReportId, workspaceId: input.workspaceId },
      });

      for (const finding of input.findings) {
        await tx.bugFinding.create({
          data: {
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
          },
        });
      }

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
        });

        if (input.supersedePatchId) {
          await tx.patchProposal.updateMany({
            where: {
              id: input.supersedePatchId,
              workspaceId: input.workspaceId,
              bugReportId: input.bugReportId,
            },
            data: {
              status: 'STALE',
              supersededById: createdPatch.id,
            },
          });
        }
      }

      const refreshed = await tx.bugReport.findFirst({
        where: { id: input.bugReportId, workspaceId: input.workspaceId },
        include: {
          findings: {
            where: { workspaceId: input.workspaceId },
            orderBy: { rank: 'asc' },
          },
          patchProposals: {
            where: { workspaceId: input.workspaceId },
            orderBy: { createdAt: 'desc' },
          },
          indexingJobs: {
            where: { workspaceId: input.workspaceId, bugReportId: input.bugReportId },
            orderBy: { queuedAt: 'desc' },
            take: 1,
          },
          stageTraces: {
            where: { workspaceId: input.workspaceId },
            orderBy: [{ createdAt: 'desc' }, { runId: 'desc' }, { stageOrder: 'asc' }],
            take: 40,
          },
        },
      });

      if (!refreshed) {
        throw new NotFoundException('Bug report not found');
      }

      const latestJobRow = refreshed.indexingJobs[0] ?? null;
      const mappedTraces = Array.isArray(refreshed.stageTraces)
        ? refreshed.stageTraces.map(toBugAnalysisStageTraceSummary)
        : [];

      return {
        report: toBugReportSummary(refreshed),
        findings: refreshed.findings.map(toBugFindingSummary),
        patchProposals: refreshed.patchProposals.map(toPatchProposalSummary),
        latestJob: latestJobRow ? toIndexingJobSummary(latestJobRow) : null,
        stageTraces: orderLatestRunStageTraces(mappedTraces),
      };
    });
  }

  async findPatchForWorkspace(
    workspaceId: string,
    patchId: string,
  ): Promise<PatchProposalWithRepoContext | null> {
    const row = await this.getClient().patchProposal.findFirst({
      where: { id: patchId, workspaceId },
      include: {
        repository: {
          include: {
            installation: {
              include: {
                integration: {
                  select: { status: true },
                },
              },
            },
          },
        },
      },
    });

    if (!row || row.repository.workspaceId !== workspaceId) {
      return null;
    }

    return {
      patch: toPatchProposalSummary(row),
      repository: {
        id: row.repository.id,
        workspaceId: row.repository.workspaceId,
        fullName: row.repository.fullName,
        defaultBranch: row.repository.defaultBranch,
        selected: row.repository.selected,
        lastKnownCommitSha: row.repository.lastKnownCommitSha,
        lastIndexedCommitSha: row.repository.lastIndexedCommitSha,
        installationStatus: row.repository.installation.status,
        integrationStatus: row.repository.installation.integration.status,
      },
    };
  }

  async approvePatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null> {
    const prisma = this.getClient();
    const updated = await prisma.patchProposal.updateMany({
      where: { id: input.patchId, workspaceId: input.workspaceId, status: 'PREVIEW' },
      data: {
        status: 'APPROVED',
        reviewedByUserId: input.actorUserId,
        reviewedAt: input.now,
        reviewComment: input.comment,
      },
    });
    if (updated.count === 0) {
      return null;
    }

    const refreshed = await prisma.patchProposal.findFirst({
      where: { id: input.patchId, workspaceId: input.workspaceId },
    });
    return refreshed ? toPatchProposalSummary(refreshed) : null;
  }

  async rejectPatch(input: PatchDecisionRecordInput): Promise<PatchProposalSummary | null> {
    const prisma = this.getClient();
    const updated = await prisma.patchProposal.updateMany({
      where: { id: input.patchId, workspaceId: input.workspaceId, status: 'PREVIEW' },
      data: {
        status: 'REJECTED',
        reviewedByUserId: input.actorUserId,
        reviewedAt: input.now,
        reviewComment: input.comment,
      },
    });
    if (updated.count === 0) {
      return null;
    }

    const refreshed = await prisma.patchProposal.findFirst({
      where: { id: input.patchId, workspaceId: input.workspaceId },
    });
    return refreshed ? toPatchProposalSummary(refreshed) : null;
  }

  async markPatchStale(workspaceId: string, patchId: string): Promise<PatchProposalSummary | null> {
    const prisma = this.getClient();
    const updated = await prisma.patchProposal.updateMany({
      where: { id: patchId, workspaceId, status: 'PREVIEW' },
      data: { status: 'STALE' },
    });
    if (updated.count === 0) {
      return null;
    }

    const refreshed = await prisma.patchProposal.findFirst({
      where: { id: patchId, workspaceId },
    });
    return refreshed ? toPatchProposalSummary(refreshed) : null;
  }

  async markPatchStaleAndStartRegeneration(
    workspaceId: string,
    patchId: string,
  ): Promise<{
    patch: PatchProposalSummary;
    previousPatchStatus: PatchProposalStatus;
    previousReportStatus: BugReportStatus;
  } | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const existingPatch = await tx.patchProposal.findFirst({
        where: { id: patchId, workspaceId },
      });
      if (!existingPatch) {
        return null;
      }

      const existingReport = await tx.bugReport.findFirst({
        where: { id: existingPatch.bugReportId, workspaceId },
        select: { id: true, status: true },
      });
      if (!existingReport) {
        return null;
      }

      if (existingReport.status === 'ANALYZING') {
        throw new ConflictException('Bug report analysis is already in progress');
      }

      const updatedReport = await tx.bugReport.updateMany({
        where: { id: existingReport.id, workspaceId, status: { not: 'ANALYZING' } },
        data: { status: 'ANALYZING' },
      });
      if (updatedReport.count === 0) {
        throw new ConflictException('Bug report analysis is already in progress');
      }

      const previousPatchStatus = mapPrismaPatchProposalStatus(existingPatch.status);
      const previousReportStatus = mapPrismaBugReportStatus(existingReport.status);

      await tx.patchProposal.updateMany({
        where: { id: patchId, workspaceId },
        data: { status: 'STALE' },
      });

      const refreshedPatch = await tx.patchProposal.findFirst({
        where: { id: patchId, workspaceId },
      });
      if (!refreshedPatch) {
        return null;
      }

      return {
        patch: toPatchProposalSummary(refreshedPatch),
        previousPatchStatus,
        previousReportStatus,
      };
    });
  }

  async revertPatchRegenerationStart(
    workspaceId: string,
    patchId: string,
    previousPatchStatus: PatchProposalStatus,
    bugReportId: string,
    previousReportStatus: BugReportStatus,
  ): Promise<void> {
    const prisma = this.getClient();
    await prisma.$transaction(async (tx) => {
      await tx.patchProposal.updateMany({
        where: { id: patchId, workspaceId, status: 'STALE' },
        data: { status: toPrismaPatchProposalStatus(previousPatchStatus) },
      });
      await tx.bugReport.updateMany({
        where: { id: bugReportId, workspaceId, status: 'ANALYZING' },
        data: { status: toPrismaBugReportStatus(previousReportStatus) },
      });
    });
  }
}
