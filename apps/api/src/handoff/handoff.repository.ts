import { ServiceUnavailableException } from '@nestjs/common';
import {
  bugObservedEvidenceSchema,
  codeCitationSchema,
  type ListHandoffBundlesQuery,
} from '@atlas/contracts';
import {
  type BugReportStatus as PrismaBugReportStatus,
  type BugSeverity as PrismaBugSeverity,
  type GithubInstallationStatus,
  type HandoffBundleStatus as PrismaHandoffBundleStatus,
  type IntegrationStatus,
  normalizeStringArray,
  type PatchProposalStatus as PrismaPatchProposalStatus,
  type PatchVerificationStatus as PrismaPatchVerificationStatus,
  type Prisma,
  PrismaClient,
} from '@atlas/database';
import type {
  AntigravityHandoffBugContext,
  AntigravityHandoffBundle,
  AntigravityHandoffHypothesis,
  BugObservedEvidence,
  CodeCitation,
  HandoffBundleDetail,
  HandoffBundleStatus,
  HandoffBundleSummary,
  HandoffImportReviewSummary,
  PatchProposalStatus,
  PatchVerificationStatus,
} from '@atlas/shared-types';
import {
  mapPrismaBugReportStatus,
  mapPrismaBugSeverity,
  mapPrismaPatchProposalStatus,
  mapPrismaPatchVerificationStatus,
} from '../bug-intelligence/bug-intelligence.repository';

export const HANDOFF_REPOSITORY_PORT = Symbol('HANDOFF_REPOSITORY_PORT');

export interface HandoffRepositoryPolicyContext {
  id: string;
  workspaceId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  installationStatus: GithubInstallationStatus;
  integrationStatus: IntegrationStatus;
}

export interface HandoffProjectSummary {
  id: string;
  name: string;
  slug: string;
}

export interface HandoffBugReportRecord {
  repositoryId: string | null;
  bugContext: AntigravityHandoffBugContext;
}

export interface HandoffDriveDocumentRecord {
  id: string;
  name: string;
  mimeType: string;
  sourceTag: 'document';
  selected: boolean;
  integrationStatus: IntegrationStatus;
  extractedTextPreview: string | null;
  chunkContents: string[];
}

export interface CreateHandoffBundleRecordInput {
  workspaceId: string;
  projectId: string | null;
  repositoryId: string;
  bugReportId: string | null;
  createdByUserId: string;
  bundleVersion: '1.0';
  taskId: string;
  title: string;
  objective: string;
  branch: string;
  baseCommitSha: string;
  bundleJson: AntigravityHandoffBundle;
  bundleMarkdown: string;
  constraints: string[];
}

export interface BundleWithRepoContext {
  bundle: HandoffBundleSummary;
  repository: HandoffRepositoryPolicyContext;
}

export interface CreateHandoffImportReviewRecordInput {
  handoffBundleId: string;
  workspaceId: string;
  repositoryId: string;
  importedByUserId: string;
  reportedBaseCommitSha: string;
  currentRepoCommitSha: string | null;
  isStaleCommit: boolean;
  summary: string;
  reportNotes: string | null;
  unifiedDiff: string;
  affectedFiles: string[];
  status: PatchProposalStatus;
  bundleStatus: HandoffBundleStatus;
  verificationStatus: PatchVerificationStatus;
  importerReportedVerification: PatchVerificationStatus;
  verificationNotes: string | null;
}

export interface ImportReviewWithRepoContext {
  review: HandoffImportReviewSummary;
  repository: HandoffRepositoryPolicyContext;
  bundleStatus: HandoffBundleStatus;
}

export interface TransitionImportReviewStatusInput {
  workspaceId: string;
  importId: string;
  targetReviewStatus: PatchProposalStatus;
  targetBundleStatus: HandoffBundleStatus;
  actorUserId?: string;
  reviewedAt?: Date;
  reviewComment?: string | null;
}

export interface HandoffRepositoryPort {
  findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<HandoffRepositoryPolicyContext | null>;

