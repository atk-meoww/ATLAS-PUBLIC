'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  exportHandoffBundleSchema,
  handoffReviewDecisionSchema,
  importHandoffResultSchema,
} from '@atlas/contracts';
import type {
  AuthSessionInfo,
  BugObservedEvidenceKind,
  BugReportSummary,
  CodeCitation,
  DriveItemSummary,
  GithubRepositorySummary,
  HandoffBundleDetail,
  HandoffBundleStatus,
  HandoffBundleSummary,
  HandoffImportReviewSummary,
  PatchProposalStatus,
  PatchVerificationStatus,
  ProjectSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AppShell,
  Badge,
  Button,
  CodeBlock,
  DataList,
  DataListItem,
  FormField,
  FormFieldGroup,
  PageHeader,
  SectionCard,
  StateNotice,
  buttonClassName,
  checkboxLabelClassName,
  inputClassName,
  selectClassName,
  textareaClassName,
  uiStyles,
  type BadgeVariant,
} from '../../../../components';
import { createWorkspaceClient, getApiErrorInfo } from '../../../../lib/workspace-client';

const BUNDLE_STATUS_FILTERS: Array<{ value: '' | HandoffBundleStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'exported', label: 'Exported' },
  { value: 'imported', label: 'Imported' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'stale', label: 'Stale' },
];

const VERIFICATION_STATUS_OPTIONS: Array<{ value: PatchVerificationStatus; label: string }> = [
  { value: 'not_run', label: 'Not run' },
  { value: 'passed', label: 'Passed' },
  { value: 'failed', label: 'Failed' },
];

const MAX_DRIVE_DOCS_IN_BUNDLE = 10;