  findProjectForWorkspace(
    workspaceId: string,
    projectId: string,
  ): Promise<HandoffProjectSummary | null>;

  findBugReportContextForWorkspace(
    workspaceId: string,
    bugReportId: string,
  ): Promise<HandoffBugReportRecord | null>;

  findDriveDocumentsForWorkspace(
    workspaceId: string,
    driveItemIds: readonly string[],
  ): Promise<HandoffDriveDocumentRecord[]>;

  createHandoffBundle(input: CreateHandoffBundleRecordInput): Promise<HandoffBundleDetail>;

  listHandoffBundles(
    workspaceId: string,
    query: ListHandoffBundlesQuery,
  ): Promise<{ items: HandoffBundleSummary[]; total: number }>;

  getHandoffBundleDetail(
    workspaceId: string,
    bundleId: string,
  ): Promise<HandoffBundleDetail | null>;

  findBundleForImport(workspaceId: string, bundleId: string): Promise<BundleWithRepoContext | null>;

  createHandoffImportReview(
    input: CreateHandoffImportReviewRecordInput,
  ): Promise<HandoffImportReviewSummary>;

  findImportReviewWithRepoContext(
    workspaceId: string,
    importId: string,
  ): Promise<ImportReviewWithRepoContext | null>;

  transitionImportReviewStatus(
    input: TransitionImportReviewStatusInput,
  ): Promise<HandoffImportReviewSummary | null>;

  countActiveNonViewerMembers(workspaceId: string): Promise<number>;
}

export function mapPrismaHandoffBundleStatus(
  status: PrismaHandoffBundleStatus,
): HandoffBundleStatus {
  switch (status) {
    case 'EXPORTED':
      return 'exported';
    case 'IMPORTED':
      return 'imported';
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'STALE':
      return 'stale';
  }
}

export function toPrismaHandoffBundleStatus(
  status: HandoffBundleStatus,
): PrismaHandoffBundleStatus {
  switch (status) {
    case 'exported':
      return 'EXPORTED';
    case 'imported':
      return 'IMPORTED';
    case 'approved':
      return 'APPROVED';
    case 'rejected':
      return 'REJECTED';
    case 'stale':
      return 'STALE';
  }
}

function toPrismaPatchProposalStatus(status: PatchProposalStatus): PrismaPatchProposalStatus {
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

function toPrismaPatchVerificationStatus(
  status: PatchVerificationStatus,
): PrismaPatchVerificationStatus {
  switch (status) {
    case 'not_run':
      return 'NOT_RUN';
    case 'passed':
      return 'PASSED';
    case 'failed':
      return 'FAILED';
  }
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

export function toHandoffBundleSummary(row: {
  id: string;
  workspaceId: string;
  projectId: string | null;
  repositoryId: string;
  bugReportId: string | null;
  createdByUserId: string;
  bundleVersion: string;
  taskId: string;
  title: string;
  objective: string;
  branch: string;
  baseCommitSha: string;
  constraints: unknown;
  status: PrismaHandoffBundleStatus;
  createdAt: Date;
  updatedAt: Date;
}): HandoffBundleSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    repositoryId: row.repositoryId,
    bugReportId: row.bugReportId,
    createdByUserId: row.createdByUserId,
    bundleVersion: row.bundleVersion,
    taskId: row.taskId,
    title: row.title,
    objective: row.objective,
    branch: row.branch,
    baseCommitSha: row.baseCommitSha,
    constraints: normalizeStringArray(row.constraints),
    status: mapPrismaHandoffBundleStatus(row.status),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toHandoffImportReviewSummary(row: {
  id: string;
  handoffBundleId: string;
  workspaceId: string;
  repositoryId: string;
  importedByUserId: string;
  reportedBaseCommitSha: string;
  currentRepoCommitSha: string | null;
  isStaleCommit: boolean;
  summary: string;
  reportNotes: string | null;
  unifiedDiff: string;
  affectedFiles: unknown;
  status: PrismaPatchProposalStatus;
  verificationStatus: PrismaPatchVerificationStatus;
  importerReportedVerification: PrismaPatchVerificationStatus;
  verificationNotes: string | null;
  reviewedByUserId: string | null;
  reviewedAt: Date | null;
  reviewComment: string | null;
  createdAt: Date;
  updatedAt: Date;
}): HandoffImportReviewSummary {
  return {
    id: row.id,
    handoffBundleId: row.handoffBundleId,
    workspaceId: row.workspaceId,
    repositoryId: row.repositoryId,
    importedByUserId: row.importedByUserId,
    reportedBaseCommitSha: row.reportedBaseCommitSha,
    currentRepoCommitSha: row.currentRepoCommitSha,
    isStaleCommit: row.isStaleCommit,
    summary: row.summary,
    reportNotes: row.reportNotes,
    unifiedDiff: row.unifiedDiff,
    affectedFiles: normalizeStringArray(row.affectedFiles),
    status: mapPrismaPatchProposalStatus(row.status),
    verificationStatus: mapPrismaPatchVerificationStatus(row.verificationStatus),
    importerReportedVerification: mapPrismaPatchVerificationStatus(
      row.importerReportedVerification,
    ),
    verificationNotes: row.verificationNotes,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    reviewComment: row.reviewComment,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRepositoryPolicyContext(row: {
  id: string;
  workspaceId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  selected: boolean;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  installation: {
    status: GithubInstallationStatus;
    integration: { status: IntegrationStatus };
  };
}): HandoffRepositoryPolicyContext {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    owner: row.owner,
    name: row.name,
    fullName: row.fullName,
    defaultBranch: row.defaultBranch,
    selected: row.selected,
    lastKnownCommitSha: row.lastKnownCommitSha,
    lastIndexedCommitSha: row.lastIndexedCommitSha,
    installationStatus: row.installation.status,
    integrationStatus: row.installation.integration.status,
  };
}

/**
 * Prisma repository for workspace-scoped Antigravity handoff bundles and import reviews.
 * Every query and state transition is strictly scoped by `workspaceId`.
 */
export class PrismaHandoffRepository implements HandoffRepositoryPort {
  constructor(private readonly prisma?: PrismaClient) {}

  private getClient(): PrismaClient {
    if (!this.prisma) {
      throw new ServiceUnavailableException('Database is not configured');
    }
    return this.prisma;
  }

  async findRepositoryContext(
    workspaceId: string,
    repositoryId: string,
  ): Promise<HandoffRepositoryPolicyContext | null> {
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
    return row ? toRepositoryPolicyContext(row) : null;
  }

  async findProjectForWorkspace(
    workspaceId: string,
    projectId: string,
  ): Promise<HandoffProjectSummary | null> {
    const row = await this.getClient().project.findFirst({
      where: { id: projectId, workspaceId },
      select: { id: true, name: true, slug: true },
    });
    return row ?? null;
  }

  async findBugReportContextForWorkspace(
    workspaceId: string,
    bugReportId: string,
  ): Promise<HandoffBugReportRecord | null> {
    const row = await this.getClient().bugReport.findFirst({
      where: { id: bugReportId, workspaceId },
      include: {
        findings: {
          where: { workspaceId },
          orderBy: { rank: 'asc' },
        },
      },
    });

    if (!row) {
      return null;
    }

    const hypotheses: AntigravityHandoffHypothesis[] = row.findings.map((finding) => ({
      rank: finding.rank,
      title: finding.title,
      hypothesis: finding.hypothesis,
      confidence: finding.confidence,
      supportingEvidence: normalizeStringArray(finding.supportingEvidence),
      contradictingEvidence: normalizeStringArray(finding.contradictingEvidence),
      verificationStep: finding.verificationStep,
      citations: normalizeCitations(finding.citations),
    }));

    return {
      repositoryId: row.repositoryId,
      bugContext: {
        bugReportId: row.id,
        title: row.title,
        severity: mapPrismaBugSeverity(row.severity as PrismaBugSeverity),
        status: mapPrismaBugReportStatus(row.status as PrismaBugReportStatus),
        baseCommitSha: row.baseCommitSha,
        insufficientContext: row.insufficientContext,
        staleContextWarning: row.staleContextWarning,
        observedEvidence: normalizeObservedEvidence(row.observedEvidence),
        hypotheses,
        suggestedNextStep: row.suggestedNextStep,
      },
    };
  }

  async findDriveDocumentsForWorkspace(
    workspaceId: string,
    driveItemIds: readonly string[],
  ): Promise<HandoffDriveDocumentRecord[]> {
    if (driveItemIds.length === 0) {
      return [];
    }

    const rows = await this.getClient().driveItem.findMany({
      where: {
        workspaceId,
        id: { in: [...driveItemIds] },
        integration: {
          workspaceId,
          provider: 'GOOGLE_DRIVE',
        },
      },
      include: {
        integration: {
          select: { provider: true, status: true },
        },
        chunks: {
          where: { workspaceId },
          orderBy: { chunkIndex: 'asc' },
          take: 5,
          select: { content: true },
        },
      },
    });

    return rows
      .filter((row) => row.integration.provider === 'GOOGLE_DRIVE')
      .map((row) => ({
        id: row.id,
        name: row.name,
        mimeType: row.mimeType,
        sourceTag: 'document' as const,
        selected: row.selected,
        integrationStatus: row.integration.status,
        extractedTextPreview: row.extractedTextPreview,
        chunkContents: row.chunks.map((chunk) => chunk.content),
      }));
  }

  async createHandoffBundle(input: CreateHandoffBundleRecordInput): Promise<HandoffBundleDetail> {
    const row = await this.getClient().handoffBundle.create({
      data: {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        repositoryId: input.repositoryId,
        bugReportId: input.bugReportId,
        createdByUserId: input.createdByUserId,
        bundleVersion: input.bundleVersion,
        taskId: input.taskId,
        title: input.title,
        objective: input.objective,
        branch: input.branch,
        baseCommitSha: input.baseCommitSha,
        bundleJson: input.bundleJson as unknown as Prisma.InputJsonValue,
        bundleMarkdown: input.bundleMarkdown,
        constraints: input.constraints,
        status: 'EXPORTED',
      },
    });

    return {
      bundle: toHandoffBundleSummary(row),
      bundleJson: row.bundleJson as unknown as AntigravityHandoffBundle,
      bundleMarkdown: row.bundleMarkdown,
      importReviews: [],
    };
  }

  async listHandoffBundles(
    workspaceId: string,
    query: ListHandoffBundlesQuery,
  ): Promise<{ items: HandoffBundleSummary[]; total: number }> {
    const prisma = this.getClient();
    const where: Prisma.HandoffBundleWhereInput = {
      workspaceId,
      ...(query.repositoryId ? { repositoryId: query.repositoryId } : {}),
      ...(query.status ? { status: toPrismaHandoffBundleStatus(query.status) } : {}),
    };

    const [total, rows] = await prisma.$transaction([
      prisma.handoffBundle.count({ where }),
      prisma.handoffBundle.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: query.limit,
      }),
    ]);

    return {
      items: rows.map(toHandoffBundleSummary),
      total,
    };
  }

  async getHandoffBundleDetail(
    workspaceId: string,
    bundleId: string,
  ): Promise<HandoffBundleDetail | null> {
    const row = await this.getClient().handoffBundle.findFirst({
      where: { id: bundleId, workspaceId },
      include: {
        importReviews: {
          where: { workspaceId },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!row) {
      return null;
    }

    return {
      bundle: toHandoffBundleSummary(row),
      bundleJson: row.bundleJson as unknown as AntigravityHandoffBundle,
      bundleMarkdown: row.bundleMarkdown,
      importReviews: row.importReviews.map(toHandoffImportReviewSummary),
    };
  }

  async findBundleForImport(
    workspaceId: string,
    bundleId: string,
  ): Promise<BundleWithRepoContext | null> {
    const row = await this.getClient().handoffBundle.findFirst({
      where: { id: bundleId, workspaceId },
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
      bundle: toHandoffBundleSummary(row),
      repository: toRepositoryPolicyContext(row.repository),
    };
  }

  async createHandoffImportReview(
    input: CreateHandoffImportReviewRecordInput,
  ): Promise<HandoffImportReviewSummary> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const created = await tx.handoffImportReview.create({
        data: {
          handoffBundleId: input.handoffBundleId,
          workspaceId: input.workspaceId,
          repositoryId: input.repositoryId,
          importedByUserId: input.importedByUserId,
          reportedBaseCommitSha: input.reportedBaseCommitSha,
          currentRepoCommitSha: input.currentRepoCommitSha,
          isStaleCommit: input.isStaleCommit,
          summary: input.summary,
          reportNotes: input.reportNotes,
          unifiedDiff: input.unifiedDiff,
          affectedFiles: input.affectedFiles,
          status: toPrismaPatchProposalStatus(input.status),
          verificationStatus: toPrismaPatchVerificationStatus(input.verificationStatus),
          importerReportedVerification: toPrismaPatchVerificationStatus(
            input.importerReportedVerification,
          ),
          verificationNotes: input.verificationNotes,
        },
      });

      await tx.handoffBundle.updateMany({
        where: { id: input.handoffBundleId, workspaceId: input.workspaceId },
        data: { status: toPrismaHandoffBundleStatus(input.bundleStatus) },
      });

      return toHandoffImportReviewSummary(created);
    });
  }

  async findImportReviewWithRepoContext(
    workspaceId: string,
    importId: string,
  ): Promise<ImportReviewWithRepoContext | null> {
    const row = await this.getClient().handoffImportReview.findFirst({
      where: { id: importId, workspaceId },
      include: {
        handoffBundle: {
          select: { id: true, workspaceId: true, status: true },
        },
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

    if (
      !row ||
      row.repository.workspaceId !== workspaceId ||
      row.handoffBundle.workspaceId !== workspaceId
    ) {
      return null;
    }

    return {
      review: toHandoffImportReviewSummary(row),
      repository: toRepositoryPolicyContext(row.repository),
      bundleStatus: mapPrismaHandoffBundleStatus(row.handoffBundle.status),
    };
  }

  async transitionImportReviewStatus(
    input: TransitionImportReviewStatusInput,
  ): Promise<HandoffImportReviewSummary | null> {
    const prisma = this.getClient();
    return prisma.$transaction(async (tx) => {
      const updated = await tx.handoffImportReview.updateMany({
        where: {
          id: input.importId,
          workspaceId: input.workspaceId,
          status: 'PREVIEW',
        },
        data: {
          status: toPrismaPatchProposalStatus(input.targetReviewStatus),
          ...(input.actorUserId !== undefined ? { reviewedByUserId: input.actorUserId } : {}),
          ...(input.reviewedAt !== undefined ? { reviewedAt: input.reviewedAt } : {}),
          ...(input.reviewComment !== undefined ? { reviewComment: input.reviewComment } : {}),
        },
      });

      if (updated.count === 0) {
        return null;
      }

      const refreshed = await tx.handoffImportReview.findFirst({
        where: { id: input.importId, workspaceId: input.workspaceId },
      });
      if (!refreshed) {
        return null;
      }

      await tx.handoffBundle.updateMany({
        where: { id: refreshed.handoffBundleId, workspaceId: input.workspaceId },
        data: { status: toPrismaHandoffBundleStatus(input.targetBundleStatus) },
      });

      return toHandoffImportReviewSummary(refreshed);
    });
  }

  async countActiveNonViewerMembers(workspaceId: string): Promise<number> {
    return this.getClient().workspaceMember.count({
      where: {
        workspaceId,
        role: { not: 'VIEWER' },
      },
    });
  }
}