function canMutateHandoff(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.slice(0, 7);
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function formatCitationLabel(citation: CodeCitation): string {
  return `${citation.repository}@${citation.branch} (${shortSha(citation.commitSha)}) ${citation.filePath}:${citation.startLine}-${citation.endLine}`;
}

function getBundleStatusBadgeVariant(status: HandoffBundleStatus): BadgeVariant {
  if (status === 'approved') return 'ok';
  if (status === 'stale') return 'warn';
  if (status === 'rejected') return 'error';
  return 'accent';
}

function getReviewStatusBadgeVariant(status: PatchProposalStatus): BadgeVariant {
  if (status === 'approved') return 'ok';
  if (status === 'stale') return 'warn';
  if (status === 'rejected') return 'error';
  return 'accent';
}

function getVerificationBadgeVariant(status: PatchVerificationStatus): BadgeVariant {
  if (status === 'passed') return 'ok';
  if (status === 'failed') return 'error';
  return 'warn';
}

function getVerificationLabel(status: PatchVerificationStatus): string {
  if (status === 'not_run') return 'NOT RUN';
  return status.toUpperCase();
}

function getEvidenceKindLabel(kind: BugObservedEvidenceKind): string {
  if (kind === 'stack_frame') return 'STACK FRAME';
  if (kind === 'test_output') return 'TEST OUTPUT';
  if (kind === 'code_excerpt') return 'CODE EXCERPT';
  return 'LOG';
}

function parseReportedFilesInput(raw: string): string[] | undefined {
  const entries = raw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return undefined;
  return Array.from(new Set(entries));
}

function triggerFileDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeDownloadBase(taskId: string): string {
  const cleaned = taskId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'atlas-handoff-bundle';
}

function WorkspaceHandoffContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedRepos, setSelectedRepos] = useState<GithubRepositorySummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [bugReports, setBugReports] = useState<BugReportSummary[]>([]);
  const [selectedDriveDocs, setSelectedDriveDocs] = useState<DriveItemSummary[]>([]);
  const [isContextLoading, setIsContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [driveContextWarning, setDriveContextWarning] = useState<string | null>(null);

  const [exportRepositoryId, setExportRepositoryId] = useState('');
  const [exportProjectId, setExportProjectId] = useState('');
  const [exportBugReportId, setExportBugReportId] = useState('');
  const [exportTaskId, setExportTaskId] = useState('');
  const [exportTitle, setExportTitle] = useState('');
  const [exportObjective, setExportObjective] = useState('');
  const [exportQuery, setExportQuery] = useState('');
  const [exportMaxSlices, setExportMaxSlices] = useState<number>(8);
  const [exportDriveItemIds, setExportDriveItemIds] = useState<string[]>([]);
  const [isExporting, setIsExporting] = useState(false);
  const [exportFormError, setExportFormError] = useState<string | null>(null);

  const [bundles, setBundles] = useState<HandoffBundleSummary[]>([]);
  const [bundlesTotal, setBundlesTotal] = useState(0);
  const [isBundlesLoading, setIsBundlesLoading] = useState(false);
  const [bundlesError, setBundlesError] = useState<string | null>(null);
  const [repoFilter, setRepoFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | HandoffBundleStatus>('');
  const bundlesRequestRef = useRef(0);

  const [selectedBundleId, setSelectedBundleId] = useState<string | null>(null);
  const [activeBundleDetail, setActiveBundleDetail] = useState<HandoffBundleDetail | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [isDownloadingMarkdown, setIsDownloadingMarkdown] = useState(false);
  const detailRequestRef = useRef(0);

  const [importBaseCommitSha, setImportBaseCommitSha] = useState('');
  const [importSummary, setImportSummary] = useState('');
  const [importReportNotes, setImportReportNotes] = useState('');
  const [importUnifiedDiff, setImportUnifiedDiff] = useState('');
  const [importReportedFilesRaw, setImportReportedFilesRaw] = useState('');
  const [importVerificationStatus, setImportVerificationStatus] =
    useState<PatchVerificationStatus>('not_run');
  const [importVerificationNotes, setImportVerificationNotes] = useState('');
  const [isImporting, setIsImporting] = useState(false);
  const [importFormError, setImportFormError] = useState<string | null>(null);

  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [mutatingImportId, setMutatingImportId] = useState<string | null>(null);
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});

  const userRole = workspace?.role ?? null;
  const canEdit = canMutateHandoff(userRole);

  const repoById = useMemo(
    () => new Map(selectedRepos.map((repo) => [repo.id, repo])),
    [selectedRepos],
  );

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadReferenceContext = useCallback(async () => {
    if (!workspaceId) return;
    setIsContextLoading(true);
    setContextError(null);
    setDriveContextWarning(null);

    try {
      const collectedRepos: GithubRepositorySummary[] = [];
      let currentPage = 1;
      let totalPages = 1;

      do {
        const pageResult = await client.listGithubRepositories(workspaceId, {
          page: currentPage,
          perPage: 100,
          selectedOnly: true,
        });
        for (const repo of pageResult.items) {
          if (repo.selected) {
            collectedRepos.push(repo);
          }
        }
        totalPages = pageResult.totalPages;
        currentPage += 1;
      } while (currentPage <= totalPages && currentPage <= 10);

      const [loadedProjects, loadedBugReports] = await Promise.all([
        client.listProjects(workspaceId),
        client.listBugReports(workspaceId, { limit: 50 }),
      ]);

      let loadedDocs: DriveItemSummary[] = [];
      try {
        const driveList = await client.listDriveItems(workspaceId, {
          page: 1,
          perPage: 50,
          selectedOnly: true,
        });
        loadedDocs = driveList.items.filter(
          (item) => item.selected && item.kind === 'FILE' && item.sourceTag === 'document',
        );
      } catch (driveError) {
        const driveInfo = getApiErrorInfo(
          driveError,
          'Could not load selected Google Drive documents.',
        );
        if (driveInfo.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setDriveContextWarning(driveInfo.message);
      }

      setSelectedRepos(collectedRepos);
      setProjects(loadedProjects);
      setBugReports(loadedBugReports.items);
      setSelectedDriveDocs(loadedDocs);

      setExportRepositoryId((current) => {
        if (current && collectedRepos.some((repo) => repo.id === current)) {
          return current;
        }
        return (
          collectedRepos.find((repo) => repo.lastIndexedCommitSha ?? repo.lastKnownCommitSha)?.id ??
          collectedRepos[0]?.id ??
          ''
        );
      });
      setExportProjectId((current) =>
        current && !loadedProjects.some((project) => project.id === current) ? '' : current,
      );
      setExportBugReportId((current) =>
        current && !loadedBugReports.items.some((report) => report.id === current) ? '' : current,
      );
      setExportDriveItemIds((current) =>
        current.filter((id) => loadedDocs.some((doc) => doc.id === id)),
      );
      setRepoFilter((current) =>
        current && !collectedRepos.some((repo) => repo.id === current) ? '' : current,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace repositories and context.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setContextError(info.message);
    } finally {
      setIsContextLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadBundles = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++bundlesRequestRef.current;
    setIsBundlesLoading(true);
    setBundlesError(null);

    try {
      const response = await client.listHandoffBundles(workspaceId, {
        repositoryId: repoFilter || undefined,
        status: statusFilter || undefined,
        limit: 50,
      });

      if (bundlesRequestRef.current !== requestId) return;
      setBundles(response.items);
      setBundlesTotal(response.total);
      setSelectedBundleId((current) => {
        if (current && response.items.some((item) => item.id === current)) {
          return current;
        }
        return response.items[0]?.id ?? null;
      });
    } catch (error) {
      if (bundlesRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load Antigravity handoff bundles.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setBundlesError(info.message);
    } finally {
      if (bundlesRequestRef.current === requestId) {
        setIsBundlesLoading(false);
      }
    }
  }, [client, handleUnauthenticated, repoFilter, statusFilter, workspaceId]);

  const loadBundleDetail = useCallback(
    async (bundleId: string) => {
      if (!workspaceId || !bundleId) return;
      const requestId = ++detailRequestRef.current;
      setIsDetailLoading(true);
      setDetailError(null);

      try {
        const detail = await client.getHandoffBundle(workspaceId, bundleId);
        if (detailRequestRef.current !== requestId) return;
        setActiveBundleDetail(detail);
        setImportBaseCommitSha(detail.bundle.baseCommitSha);
        setBundles((prev) =>
          prev.map((item) => (item.id === detail.bundle.id ? detail.bundle : item)),
        );
      } catch (error) {
        if (detailRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load handoff bundle details.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setDetailError(info.message);
      } finally {
        if (detailRequestRef.current === requestId) {
          setIsDetailLoading(false);
        }
      }
    },
    [client, handleUnauthenticated, workspaceId],
  );

  const loadOverview = useCallback(async () => {
    if (!workspaceId) {
      setPageError('Missing workspace identifier.');
      setIsInitialLoading(false);
      return;
    }

    setIsInitialLoading(true);
    setPageError(null);
    setIsUnauthenticated(false);

    try {
      const [me, workspaces] = await Promise.all([client.me(), client.listWorkspaces()]);
      setSession(me);

      const matched = workspaces.find((ws) => ws.id === workspaceId) ?? null;
      if (!matched) {
        setPageError('Workspace not found or you no longer have access to it.');
        setWorkspace(null);
        return;
      }

      setWorkspace(matched);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace session.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPageError(info.message);
    } finally {
      setIsInitialLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void loadReferenceContext();
  }, [workspace, isInitialLoading, loadReferenceContext]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void loadBundles();
  }, [workspace, isInitialLoading, loadBundles]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    if (!selectedBundleId) {
      detailRequestRef.current += 1;
      setActiveBundleDetail(null);
      setDetailError(null);
      return;
    }
    void loadBundleDetail(selectedBundleId);
  }, [workspace, isInitialLoading, selectedBundleId, loadBundleDetail]);

  function handleToggleDriveDoc(itemId: string) {
    setExportFormError(null);
    setExportDriveItemIds((prev) => {
      if (prev.includes(itemId)) {
        return prev.filter((id) => id !== itemId);
      }
      if (prev.length >= MAX_DRIVE_DOCS_IN_BUNDLE) {
        setExportFormError(
          `You can attach at most ${MAX_DRIVE_DOCS_IN_BUNDLE} Google Drive documents per bundle.`,
        );
        return prev;
      }
      return [...prev, itemId];
    });
  }

  async function handleExportBundle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setExportFormError(null);
    setActionError(null);
    setActionSuccess(null);

    const payload = {
      taskId: exportTaskId.trim() ? exportTaskId.trim() : undefined,
      projectId: exportProjectId || undefined,
      repositoryId: exportRepositoryId,
      bugReportId: exportBugReportId || undefined,
      title: exportTitle,
      objective: exportObjective,
      query: exportQuery.trim() ? exportQuery.trim() : undefined,
      driveItemIds: exportDriveItemIds.length > 0 ? exportDriveItemIds : undefined,
      maxFileSlices: exportMaxSlices,
    };

    const parsed = exportHandoffBundleSchema.safeParse(payload);
    if (!parsed.success) {
      setExportFormError(
        parsed.error.issues[0]?.message ?? 'Enter valid handoff bundle export parameters.',
      );
      return;
    }

    setIsExporting(true);
    try {
      const created = await client.exportHandoffBundle(workspaceId, parsed.data);
      setExportTaskId('');
      setExportTitle('');
      setExportObjective('');
      setExportQuery('');
      setExportDriveItemIds([]);

      setBundles((prev) => [
        created.bundle,
        ...prev.filter((item) => item.id !== created.bundle.id),
      ]);
      setBundlesTotal((prev) => prev + 1);
      setSelectedBundleId(created.bundle.id);
      setActiveBundleDetail(created);
      setImportBaseCommitSha(created.bundle.baseCommitSha);
      setActionSuccess(
        `Exported Antigravity handoff bundle ${created.bundle.taskId} at commit ${shortSha(created.bundle.baseCommitSha)}.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to export Antigravity handoff bundle.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setExportFormError(info.message);
    } finally {
      setIsExporting(false);
    }
  }

  async function handleCopyJson(detail: HandoffBundleDetail) {
    setActionError(null);
    try {
      const jsonText = JSON.stringify(detail.bundleJson, null, 2);
      await navigator.clipboard.writeText(jsonText);
      setActionSuccess(`Copied JSON handoff bundle (${detail.bundle.taskId}) to clipboard.`);
    } catch {
      setActionError('Unable to write JSON bundle to clipboard. Use Download JSON instead.');
    }
  }

  function handleDownloadJson(detail: HandoffBundleDetail) {
    const jsonText = JSON.stringify(detail.bundleJson, null, 2);
    triggerFileDownload(
      `${sanitizeDownloadBase(detail.bundle.taskId)}.json`,
      jsonText,
      'application/json;charset=utf-8',
    );
    setActionSuccess(`Downloaded JSON bundle for ${detail.bundle.taskId}.`);
  }

  async function handleCopyMarkdown(detail: HandoffBundleDetail) {
    setActionError(null);
    setIsDownloadingMarkdown(true);
    try {
      const markdown = await client.downloadHandoffBundleMarkdown(workspaceId, detail.bundle.id);
      await navigator.clipboard.writeText(markdown);
      setActionSuccess(`Copied Markdown handoff bundle (${detail.bundle.taskId}) to clipboard.`);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to fetch or copy Markdown handoff bundle.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setIsDownloadingMarkdown(false);
    }
  }

  async function handleDownloadMarkdown(detail: HandoffBundleDetail) {
    setActionError(null);
    setIsDownloadingMarkdown(true);
    try {
      const markdown = await client.downloadHandoffBundleMarkdown(workspaceId, detail.bundle.id);
      triggerFileDownload(
        `${sanitizeDownloadBase(detail.bundle.taskId)}.md`,
        markdown,
        'text/markdown;charset=utf-8',
      );
      setActionSuccess(`Downloaded Markdown bundle for ${detail.bundle.taskId}.`);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to download Markdown handoff bundle.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setIsDownloadingMarkdown(false);
    }
  }

  async function handleImportResult(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeBundleDetail) return;

    setImportFormError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsedFiles = parseReportedFilesInput(importReportedFilesRaw);
    const payload = {
      baseCommitSha: importBaseCommitSha,
      summary: importSummary,
      reportNotes: importReportNotes.trim() ? importReportNotes.trim() : undefined,
      unifiedDiff: importUnifiedDiff,
      reportedFiles: parsedFiles,
      verificationStatus: importVerificationStatus,
      verificationNotes: importVerificationNotes.trim()
        ? importVerificationNotes.trim()
        : undefined,
    };

    const parsed = importHandoffResultSchema.safeParse(payload);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const pathPrefix =
        firstIssue && firstIssue.path.length > 0 ? `${firstIssue.path.join('.')}: ` : '';
      setImportFormError(
        firstIssue ? `${pathPrefix}${firstIssue.message}` : 'Enter valid diff import details.',
      );
      return;
    }

    setIsImporting(true);
    try {
      const createdReview = await client.importHandoffResult(
        workspaceId,
        activeBundleDetail.bundle.id,
        parsed.data,
      );

      setImportSummary('');
      setImportReportNotes('');
      setImportUnifiedDiff('');
      setImportReportedFilesRaw('');
      setImportVerificationStatus('not_run');
      setImportVerificationNotes('');

      await loadBundleDetail(activeBundleDetail.bundle.id);
      setActionSuccess(
        createdReview.isStaleCommit
          ? `Imported diff as STALE (${shortSha(createdReview.reportedBaseCommitSha)} != repository commit ${shortSha(createdReview.currentRepoCommitSha)}). No diff was auto-applied.`
          : `Imported diff preview (${createdReview.affectedFiles.length} file(s)) for explicit human review. ATLAS never auto-applies diffs.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to import Antigravity diff result.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setImportFormError(info.message);
    } finally {
      setIsImporting(false);
    }
  }

  async function handleReviewDecision(
    review: HandoffImportReviewSummary,
    decision: 'approve' | 'reject',
  ) {
    setActionError(null);
    setActionSuccess(null);
    setReviewErrors((prev) => {
      const next = { ...prev };
      delete next[review.id];
      return next;
    });

    const parsed = handoffReviewDecisionSchema.safeParse({
      comment: reviewComments[review.id] ?? '',
    });
    if (!parsed.success) {
      setReviewErrors((prev) => ({
        ...prev,
        [review.id]: parsed.error.issues[0]?.message ?? 'Invalid review comment.',
      }));
      return;
    }

    setMutatingImportId(review.id);
    try {
      const updated =
        decision === 'approve'
          ? await client.approveHandoffImport(workspaceId, review.id, parsed.data)
          : await client.rejectHandoffImport(workspaceId, review.id, parsed.data);

      setReviewComments((prev) => ({ ...prev, [review.id]: '' }));
      await loadBundleDetail(review.handoffBundleId);
      setActionSuccess(
        decision === 'approve'
          ? `Approved imported diff review ${updated.id}. Remember: ATLAS never auto-applies diffs; apply or verify locally through explicit workflow.`
          : `Rejected imported diff review ${updated.id}.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, `Failed to ${decision} imported diff review.`);
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setReviewErrors((prev) => ({
        ...prev,
        [review.id]: info.message,
      }));
      if (info.status === 409) {
        await loadBundleDetail(review.handoffBundleId);
      }
    } finally {
      setMutatingImportId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Antigravity Context Handoff Bridge" />
        <StateNotice variant="loading" title="Loading Handoff Bridge">
          Loading workspace session, selected repositories, and handoff bundles...
        </StateNotice>
      </AppShell>
    );
  }

  if (isUnauthenticated) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Authentication Required" />
        <SectionCard title="Session Expired">
          <p className={uiStyles.mutedText}>
            Your session is missing or expired. Redirecting to the sign-in page...
          </p>
          <div className={uiStyles.row}>
            <Link className={buttonClassName({ variant: 'primary' })} href="/login">
              Go to Sign In
            </Link>
          </div>
        </SectionCard>
      </AppShell>
    );
  }

  if (pageError || !workspace) {
    return (
      <AppShell
        activeTopNav="workspaces"
        session={session}
        headerActions={
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
        }
      >
        <PageHeader title="Antigravity Context Handoff Bridge" />
        <StateNotice
          variant="error"
          title="Unable to Load Handoff Bridge"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Antigravity Handoff Bridge.'}
        </StateNotice>
      </AppShell>
    );
  }

  const activeBundle = activeBundleDetail?.bundle ?? null;
  const activeBundleJson = activeBundleDetail?.bundleJson ?? null;
  const activeBugContext = activeBundleJson?.bugReport ?? null;
  const activeImportReviews = activeBundleDetail?.importReviews ?? [];
  const selectedExportRepo = exportRepositoryId ? (repoById.get(exportRepositoryId) ?? null) : null;
  const exportRepoCommitSha =
    selectedExportRepo?.lastIndexedCommitSha ?? selectedExportRepo?.lastKnownCommitSha ?? null;

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={{ id: workspace.id, name: workspace.name, role: workspace.role }}
      activeSection="handoff"
      headerActions={
        <div className={uiStyles.row}>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => {
              void loadReferenceContext();
              void loadBundles();
              if (selectedBundleId) {
                void loadBundleDetail(selectedBundleId);
              }
            }}
            disabled={isContextLoading || isBundlesLoading || isDetailLoading}
          >
            Refresh
          </Button>
        </div>
      }
    >
      <PageHeader
        title="Antigravity Handoff"
        meta={`Workspace: ${workspace.name}`}
        description="Export grounded context bundles in Markdown/JSON and import returned diffs for explicit commit-checked review."
      />

      <StateNotice
        variant="info"
        title="Export / Import Bridge Only (No IDE Control API · Never Auto-Applied)"
      >
        <span>
          ATLAS packages grounded context solely from explicitly <code>selected</code> GitHub
          repositories and optional <code>selected</code> Google Drive documents (tagged{' '}
          <code>document</code>). Returned diffs are validated for path safety and commit SHA
          freshness, displayed as preview-only reviews, and never auto-applied.
        </span>
      </StateNotice>

      {actionSuccess && (
        <StateNotice
          variant="ok"
          live
          actions={
            <Button size="sm" onClick={() => setActionSuccess(null)}>
              Dismiss
            </Button>
          }
        >
          {actionSuccess}
        </StateNotice>
      )}

      {actionError && (
        <StateNotice
          variant="error"
          actions={
            <Button size="sm" onClick={() => setActionError(null)}>
              Dismiss
            </Button>
          }
        >
          {actionError}
        </StateNotice>
      )}

      <SectionCard
        title="Export Antigravity Context Bundle (JSON & Markdown)"
        description="Bundle task provenance, optional bug evidence/hypotheses, authorized GitHub file slices, and optional non-code Drive document references."
        actions={<Badge variant="accent">{selectedRepos.length} selected repos</Badge>}
      >
        {contextError && (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadReferenceContext()}>
                Retry
              </Button>
            }
          >
            {contextError}
          </StateNotice>
        )}

        {!isContextLoading && selectedRepos.length === 0 && (
          <StateNotice
            variant="warn"
            title="No Selected GitHub Repositories"
            actions={
              <Link
                className={buttonClassName({ variant: 'primary', size: 'sm' })}
                href={`/workspaces/${encodeURIComponent(workspaceId)}/github`}
              >
                Select Repositories
              </Link>
            }
          >
            No selected GitHub repositories found. Select and sync at least one repository before
            exporting a handoff bundle.
          </StateNotice>
        )}

        {!canEdit ? (
          <p className={uiStyles.mutedText}>
            Viewers have read-only access and cannot export new bundles, import diffs, or
            approve/reject reviews.
          </p>
        ) : (
          <form className={uiStyles.stack} onSubmit={handleExportBundle} noValidate>
            {exportFormError && <StateNotice variant="error">{exportFormError}</StateNotice>}

            <div className={uiStyles.gridTwo}>
              <FormField
                id="handoff-repo-select"
                label="Authorized GitHub Repository (Selected Only)"
                required
                error={
                  selectedExportRepo && !exportRepoCommitSha
                    ? 'This repository has no recorded commit SHA yet. Run a repository sync before exporting.'
                    : null
                }
              >
                <select
                  id="handoff-repo-select"
                  className={selectClassName()}
                  value={exportRepositoryId}
                  onChange={(event) => setExportRepositoryId(event.target.value)}
                  disabled={isExporting || isContextLoading || selectedRepos.length === 0}
                  required
                >
                  <option value="">Select a repository...</option>
                  {selectedRepos.map((repo) => {
                    const sha = repo.lastIndexedCommitSha ?? repo.lastKnownCommitSha;
                    return (
                      <option key={repo.id} value={repo.id}>
                        {repo.fullName} ({repo.defaultBranch}
                        {sha ? ` @ ${shortSha(sha)}` : ' — missing commit SHA, sync first'})
                      </option>
                    );
                  })}
                </select>
              </FormField>

              <FormField id="handoff-project-select" label="Project (optional)">
                <select
                  id="handoff-project-select"
                  className={selectClassName()}
                  value={exportProjectId}
                  onChange={(event) => setExportProjectId(event.target.value)}
                  disabled={isExporting || isContextLoading}
                >
                  <option value="">No project linked</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name} ({project.slug})
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="handoff-bug-select" label="Bug Report Context (optional)">
                <select
                  id="handoff-bug-select"
                  className={selectClassName()}
                  value={exportBugReportId}
                  onChange={(event) => setExportBugReportId(event.target.value)}
                  disabled={isExporting || isContextLoading}
                >
                  <option value="">None (retrieve slices from search query)</option>
                  {bugReports.map((report) => (
                    <option key={report.id} value={report.id}>
                      [{report.severity.toUpperCase()}] {report.title} ({report.status})
                    </option>
                  ))}
                </select>
              </FormField>
            </div>

            <div className={uiStyles.gridTwo}>
              <FormField id="handoff-title-input" label="Bundle Title" required>
                <input
                  id="handoff-title-input"
                  type="text"
                  className={inputClassName()}
                  value={exportTitle}
                  onChange={(event) => setExportTitle(event.target.value)}
                  placeholder="e.g. Fix SessionGuard null pointer on malformed cookie"
                  maxLength={200}
                  disabled={isExporting}
                  required
                />
              </FormField>

              <FormField id="handoff-task-id-input" label="Task ID (optional, auto-generated)">
                <input
                  id="handoff-task-id-input"
                  type="text"
                  className={inputClassName()}
                  value={exportTaskId}
                  onChange={(event) => setExportTaskId(event.target.value)}
                  placeholder="e.g. ATLAS-BUG-42"
                  maxLength={128}
                  disabled={isExporting}
                />
              </FormField>
            </div>

            <FormField id="handoff-objective-input" label="Objective" required>
              <textarea
                id="handoff-objective-input"
                className={textareaClassName()}
                rows={3}
                value={exportObjective}
                onChange={(event) => setExportObjective(event.target.value)}
                placeholder="Describe the exact change, constraints, and acceptance criteria for Antigravity..."
                maxLength={4000}
                disabled={isExporting}
                required
              />
            </FormField>

            <div className={uiStyles.gridTwo}>
              <FormField id="handoff-query-input" label="Slice Search Query (optional)">
                <input
                  id="handoff-query-input"
                  type="text"
                  className={inputClassName()}
                  value={exportQuery}
                  onChange={(event) => setExportQuery(event.target.value)}
                  placeholder="e.g. SessionGuard cookie validation"
                  maxLength={1000}
                  disabled={isExporting}
                />
              </FormField>

              <FormField id="handoff-max-slices-input" label="Max Code Slices (1–20)">
                <input
                  id="handoff-max-slices-input"
                  type="number"
                  className={inputClassName()}
                  min={1}
                  max={20}
                  value={exportMaxSlices}
                  onChange={(event) =>
                    setExportMaxSlices(Math.min(20, Math.max(1, Number(event.target.value) || 8)))
                  }
                  disabled={isExporting}
                />
              </FormField>
            </div>

            <FormFieldGroup
              legend={`Optional Google Drive Reference Documents (${exportDriveItemIds.length}/${MAX_DRIVE_DOCS_IN_BUNDLE})`}
              actions={<Badge variant="warn">DOCUMENT — Non-Code Only</Badge>}
              hint={driveContextWarning ?? undefined}
            >
              {selectedDriveDocs.length === 0 ? (
                <p className={uiStyles.mutedText}>
                  No selected Google Drive documents available. You can select documents in{' '}
                  <Link href={`/workspaces/${encodeURIComponent(workspaceId)}/drive`}>
                    Google Drive Docs
                  </Link>
                  .
                </p>
              ) : (
                <div className={uiStyles.stack}>
                  {selectedDriveDocs.map((doc) => {
                    const isChecked = exportDriveItemIds.includes(doc.id);
                    return (
                      <label key={doc.id} className={checkboxLabelClassName()}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => handleToggleDriveDoc(doc.id)}
                          disabled={isExporting}
                        />
                        <Badge variant="warn">DOCUMENT</Badge>
                        <span>{doc.name}</span>
                        <span className={uiStyles.metaText}>({doc.syncStatus})</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </FormFieldGroup>

            <div className={uiStyles.rowBetween}>
              <span className={uiStyles.mutedText}>
                Secrets are redacted server-side and untrusted code/document slices are delimited.
              </span>
              <Button
                type="submit"
                variant="primary"
                disabled={isExporting || selectedRepos.length === 0}
              >
                {isExporting ? 'Exporting Bundle...' : 'Export Handoff Bundle'}
              </Button>
            </div>
          </form>
        )}
      </SectionCard>

      <SectionCard
        title={`Handoff Bundles (${bundlesTotal})`}
        description="Inspect exported bundles, download JSON/Markdown for Antigravity, import returned diffs, and explicitly approve or reject previews."
      >
        <div className={uiStyles.gridTwo}>
          <FormField id="handoff-filter-repository" label="Repository">
            <select
              id="handoff-filter-repository"
              aria-label="Filter bundles by repository"
              className={selectClassName()}
              value={repoFilter}
              onChange={(event) => setRepoFilter(event.target.value)}
            >
              <option value="">All repositories</option>
              {selectedRepos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.fullName}
                </option>
              ))}
            </select>
          </FormField>

          <FormField id="handoff-filter-status" label="Status">
            <select
              id="handoff-filter-status"
              aria-label="Filter bundles by status"
              className={selectClassName()}
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as '' | HandoffBundleStatus)}
            >
              {BUNDLE_STATUS_FILTERS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </FormField>
        </div>

        {bundlesError && (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadBundles()}>
                Retry
              </Button>
            }
          >
            {bundlesError}
          </StateNotice>
        )}

        <div className={uiStyles.splitPane}>
          <aside aria-label="Handoff bundles list" className={uiStyles.stack}>
            {isBundlesLoading && bundles.length === 0 ? (
              <StateNotice variant="loading">Loading handoff bundles...</StateNotice>
            ) : bundles.length === 0 ? (
              <StateNotice variant="empty">
                No handoff bundles match the current filters. Export a context bundle above to
                begin.
              </StateNotice>
            ) : (
              <DataList ariaLabel="Handoff bundles" scrollable maxHeight={760}>
                {bundles.map((bundle) => {
                  const isSelected = selectedBundleId === bundle.id;
                  const scopedRepo = repoById.get(bundle.repositoryId);
                  return (
                    <DataListItem key={bundle.id} active={isSelected}>
                      <div className={uiStyles.rowBetween}>
                        <Badge variant={getBundleStatusBadgeVariant(bundle.status)}>
                          {bundle.status}
                        </Badge>
                        <code>{shortSha(bundle.baseCommitSha)}</code>
                      </div>
                      <strong>{bundle.title}</strong>
                      <span className={uiStyles.metaText}>
                        Task <code>{bundle.taskId}</code>
                      </span>
                      <span className={uiStyles.metaText}>
                        {scopedRepo ? scopedRepo.fullName : bundle.repositoryId} ({bundle.branch})
                      </span>
                      <span className={uiStyles.metaText}>
                        Updated {formatDateTime(bundle.updatedAt)}
                      </span>
                      <div className={uiStyles.row}>
                        <Button
                          size="sm"
                          variant={isSelected ? 'primary' : 'secondary'}
                          aria-pressed={isSelected}
                          onClick={() => setSelectedBundleId(bundle.id)}
                        >
                          {isSelected ? 'Selected' : 'Inspect Bundle'}
                        </Button>
                      </div>
                    </DataListItem>
                  );
                })}
              </DataList>
            )}
          </aside>

          <section aria-label="Handoff bundle detail" className={uiStyles.stack}>
            {!selectedBundleId ? (
              <StateNotice variant="empty">
                Select a handoff bundle from the list to inspect its metadata, slices, Markdown
                export, and imported diff reviews.
              </StateNotice>
            ) : isDetailLoading && !activeBundleDetail ? (
              <StateNotice variant="loading">Loading handoff bundle details...</StateNotice>
            ) : detailError && !activeBundleDetail ? (
              <StateNotice
                variant="error"
                actions={
                  <Button size="sm" onClick={() => void loadBundleDetail(selectedBundleId)}>
                    Retry
                  </Button>
                }
              >
                {detailError}
              </StateNotice>
            ) : activeBundleDetail && activeBundle && activeBundleJson ? (
              <>
                {detailError && (
                  <StateNotice
                    variant="error"
                    actions={
                      <Button size="sm" onClick={() => void loadBundleDetail(activeBundle.id)}>
                        Retry
                      </Button>
                    }
                  >
                    {detailError}
                  </StateNotice>
                )}

                {/* Bundle Metadata + Export Actions */}
                <SectionCard
                  title={activeBundle.title}
                  headingLevel="h3"
                  description={
                    <>
                      Repository: <strong>{activeBundleJson.repository.fullName}</strong> · Branch:{' '}
                      <code>{activeBundleJson.branch}</code> · Commit:{' '}
                      <code>{activeBundleJson.commitSha}</code>
                      {activeBundleJson.project
                        ? ` · Project: ${activeBundleJson.project.name} (${activeBundleJson.project.slug})`
                        : ''}{' '}
                      · Exported {formatDateTime(activeBundleJson.exportedAt)}
                    </>
                  }
                >
                  <div className={uiStyles.row}>
                    <Badge variant={getBundleStatusBadgeVariant(activeBundle.status)}>
                      {activeBundle.status}
                    </Badge>
                    <Badge variant="neutral">v{activeBundleJson.bundleVersion}</Badge>
                    <Badge variant="accent">Task {activeBundleJson.taskId}</Badge>
                  </div>

                  <div className={uiStyles.row}>
                    <Button
                      variant="primary"
                      onClick={() => void handleDownloadMarkdown(activeBundleDetail)}
                      disabled={isDownloadingMarkdown}
                    >
                      {isDownloadingMarkdown ? 'Preparing Markdown...' : 'Download Markdown'}
                    </Button>
                    <Button
                      onClick={() => void handleCopyMarkdown(activeBundleDetail)}
                      disabled={isDownloadingMarkdown}
                    >
                      Copy Markdown
                    </Button>
                    <Button onClick={() => handleDownloadJson(activeBundleDetail)}>
                      Download JSON
                    </Button>
                    <Button onClick={() => void handleCopyJson(activeBundleDetail)}>
                      Copy JSON
                    </Button>
                  </div>

                  <div className={uiStyles.stack}>
                    <span className={uiStyles.metaText}>Objective</span>
                    <p>{activeBundleJson.objective}</p>
                  </div>

                  {activeBundleJson.constraints.length > 0 && (
                    <div className={uiStyles.stack}>
                      <span className={uiStyles.metaText}>
                        Mandatory Handoff Constraints ({activeBundleJson.constraints.length})
                      </span>
                      <ul>
                        {activeBundleJson.constraints.map((constraint, idx) => (
                          <li key={`constraint-${idx}`}>{constraint}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <details className={uiStyles.detailsBox}>
                    <summary className={uiStyles.detailsSummary}>
                      Inspect Raw Exported Markdown &amp; JSON Payloads
                    </summary>
                    <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                      <div className={uiStyles.stack}>
                        <span className={uiStyles.metaText}>Markdown Bundle</span>
                        <CodeBlock maxHeight={280}>{activeBundleDetail.bundleMarkdown}</CodeBlock>
                      </div>
                      <div className={uiStyles.stack}>
                        <span className={uiStyles.metaText}>
                          JSON Bundle (v{activeBundleJson.bundleVersion})
                        </span>
                        <CodeBlock maxHeight={280}>
                          {JSON.stringify(activeBundleJson, null, 2)}
                        </CodeBlock>
                      </div>
                    </div>
                  </details>
                </SectionCard>

                {/* Bug Report Context (Evidence vs Hypotheses Split) */}
                {activeBugContext && (
                  <SectionCard
                    title={`Bug Context: ${activeBugContext.title}`}
                    headingLevel="h4"
                    ariaLabel="Handoff Bug Context"
                    actions={
                      <div className={uiStyles.row}>
                        <Badge variant="neutral">{activeBugContext.severity}</Badge>
                        <Badge variant="neutral">{activeBugContext.status}</Badge>
                        {activeBugContext.baseCommitSha && (
                          <code>{shortSha(activeBugContext.baseCommitSha)}</code>
                        )}
                      </div>
                    }
                  >
                    {activeBugContext.staleContextWarning && (
                      <StateNotice variant="warn" title="Stale Context Warning">
                        {activeBugContext.staleContextWarning}
                      </StateNotice>
                    )}

                    {activeBugContext.insufficientContext && (
                      <StateNotice variant="info" title="Insufficient Context Flagged">
                        Bug Intelligence noted insufficient indexed context at export time.
                      </StateNotice>
                    )}

                    <div className={uiStyles.gridTwo}>
                      <DataListItem>
                        <div className={uiStyles.rowBetween}>
                          <strong>
                            Observed Evidence ({activeBugContext.observedEvidence.length})
                          </strong>
                          <Badge variant="ok">Direct Facts</Badge>
                        </div>
                        {activeBugContext.observedEvidence.length === 0 ? (
                          <p className={uiStyles.mutedText}>No observed evidence recorded.</p>
                        ) : (
                          <DataList ariaLabel="Handoff bug observed evidence">
                            {activeBugContext.observedEvidence.map((ev, idx) => (
                              <DataListItem key={`handoff-ev-${idx}`}>
                                <div className={uiStyles.row}>
                                  <Badge variant="neutral">{getEvidenceKindLabel(ev.kind)}</Badge>
                                  <strong>{ev.summary}</strong>
                                </div>
                                <CodeBlock>{ev.excerpt}</CodeBlock>
                                {ev.citation && <code>{formatCitationLabel(ev.citation)}</code>}
                              </DataListItem>
                            ))}
                          </DataList>
                        )}
                      </DataListItem>

                      <DataListItem>
                        <div className={uiStyles.rowBetween}>
                          <strong>Ranked Hypotheses ({activeBugContext.hypotheses.length})</strong>
                          <Badge variant="warn">Hypotheses — Not Confirmed</Badge>
                        </div>
                        {activeBugContext.hypotheses.length === 0 ? (
                          <p className={uiStyles.mutedText}>No ranked hypotheses recorded.</p>
                        ) : (
                          <DataList ariaLabel="Handoff bug hypotheses">
                            {activeBugContext.hypotheses.map((hyp) => (
                              <DataListItem key={`handoff-hyp-${hyp.rank}`}>
                                <div className={uiStyles.rowBetween}>
                                  <strong>
                                    #{hyp.rank}: {hyp.title}
                                  </strong>
                                  <Badge variant="warn">{Math.round(hyp.confidence * 100)}%</Badge>
                                </div>
                                <p>{hyp.hypothesis}</p>
                                <div className={uiStyles.metaText}>
                                  <strong>Verify:</strong> {hyp.verificationStep}
                                </div>
                                {hyp.citations.length > 0 && (
                                  <div className={uiStyles.row}>
                                    {hyp.citations.map((cit, cIdx) => (
                                      <code key={`hyp-cit-${cIdx}`}>
                                        {formatCitationLabel(cit)}
                                      </code>
                                    ))}
                                  </div>
                                )}
                              </DataListItem>
                            ))}
                          </DataList>
                        )}
                      </DataListItem>
                    </div>

                    {activeBugContext.suggestedNextStep && (
                      <DataListItem>
                        <span>
                          <strong>Suggested Next Step:</strong> {activeBugContext.suggestedNextStep}
                        </span>
                      </DataListItem>
                    )}
                  </SectionCard>
                )}

                {/* Relevant GitHub File Slices */}
                <SectionCard
                  title={`Relevant GitHub Code Slices (${activeBundleJson.relevantFileSlices.length})`}
                  headingLevel="h4"
                  ariaLabel="Relevant File Slices"
                  actions={<Badge variant="ok">GITHUB_CODE · Redacted</Badge>}
                >
                  {activeBundleJson.relevantFileSlices.length === 0 ? (
                    <StateNotice variant="empty">
                      No repository file slices were attached to this bundle.
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Relevant GitHub code slices">
                      {activeBundleJson.relevantFileSlices.map((slice, idx) => (
                        <DataListItem key={`slice-${idx}`} as="article">
                          <div className={uiStyles.rowBetween}>
                            <code>
                              {slice.filePath}:{slice.startLine}-{slice.endLine}
                            </code>
                            {slice.contentHash && (
                              <span className={uiStyles.metaText}>
                                Hash <code>{shortSha(slice.contentHash)}</code>
                              </span>
                            )}
                          </div>
                          <CodeBlock>{slice.excerpt}</CodeBlock>
                        </DataListItem>
                      ))}
                    </DataList>
                  )}
                </SectionCard>

                {/* Non-Code Drive Document References */}
                <SectionCard
                  title={`Document References (${activeBundleJson.documentReferences.length})`}
                  headingLevel="h4"
                  ariaLabel="Document References"
                  actions={<Badge variant="warn">DOCUMENT — Never Code</Badge>}
                >
                  {activeBundleJson.documentReferences.length === 0 ? (
                    <StateNotice variant="empty">
                      No Google Drive reference documents attached to this bundle.
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Document references">
                      {activeBundleJson.documentReferences.map((doc) => (
                        <DataListItem key={doc.driveItemId} as="article">
                          <div className={uiStyles.rowBetween}>
                            <div className={uiStyles.row}>
                              <Badge variant="warn">{doc.sourceTag.toUpperCase()}</Badge>
                              <strong>{doc.title}</strong>
                            </div>
                            <span className={uiStyles.metaText}>{doc.mimeType}</span>
                          </div>
                          <CodeBlock>{doc.excerpt}</CodeBlock>
                        </DataListItem>
                      ))}
                    </DataList>
                  )}
                </SectionCard>

                {/* Import Returned Diff + Report from Antigravity */}
                <SectionCard
                  title="Import Returned Diff & Report from Antigravity"
                  headingLevel="h4"
                  ariaLabel="Import Antigravity Result"
                  description="Paste the unified diff and verification summary returned from Antigravity. ATLAS validates path safety, checks commit SHA freshness against the repository, and never auto-applies diffs or assumes any IDE control API."
                  actions={<Badge variant="neutral">Preview-Only · No Auto-Apply</Badge>}
                >
                  {!canEdit ? (
                    <p className={uiStyles.mutedText}>
                      Viewers have read-only access and cannot import diff results.
                    </p>
                  ) : (
                    <form className={uiStyles.stack} onSubmit={handleImportResult} noValidate>
                      {importFormError && (
                        <StateNotice variant="error">{importFormError}</StateNotice>
                      )}

                      <div className={uiStyles.gridTwo}>
                        <FormField
                          id="import-base-sha-input"
                          label="Reported Base Commit SHA"
                          required
                        >
                          <input
                            id="import-base-sha-input"
                            type="text"
                            className={inputClassName()}
                            value={importBaseCommitSha}
                            onChange={(event) => setImportBaseCommitSha(event.target.value)}
                            placeholder={activeBundle.baseCommitSha}
                            maxLength={64}
                            disabled={isImporting}
                            required
                          />
                        </FormField>

                        <FormField
                          id="import-verification-status"
                          label="Importer-Reported Verification (Untrusted / Not ATLAS-Verified)"
                        >
                          <select
                            id="import-verification-status"
                            className={selectClassName()}
                            value={importVerificationStatus}
                            onChange={(event) =>
                              setImportVerificationStatus(
                                event.target.value as PatchVerificationStatus,
                              )
                            }
                            disabled={isImporting}
                          >
                            {VERIFICATION_STATUS_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </FormField>
                      </div>

                      <FormField id="import-summary-input" label="Summary" required>
                        <input
                          id="import-summary-input"
                          type="text"
                          className={inputClassName()}
                          value={importSummary}
                          onChange={(event) => setImportSummary(event.target.value)}
                          placeholder="Brief summary of the returned change..."
                          maxLength={4000}
                          disabled={isImporting}
                          required
                        />
                      </FormField>

                      <FormField id="import-diff-input" label="Unified Diff" required>
                        <textarea
                          id="import-diff-input"
                          className={textareaClassName()}
                          rows={8}
                          value={importUnifiedDiff}
                          onChange={(event) => setImportUnifiedDiff(event.target.value)}
                          placeholder={
                            '--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,3 +1,4 @@'
                          }
                          disabled={isImporting}
                          required
                        />
                      </FormField>

                      <div className={uiStyles.gridTwo}>
                        <FormField
                          id="import-reported-files-input"
                          label="Reported Files (optional, newline or comma separated)"
                        >
                          <textarea
                            id="import-reported-files-input"
                            className={textareaClassName()}
                            rows={3}
                            value={importReportedFilesRaw}
                            onChange={(event) => setImportReportedFilesRaw(event.target.value)}
                            placeholder="apps/api/src/auth/session.guard.ts"
                            disabled={isImporting}
                          />
                        </FormField>

                        <FormField
                          id="import-verification-notes-input"
                          label="Verification Notes (optional)"
                        >
                          <textarea
                            id="import-verification-notes-input"
                            className={textareaClassName()}
                            rows={3}
                            value={importVerificationNotes}
                            onChange={(event) => setImportVerificationNotes(event.target.value)}
                            placeholder="Which tests or checks ran in Antigravity, or 'not run'..."
                            maxLength={4000}
                            disabled={isImporting}
                          />
                        </FormField>
                      </div>

                      <FormField id="import-report-notes-input" label="Report Notes (optional)">
                        <textarea
                          id="import-report-notes-input"
                          className={textareaClassName()}
                          rows={2}
                          value={importReportNotes}
                          onChange={(event) => setImportReportNotes(event.target.value)}
                          placeholder="Additional context, caveats, or follow-up notes..."
                          maxLength={20000}
                          disabled={isImporting}
                        />
                      </FormField>

                      <div className={uiStyles.rowBetween}>
                        <span className={uiStyles.mutedText}>
                          Path traversal (<code>..</code>), absolute/UNC paths, and{' '}
                          <code>.git/</code> are rejected.
                        </span>
                        <Button type="submit" variant="primary" disabled={isImporting}>
                          {isImporting ? 'Validating & Importing...' : 'Import Diff for Review'}
                        </Button>
                      </div>
                    </form>
                  )}
                </SectionCard>

                {/* Imported Diff Reviews */}
                <SectionCard
                  title={`Imported Diff Reviews (${activeImportReviews.length})`}
                  headingLevel="h4"
                  ariaLabel="Imported Diff Reviews"
                  actions={<Badge variant="neutral">Explicit Human Review Required</Badge>}
                >
                  {activeImportReviews.length === 0 ? (
                    <StateNotice variant="empty">
                      No diffs have been imported for this handoff bundle yet.
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Imported diff reviews">
                      {activeImportReviews.map((review) => {
                        const isPreview = review.status === 'preview';
                        const isMutatingThis = mutatingImportId === review.id;
                        const reviewError = reviewErrors[review.id];
                        const isStale = review.isStaleCommit || review.status === 'stale';

                        return (
                          <DataListItem key={review.id} as="article">
                            <div className={uiStyles.rowBetween}>
                              <div className={uiStyles.row}>
                                <Badge variant={getReviewStatusBadgeVariant(review.status)}>
                                  {review.status.toUpperCase()}
                                </Badge>
                                <Badge
                                  variant={getVerificationBadgeVariant(review.verificationStatus)}
                                >
                                  Verification: {getVerificationLabel(review.verificationStatus)}
                                </Badge>
                                {review.importerReportedVerification !== 'not_run' && (
                                  <Badge variant="warn">
                                    Importer Claimed:{' '}
                                    {getVerificationLabel(review.importerReportedVerification)}
                                  </Badge>
                                )}
                              </div>
                              <div className={uiStyles.stack}>
                                <span className={uiStyles.metaText}>
                                  Reported Base SHA: <code>{review.reportedBaseCommitSha}</code>
                                </span>
                                <span className={uiStyles.metaText}>
                                  Current Repo SHA:{' '}
                                  <code>{review.currentRepoCommitSha ?? 'Unavailable'}</code>
                                </span>
                              </div>
                            </div>

                            {isStale && (
                              <StateNotice variant="warn" title="Stale Commit Warning">
                                <span>
                                  Reported base commit{' '}
                                  <code>{shortSha(review.reportedBaseCommitSha)}</code> does not
                                  match current repository commit{' '}
                                  <code>{shortSha(review.currentRepoCommitSha)}</code>. This import
                                  is marked <strong>STALE</strong> and cannot be approved until
                                  rebased and re-imported against the current commit.
                                </span>
                              </StateNotice>
                            )}

                            <p>{review.summary}</p>

                            {review.reportNotes && (
                              <div className={uiStyles.mutedText}>
                                <strong>Report Notes:</strong> {review.reportNotes}
                              </div>
                            )}

                            {review.verificationNotes && (
                              <div className={uiStyles.mutedText}>
                                <strong>Verification Notes:</strong> {review.verificationNotes}
                              </div>
                            )}

                            {review.affectedFiles.length > 0 && (
                              <div className={uiStyles.row}>
                                <span className={uiStyles.metaText}>
                                  Affected files ({review.affectedFiles.length}):
                                </span>
                                {review.affectedFiles.map((filePath) => (
                                  <code key={filePath}>{filePath}</code>
                                ))}
                              </div>
                            )}

                            <CodeBlock ariaLabel={`Imported unified diff ${review.id}`}>
                              {review.unifiedDiff}
                            </CodeBlock>

                            {(review.reviewedAt || review.reviewComment) && (
                              <div className={uiStyles.metaText}>
                                {review.reviewedAt && (
                                  <span>Reviewed {formatDateTime(review.reviewedAt)}</span>
                                )}
                                {review.reviewComment && (
                                  <span> · Comment: &ldquo;{review.reviewComment}&rdquo;</span>
                                )}
                              </div>
                            )}

                            {reviewError && (
                              <StateNotice variant="error">{reviewError}</StateNotice>
                            )}

                            {canEdit && isPreview && (
                              <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                                <FormField
                                  id={`handoff-review-comment-${review.id}`}
                                  label="Review Comment (optional)"
                                >
                                  <input
                                    id={`handoff-review-comment-${review.id}`}
                                    type="text"
                                    className={inputClassName()}
                                    value={reviewComments[review.id] ?? ''}
                                    onChange={(event) =>
                                      setReviewComments((prev) => ({
                                        ...prev,
                                        [review.id]: event.target.value,
                                      }))
                                    }
                                    placeholder="Record approval rationale or rejection feedback..."
                                    maxLength={2000}
                                    disabled={isMutatingThis}
                                  />
                                </FormField>

                                <div className={uiStyles.row}>
                                  <Button
                                    variant="primary"
                                    onClick={() => void handleReviewDecision(review, 'approve')}
                                    disabled={isMutatingThis || isStale}
                                  >
                                    {isMutatingThis ? 'Working...' : 'Approve'}
                                  </Button>

                                  <Button
                                    variant="danger"
                                    onClick={() => void handleReviewDecision(review, 'reject')}
                                    disabled={isMutatingThis}
                                  >
                                    Reject
                                  </Button>
                                </div>
                              </div>
                            )}
                          </DataListItem>
                        );
                      })}
                    </DataList>
                  )}
                </SectionCard>
              </>
            ) : null}
          </section>
        </div>
      </SectionCard>
    </AppShell>
  );
}

export default function WorkspaceHandoffPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Antigravity Context Handoff Bridge" />
          <StateNotice variant="loading" title="Loading Handoff Bridge">
            Loading Antigravity Context Handoff Bridge...
          </StateNotice>
        </AppShell>
      }
    >
      <WorkspaceHandoffContent workspaceId={workspaceId} />
    </Suspense>
  );
}
