'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createBugReportSchema, patchReviewDecisionSchema } from '@atlas/contracts';
import type {
  AuthSessionInfo,
  BugAnalysisStageTraceSummary,
  BugObservedEvidenceKind,
  BugReportDetail,
  BugReportStatus,
  BugReportSummary,
  BugSeverity,
  CodeCitation,
  CollaborationCommentSummary,
  CollaborationCommentTargetType,
  GithubRepositorySummary,
  IndexingJobSummary,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PatchProposalStatus,
  PatchProposalSummary,
  PatchVerificationStatus,
  PresenceEntry,
  WorkspaceMemberSummary,
  WorkspaceNotificationSummary,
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
  NotificationsPanel,
  PageHeader,
  SectionCard,
  StateNotice,
  ThreadedCommentsPanel,
  WorkspacePresenceBar,
  buttonClassName,
  inputClassName,
  selectClassName,
  textareaClassName,
  uiStyles,
  type BadgeVariant,
  type SubmitCollaborationCommentInput,
} from '../../../../components';
import {
  CollaborationSocketError,
  createCollaborationSocketClient,
  type CollaborationConnectionState,
  type CollaborationSocketClient,
} from '../../../../lib/collaboration-socket';
import { createWorkspaceClient, getApiErrorInfo } from '../../../../lib/workspace-client';

const SEVERITY_OPTIONS: Array<{ value: BugSeverity; label: string }> = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const STATUS_FILTER_OPTIONS: Array<{ value: '' | BugReportStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'open', label: 'Open' },
  { value: 'analyzing', label: 'Analyzing' },
  { value: 'analyzed', label: 'Analyzed' },
  { value: 'needs_more_context', label: 'Needs more context' },
  { value: 'failed', label: 'Failed' },
  { value: 'resolved', label: 'Resolved' },
];

const SEVERITY_FILTER_OPTIONS: Array<{ value: '' | BugSeverity; label: string }> = [
  { value: '', label: 'All severities' },
  ...SEVERITY_OPTIONS,
];

const REPORT_LIMIT_OPTIONS = [20, 50, 100] as const;
const POLL_INTERVAL_MS = 2500;

function canMutateBugReports(role: WorkspaceRole | null): boolean {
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

function getSeverityBadgeVariant(severity: BugSeverity): BadgeVariant {
  if (severity === 'critical' || severity === 'high') return 'error';
  if (severity === 'medium') return 'warn';
  return 'neutral';
}

function getReportStatusBadgeVariant(status: BugReportStatus): BadgeVariant {
  if (status === 'analyzed' || status === 'resolved') return 'ok';
  if (status === 'needs_more_context') return 'warn';
  if (status === 'failed') return 'error';
  return 'accent';
}

function getReportStatusLabel(status: BugReportStatus): string {
  return status.replace(/_/g, ' ').toUpperCase();
}

function getPatchStatusBadgeVariant(status: PatchProposalStatus): BadgeVariant {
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

function getJobStatusBadgeVariant(status: IndexingJobSummary['status']): BadgeVariant {
  if (status === 'COMPLETED' || status === 'PROCESSING') return 'ok';
  if (status === 'FAILED' || status === 'CANCELLED') return 'error';
  return 'accent';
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

function isJobActive(job: IndexingJobSummary | null | undefined): boolean {
  return job?.status === 'QUEUED' || job?.status === 'PROCESSING';
}

function getStageStatusBadgeVariant(status: MultiAgentStageStatus): BadgeVariant {
  if (status === 'completed') return 'ok';
  if (status === 'downgraded') return 'warn';
  if (status === 'failed') return 'error';
  return 'neutral';
}

function getStageLabel(stageName: MultiAgentStageName): string {
  switch (stageName) {
    case 'planner':
      return 'Planner';
    case 'retriever':
      return 'Retriever';
    case 'analyst':
      return 'Analyst';
    case 'reviewer':
      return 'Reviewer';
  }
}

function formatTraceJson(summary: Record<string, unknown>): string {
  try {
    return JSON.stringify(summary, null, 2);
  } catch {
    return '{}';
  }
}

function groupAndOrderStageTraces(
  traces: BugAnalysisStageTraceSummary[],
): BugAnalysisStageTraceSummary[] {
  const byRun = new Map<string, { maxCreatedAt: string; items: BugAnalysisStageTraceSummary[] }>();
  for (const trace of traces) {
    const group = byRun.get(trace.runId);
    if (!group) {
      byRun.set(trace.runId, { maxCreatedAt: trace.createdAt, items: [trace] });
    } else {
      group.items.push(trace);
      if (trace.createdAt > group.maxCreatedAt) {
        group.maxCreatedAt = trace.createdAt;
      }
    }
  }
  return Array.from(byRun.entries())
    .sort((a, b) => {
      const timeCmp = b[1].maxCreatedAt.localeCompare(a[1].maxCreatedAt);
      return timeCmp !== 0 ? timeCmp : b[0].localeCompare(a[0]);
    })
    .flatMap(([, group]) =>
      [...group.items].sort((a, b) =>
        a.stageOrder !== b.stageOrder
          ? a.stageOrder - b.stageOrder
          : a.createdAt.localeCompare(b.createdAt),
      ),
    );
}

function commentTargetKey(targetType: CollaborationCommentTargetType, targetId: string): string {
  return `${targetType}:${targetId}`;
}

function upsertCommentList(
  existing: CollaborationCommentSummary[],
  incoming: CollaborationCommentSummary,
): CollaborationCommentSummary[] {
  if (existing.some((item) => item.id === incoming.id)) {
    return existing.map((item) => (item.id === incoming.id ? incoming : item));
  }
  return [...existing, incoming];
}

function CitationList({ scopeId, citations }: { scopeId: string; citations: CodeCitation[] }) {
  const firstExcerptIndex = citations.findIndex(
    (citation) => typeof citation.excerpt === 'string' && citation.excerpt.trim().length > 0,
  );
  const [selectedIndex, setSelectedIndex] = useState<number | null>(
    firstExcerptIndex >= 0 ? firstExcerptIndex : null,
  );

  if (citations.length === 0) {
    return null;
  }

  const activeCitation =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < citations.length
      ? citations[selectedIndex]
      : undefined;

  return (
    <div className={uiStyles.stack}>
      <span className={uiStyles.metaText}>
        Citations ({citations.length}) — click to inspect retrieved excerpt
      </span>
      <div className={uiStyles.row}>
        {citations.map((citation, idx) => {
          const isSelected = selectedIndex === idx;
          const label = formatCitationLabel(citation);
          return (
            <Button
              key={`${scopeId}-cit-${idx}`}
              size="sm"
              variant={isSelected ? 'primary' : 'secondary'}
              aria-pressed={isSelected}
              title={`Commit ${citation.commitSha}`}
              onClick={() => setSelectedIndex((current) => (current === idx ? null : idx))}
            >
              {label}
            </Button>
          );
        })}
      </div>

      {activeCitation && (
        <div aria-label="Citation excerpt preview">
          <DataListItem active>
            <div className={uiStyles.rowBetween}>
              <code>{formatCitationLabel(activeCitation)}</code>
              <span className={uiStyles.metaText}>
                Commit <code>{activeCitation.commitSha}</code>
              </span>
            </div>
            {activeCitation.excerpt ? (
              <CodeBlock ariaLabel="Citation excerpt">{activeCitation.excerpt}</CodeBlock>
            ) : (
              <p className={uiStyles.mutedText}>
                No inline excerpt text was included for this citation.
              </p>
            )}
          </DataListItem>
        </div>
      )}
    </div>
  );
}

function WorkspaceBugsContent({ workspaceId }: { workspaceId: string }) {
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
  const [isReposLoading, setIsReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);

  const [formRepositoryId, setFormRepositoryId] = useState('');
  const [formTitle, setFormTitle] = useState('');
  const [formSeverity, setFormSeverity] = useState<BugSeverity>('medium');
  const [formDescription, setFormDescription] = useState('');
  const [formStackTrace, setFormStackTrace] = useState('');
  const [formLogs, setFormLogs] = useState('');
  const [formTestFailureOutput, setFormTestFailureOutput] = useState('');
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [reports, setReports] = useState<BugReportSummary[]>([]);
  const [reportsTotal, setReportsTotal] = useState(0);
  const [isReportsLoading, setIsReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'' | BugReportStatus>('');
  const [severityFilter, setSeverityFilter] = useState<'' | BugSeverity>('');
  const [repoFilter, setRepoFilter] = useState('');
  const [limitFilter, setLimitFilter] = useState<number>(50);
  const reportsRequestRef = useRef(0);

  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<BugReportDetail | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [isDispatchingAnalysis, setIsDispatchingAnalysis] = useState(false);
  const detailRequestRef = useRef(0);

  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [mutatingPatchId, setMutatingPatchId] = useState<string | null>(null);
  const [patchErrors, setPatchErrors] = useState<Record<string, string>>({});
  const [isTracesLoading, setIsTracesLoading] = useState(false);
  const [tracesError, setTracesError] = useState<string | null>(null);

  const [socketState, setSocketState] = useState<CollaborationConnectionState>('offline');
  const [presenceMembers, setPresenceMembers] = useState<PresenceEntry[]>([]);
  const [isPresenceLoading, setIsPresenceLoading] = useState(false);
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMemberSummary[]>([]);
  const [commentsByTarget, setCommentsByTarget] = useState<
    Record<string, CollaborationCommentSummary[]>
  >({});
  const [commentsLoadingByTarget, setCommentsLoadingByTarget] = useState<Record<string, boolean>>(
    {},
  );
  const [commentsErrorByTarget, setCommentsErrorByTarget] = useState<Record<string, string | null>>(
    {},
  );
  const [notifications, setNotifications] = useState<WorkspaceNotificationSummary[]>([]);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  const [isNotificationsLoading, setIsNotificationsLoading] = useState(false);
  const [notificationsError, setNotificationsError] = useState<string | null>(null);
  const socketClientRef = useRef<CollaborationSocketClient | null>(null);
  const selectedReportIdRef = useRef<string | null>(null);
  selectedReportIdRef.current = selectedReportId;
  const joinedTargetsRef = useRef<
    Array<{ targetType: CollaborationCommentTargetType; targetId: string }>
  >([]);

  const userRole = workspace?.role ?? null;
  const canEdit = canMutateBugReports(userRole);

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

  const loadSelectedRepositories = useCallback(async () => {
    if (!workspaceId) return;
    setIsReposLoading(true);
    setReposError(null);

    try {
      const collected: GithubRepositorySummary[] = [];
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
            collected.push(repo);
          }
        }
        totalPages = pageResult.totalPages;
        currentPage += 1;
      } while (currentPage <= totalPages && currentPage <= 10);

      setSelectedRepos(collected);
      setFormRepositoryId((current) =>
        current && !collected.some((repo) => repo.id === current) ? '' : current,
      );
      setRepoFilter((current) =>
        current && !collected.some((repo) => repo.id === current) ? '' : current,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load selected repositories.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setReposError(info.message);
    } finally {
      setIsReposLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadBugReportDetail = useCallback(
    async (reportId: string, options: { silent?: boolean } = {}) => {
      if (!workspaceId || !reportId) return;
      const requestId = ++detailRequestRef.current;
      if (!options.silent) {
        setIsDetailLoading(true);
        setDetailError(null);
      }

      try {
        const detail = await client.getBugReport(workspaceId, reportId);
        if (detailRequestRef.current !== requestId) return;
        setActiveDetail(detail);
        setReports((prev) =>
          prev.map((item) => (item.id === detail.report.id ? detail.report : item)),
        );
      } catch (error) {
        if (detailRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load bug report details.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setDetailError(info.message);
      } finally {
        if (!options.silent && detailRequestRef.current === requestId) {
          setIsDetailLoading(false);
        }
      }
    },
    [client, handleUnauthenticated, workspaceId],
  );

  const loadBugReports = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++reportsRequestRef.current;
    setIsReportsLoading(true);
    setReportsError(null);

    try {
      const result = await client.listBugReports(workspaceId, {
        status: statusFilter || undefined,
        severity: severityFilter || undefined,
        repositoryId: repoFilter || undefined,
        limit: limitFilter,
      });

      if (reportsRequestRef.current !== requestId) return;
      setReports(result.items);
      setReportsTotal(result.total);

      setSelectedReportId((current) => {
        if (current && result.items.some((item) => item.id === current)) {
          return current;
        }
        return result.items[0]?.id ?? null;
      });
    } catch (error) {
      if (reportsRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load bug reports.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setReportsError(info.message);
    } finally {
      if (reportsRequestRef.current === requestId) {
        setIsReportsLoading(false);
      }
    }
  }, [
    client,
    handleUnauthenticated,
    limitFilter,
    repoFilter,
    severityFilter,
    statusFilter,
    workspaceId,
  ]);

  const loadPresence = useCallback(async () => {
    if (!workspaceId) return;
    setIsPresenceLoading(true);
    try {
      const response = await client.getWorkspacePresence(workspaceId);
      setPresenceMembers(response.items);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace presence.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
      }
    } finally {
      setIsPresenceLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadWorkspaceMembers = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const list = await client.listMembers(workspaceId);
      setWorkspaceMembers(list);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace members.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
      }
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadNotifications = useCallback(async () => {
    if (!workspaceId) return;
    setIsNotificationsLoading(true);
    setNotificationsError(null);
    try {
      const response = await client.listNotifications(workspaceId, { limit: 50 });
      setNotifications(response.items);
      setUnreadNotificationCount(response.unreadCount);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace notifications.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setNotificationsError(info.message);
    } finally {
      setIsNotificationsLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadCommentsForTarget = useCallback(
    async (targetType: CollaborationCommentTargetType, targetId: string) => {
      if (!workspaceId || !targetId) return;
      const key = commentTargetKey(targetType, targetId);
      setCommentsLoadingByTarget((prev) => ({ ...prev, [key]: true }));
      setCommentsErrorByTarget((prev) => ({ ...prev, [key]: null }));
      try {
        const response = await client.listCollaborationComments(workspaceId, {
          targetType,
          targetId,
          limit: 100,
        });
        setCommentsByTarget((prev) => ({ ...prev, [key]: response.items }));
      } catch (error) {
        const info = getApiErrorInfo(error, 'Failed to load collaboration comments.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setCommentsErrorByTarget((prev) => ({ ...prev, [key]: info.message }));
      } finally {
        setCommentsLoadingByTarget((prev) => ({ ...prev, [key]: false }));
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
    void loadSelectedRepositories();
  }, [workspace, isInitialLoading, loadSelectedRepositories]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void loadBugReports();
  }, [workspace, isInitialLoading, loadBugReports]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    setTracesError(null);
    if (!selectedReportId) {
      detailRequestRef.current += 1;
      setActiveDetail(null);
      setDetailError(null);
      return;
    }
    void loadBugReportDetail(selectedReportId);
  }, [workspace, isInitialLoading, selectedReportId, loadBugReportDetail]);

  const isWorkspaceReady = Boolean(workspace) && !isInitialLoading;

  useEffect(() => {
    if (!isWorkspaceReady) return;
    void Promise.all([loadPresence(), loadWorkspaceMembers(), loadNotifications()]);
  }, [isWorkspaceReady, loadPresence, loadWorkspaceMembers, loadNotifications]);

  useEffect(() => {
    if (!isWorkspaceReady || !workspaceId) return;

    const socket = createCollaborationSocketClient({
      onConnectionStateChange: (nextState) => {
        setSocketState(nextState);
      },
      onPresenceState: (payload) => {
        if (!payload.workspaceId || payload.workspaceId === workspaceId) {
          setPresenceMembers(payload.items);
        }
      },
      onCommentCreated: (comment) => {
        if (comment.workspaceId !== workspaceId) return;
        const targetId =
          comment.targetType === 'bug_report' ? comment.bugReportId : comment.patchProposalId;
        if (!targetId) return;
        const key = commentTargetKey(comment.targetType, targetId);
        setCommentsByTarget((prev) => ({
          ...prev,
          [key]: upsertCommentList(prev[key] ?? [], comment),
        }));
      },
      onNotificationCreated: (notification) => {
        if (notification.workspaceId !== workspaceId) return;
        setNotifications((prev) => {
          if (prev.some((item) => item.id === notification.id)) {
            return prev;
          }
          if (notification.readAt === null) {
            setUnreadNotificationCount((count) => count + 1);
          }
          return [notification, ...prev];
        });
      },
      onNotificationUpdated: (event) => {
        if (event.workspaceId !== workspaceId) return;
        const nowIso = new Date().toISOString();
        setNotifications((prev) =>
          prev.map((item) => {
            if (event.notificationIds.includes(item.id) && item.readAt === null) {
              return { ...item, readAt: nowIso };
            }
            if (
              event.notificationIds.length === 0 &&
              event.unreadCount === 0 &&
              item.readAt === null
            ) {
              return { ...item, readAt: nowIso };
            }
            return item;
          }),
        );
        setUnreadNotificationCount(event.unreadCount);
      },
      onJobStatus: (event) => {
        if (event.workspaceId !== workspaceId) return;
        setActiveDetail((prev) => {
          if (!prev) return prev;
          const matchesJob =
            prev.latestJob?.id === event.jobId || event.bugReportId === prev.report.id;
          if (!matchesJob) return prev;
          return {
            ...prev,
            latestJob: prev.latestJob
              ? {
                  ...prev.latestJob,
                  status: event.status,
                  attempts: event.attempts,
                  maxAttempts: event.maxAttempts,
                  errorCode: event.errorCode,
                  errorMessage: event.errorMessage,
                  updatedAt: event.updatedAt,
                }
              : prev.latestJob,
          };
        });
        if (
          event.bugReportId &&
          event.bugReportId === selectedReportIdRef.current &&
          (event.status === 'COMPLETED' ||
            event.status === 'FAILED' ||
            event.status === 'CANCELLED')
        ) {
          void loadBugReportDetail(event.bugReportId, { silent: true });
        }
      },
      onBugStatus: (event) => {
        if (event.workspaceId !== workspaceId) return;
        setReports((prev) =>
          prev.map((item) =>
            item.id === event.bugReportId
              ? {
                  ...item,
                  status: event.status,
                  severity: event.severity,
                  insufficientContext: event.insufficientContext,
                  updatedAt: event.updatedAt,
                }
              : item,
          ),
        );
        setActiveDetail((prev) => {
          if (!prev || prev.report.id !== event.bugReportId) return prev;
          return {
            ...prev,
            report: {
              ...prev.report,
              status: event.status,
              severity: event.severity,
              insufficientContext: event.insufficientContext,
              updatedAt: event.updatedAt,
            },
          };
        });
        if (
          event.bugReportId === selectedReportIdRef.current &&
          (event.status === 'analyzed' ||
            event.status === 'needs_more_context' ||
            event.status === 'failed')
        ) {
          void loadBugReportDetail(event.bugReportId, { silent: true });
        }
      },
      onPatchStatus: (event) => {
        if (event.workspaceId !== workspaceId) return;
        setActiveDetail((prev) => {
          if (!prev || prev.report.id !== event.bugReportId) return prev;
          return {
            ...prev,
            patchProposals: prev.patchProposals.map((patch) =>
              patch.id === event.patchId
                ? { ...patch, status: event.status, updatedAt: event.updatedAt }
                : patch,
            ),
          };
        });
      },
      onCollaborationError: (errEvent) => {
        if (errEvent.code === 'UNAUTHORIZED') {
          handleUnauthenticated();
          return;
        }
        setActionError(`${errEvent.code}: ${errEvent.message}`);
      },
    });

    socketClientRef.current = socket;
    setSocketState(socket.connectionState);
    socket.joinWorkspace(workspaceId);

    return () => {
      joinedTargetsRef.current = [];
      socketClientRef.current = null;
      socket.disconnect();
      setSocketState('offline');
    };
  }, [isWorkspaceReady, workspaceId, handleUnauthenticated, loadBugReportDetail]);

  const activePatchIdsKey = useMemo(
    () => (activeDetail?.patchProposals ?? []).map((patch) => patch.id).join(','),
    [activeDetail?.patchProposals],
  );

  useEffect(() => {
    if (!workspace || isInitialLoading || !workspaceId) return;

    const desiredTargets: Array<{ targetType: CollaborationCommentTargetType; targetId: string }> =
      [];
    if (selectedReportId) {
      desiredTargets.push({ targetType: 'bug_report', targetId: selectedReportId });
      for (const patchId of activePatchIdsKey.split(',').filter(Boolean)) {
        desiredTargets.push({ targetType: 'patch_proposal', targetId: patchId });
      }
    }

    const socket = socketClientRef.current;
    const prevTargets = joinedTargetsRef.current;

    if (socket) {
      for (const prev of prevTargets) {
        if (
          !desiredTargets.some(
            (next) => next.targetType === prev.targetType && next.targetId === prev.targetId,
          )
        ) {
          socket.leaveTarget(workspaceId, prev.targetType, prev.targetId);
        }
      }
      for (const next of desiredTargets) {
        if (
          !prevTargets.some(
            (prev) => prev.targetType === next.targetType && prev.targetId === next.targetId,
          )
        ) {
          socket.joinTarget(workspaceId, next.targetType, next.targetId);
        }
      }
      socket.setActiveTarget(
        selectedReportId ? { targetType: 'bug_report', targetId: selectedReportId } : null,
      );
    }

    joinedTargetsRef.current = desiredTargets;

    for (const target of desiredTargets) {
      void loadCommentsForTarget(target.targetType, target.targetId);
    }
  }, [
    workspace,
    isInitialLoading,
    workspaceId,
    selectedReportId,
    activePatchIdsKey,
    loadCommentsForTarget,
  ]);

  const activeReportStatus = activeDetail?.report.status;
  const activeLatestJobId = activeDetail?.latestJob?.id ?? null;
  const activeLatestJobStatus = activeDetail?.latestJob?.status;

  useEffect(() => {
    if (!workspace || !selectedReportId) return;
    const shouldPoll =
      activeReportStatus === 'analyzing' ||
      activeLatestJobStatus === 'QUEUED' ||
      activeLatestJobStatus === 'PROCESSING';

    if (!shouldPoll) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const pollOnce = async () => {
      try {
        const [jobResult, reportResult] = await Promise.all([
          activeLatestJobId
            ? client.getJob(workspaceId, activeLatestJobId).catch(() => null)
            : Promise.resolve(null),
          client.getBugReport(workspaceId, selectedReportId),
        ]);

        if (cancelled) return;

        const mergedDetail: BugReportDetail = {
          ...reportResult,
          latestJob: jobResult ?? reportResult.latestJob,
        };
        setActiveDetail(mergedDetail);
        setReports((prev) =>
          prev.map((item) => (item.id === mergedDetail.report.id ? mergedDetail.report : item)),
        );

        const stillRunning =
          mergedDetail.report.status === 'analyzing' || isJobActive(mergedDetail.latestJob);
        if (stillRunning && !cancelled) {
          timerId = setTimeout(() => void pollOnce(), POLL_INTERVAL_MS);
        }
      } catch (error) {
        if (cancelled) return;
        const info = getApiErrorInfo(error, 'Failed to poll bug analysis progress.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setDetailError(info.message);
      }
    };

    timerId = setTimeout(() => void pollOnce(), POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [
    activeLatestJobId,
    activeLatestJobStatus,
    activeReportStatus,
    client,
    handleUnauthenticated,
    selectedReportId,
    workspace,
    workspaceId,
  ]);

  async function handleRefreshAll() {
    await Promise.all([
      loadSelectedRepositories(),
      loadBugReports(),
      loadPresence(),
      loadWorkspaceMembers(),
      loadNotifications(),
    ]);
    if (selectedReportId) {
      await loadBugReportDetail(selectedReportId);
      await loadCommentsForTarget('bug_report', selectedReportId);
    }
  }

  async function handleSubmitCollaborationComment(input: SubmitCollaborationCommentInput) {
    const key = commentTargetKey(input.targetType, input.targetId);
    const socket = socketClientRef.current;

    if (socket && socket.connectionState === 'live') {
      try {
        const created = await socket.createComment({
          workspaceId,
          targetType: input.targetType,
          targetId: input.targetId,
          parentCommentId: input.parentCommentId,
          body: input.body,
          mentionedUserIds: input.mentionedUserIds,
        });
        setCommentsByTarget((prev) => ({
          ...prev,
          [key]: upsertCommentList(prev[key] ?? [], created),
        }));
        return;
      } catch (error) {
        if (
          !(error instanceof CollaborationSocketError) ||
          (error.code !== 'SOCKET_OFFLINE' && error.code !== 'SOCKET_TIMEOUT')
        ) {
          throw error;
        }
      }
    }

    const created = await client.createCollaborationComment(workspaceId, input);
    setCommentsByTarget((prev) => ({
      ...prev,
      [key]: upsertCommentList(prev[key] ?? [], created),
    }));
  }

  async function handleMarkNotificationRead(notificationId: string) {
    const socket = socketClientRef.current;
    if (socket && socket.connectionState === 'live') {
      try {
        const updated = await socket.markNotificationRead(workspaceId, notificationId);
        const nowIso = new Date().toISOString();
        setNotifications((prev) =>
          prev.map((item) =>
            updated.notificationIds.includes(item.id) && item.readAt === null
              ? { ...item, readAt: nowIso }
              : item,
          ),
        );
        setUnreadNotificationCount(updated.unreadCount);
        return;
      } catch (error) {
        if (
          !(error instanceof CollaborationSocketError) ||
          (error.code !== 'SOCKET_OFFLINE' && error.code !== 'SOCKET_TIMEOUT')
        ) {
          throw error;
        }
      }
    }

    const result = await client.markNotificationsRead(workspaceId, {
      notificationIds: [notificationId],
    });
    const nowIso = new Date().toISOString();
    setNotifications((prev) =>
      prev.map((item) =>
        item.id === notificationId && item.readAt === null ? { ...item, readAt: nowIso } : item,
      ),
    );
    setUnreadNotificationCount(result.unreadCount);
  }

  async function handleMarkAllNotificationsRead() {
    const result = await client.markNotificationsRead(workspaceId, { markAll: true });
    const nowIso = new Date().toISOString();
    setNotifications((prev) =>
      prev.map((item) => (item.readAt === null ? { ...item, readAt: nowIso } : item)),
    );
    setUnreadNotificationCount(result.unreadCount);
  }

  function handleSelectNotificationTarget(
    resourceType: CollaborationCommentTargetType,
    resourceId: string,
  ) {
    if (resourceType === 'bug_report') {
      setSelectedReportId(resourceId);
    }
  }

  async function handleReloadTraces(reportId: string) {
    if (!workspaceId || !reportId) return;
    setIsTracesLoading(true);
    setTracesError(null);
    try {
      const response = await client.listBugReportTraces(workspaceId, reportId);
      setActiveDetail((prev) => {
        if (!prev || prev.report.id !== reportId) return prev;
        return {
          ...prev,
          stageTraces: response.items,
        };
      });
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load multi-agent stage traces.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setTracesError(info.message);
    } finally {
      setIsTracesLoading(false);
    }
  }

  async function handleSubmitBugReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setActionError(null);
    setActionSuccess(null);

    const payload = {
      title: formTitle,
      repositoryId: formRepositoryId || undefined,
      severity: formSeverity,
      description: formDescription,
      stackTrace: formStackTrace,
      logs: formLogs,
      testFailureOutput: formTestFailureOutput,
    };

    const parsed = createBugReportSchema.safeParse(payload);
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Enter valid diagnostic context.');
      return;
    }

    setIsSubmittingReport(true);
    try {
      const created = await client.createBugReport(workspaceId, parsed.data);
      setFormTitle('');
      setFormSeverity('medium');
      setFormDescription('');
      setFormStackTrace('');
      setFormLogs('');
      setFormTestFailureOutput('');

      setReports((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setReportsTotal((prev) => prev + 1);
      setSelectedReportId(created.id);
      setActionSuccess(
        `Created bug report "${created.title}". Click Run Analysis to dispatch grounded AI diagnosis.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to submit bug report.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setFormError(info.message);
    } finally {
      setIsSubmittingReport(false);
    }
  }

  async function handleRunAnalysis(report: BugReportSummary) {
    setActionError(null);
    setActionSuccess(null);
    setDetailError(null);
    setIsDispatchingAnalysis(true);

    try {
      const dispatched = await client.analyzeBugReport(workspaceId, report.id);
      setReports((prev) =>
        prev.map((item) => (item.id === dispatched.report.id ? dispatched.report : item)),
      );
      setActiveDetail((prev) => {
        if (prev && prev.report.id === dispatched.report.id) {
          return {
            ...prev,
            report: dispatched.report,
            latestJob: dispatched.job,
          };
        }
        return {
          report: dispatched.report,
          findings: [],
          patchProposals: [],
          latestJob: dispatched.job,
        };
      });
      setActionSuccess(
        dispatched.deduplicated
          ? `Attached to active AI analysis job ${dispatched.job.id} (${dispatched.job.status}). Polling for updates...`
          : `Dispatched async AI analysis job ${dispatched.job.id} (${dispatched.job.status}). Polling for updates...`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to dispatch bug analysis job.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setIsDispatchingAnalysis(false);
    }
  }

  async function handlePatchDecision(patch: PatchProposalSummary, decision: 'approve' | 'reject') {
    setActionError(null);
    setActionSuccess(null);
    setPatchErrors((prev) => {
      const next = { ...prev };
      delete next[patch.id];
      return next;
    });

    const parsed = patchReviewDecisionSchema.safeParse({
      comment: reviewComments[patch.id] ?? '',
    });
    if (!parsed.success) {
      setPatchErrors((prev) => ({
        ...prev,
        [patch.id]: parsed.error.issues[0]?.message ?? 'Invalid review comment.',
      }));
      return;
    }

    setMutatingPatchId(patch.id);
    try {
      const updated =
        decision === 'approve'
          ? await client.approvePatchProposal(workspaceId, patch.id, parsed.data)
          : await client.rejectPatchProposal(workspaceId, patch.id, parsed.data);

      setActiveDetail((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          patchProposals: prev.patchProposals.map((item) =>
            item.id === updated.id ? updated : item,
          ),
        };
      });
      setReviewComments((prev) => ({ ...prev, [patch.id]: '' }));
      setActionSuccess(
        decision === 'approve'
          ? `Approved patch preview "${updated.title}". No files were modified automatically; verify and apply locally.`
          : `Rejected patch preview "${updated.title}".`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, `Failed to ${decision} patch proposal.`);
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPatchErrors((prev) => ({
        ...prev,
        [patch.id]: info.message,
      }));
    } finally {
      setMutatingPatchId(null);
    }
  }

  async function handleRegeneratePatch(patch: PatchProposalSummary) {
    setActionError(null);
    setActionSuccess(null);
    setPatchErrors((prev) => {
      const next = { ...prev };
      delete next[patch.id];
      return next;
    });

    setMutatingPatchId(patch.id);
    try {
      const regenerated = await client.regeneratePatchProposal(workspaceId, patch.id);
      setActiveDetail((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          report: {
            ...prev.report,
            status: 'analyzing',
          },
          patchProposals: prev.patchProposals.map((item) =>
            item.id === regenerated.patch.id ? regenerated.patch : item,
          ),
          latestJob: regenerated.job,
        };
      });
      setReports((prev) =>
        prev.map((item) =>
          item.id === patch.bugReportId ? { ...item, status: 'analyzing' } : item,
        ),
      );
      setActionSuccess(
        regenerated.deduplicated
          ? `Attached to active patch regeneration job ${regenerated.job.id} (${regenerated.job.status}). Polling for updated patch preview...`
          : `Dispatched patch regeneration job ${regenerated.job.id} (${regenerated.job.status}). Polling for updated patch preview...`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to regenerate patch proposal.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPatchErrors((prev) => ({
        ...prev,
        [patch.id]: info.message,
      }));
    } finally {
      setMutatingPatchId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Bug Intelligence & Patch Preview" />
        <StateNotice variant="loading" title="Loading Bug Intelligence">
          Loading workspace session, selected repositories, and bug reports...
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
        <PageHeader title="Bug Intelligence & Patch Preview" />
        <StateNotice
          variant="error"
          title="Unable to Load Bug Intelligence"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Bug Intelligence.'}
        </StateNotice>
      </AppShell>
    );
  }

  const activeReport = activeDetail?.report ?? null;
  const activeFindings = activeDetail
    ? [...activeDetail.findings].sort((a, b) => a.rank - b.rank)
    : [];
  const activePatches = activeDetail?.patchProposals ?? [];
  const activeStageTraces: BugAnalysisStageTraceSummary[] = activeDetail?.stageTraces
    ? groupAndOrderStageTraces(activeDetail.stageTraces)
    : [];
  const activeJob = activeDetail?.latestJob ?? null;
  const isAnalyzingNow = activeReport?.status === 'analyzing' || isJobActive(activeJob);
  const activeReportRepo = activeReport?.repositoryId
    ? (repoById.get(activeReport.repositoryId) ?? null)
    : null;

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={{ id: workspace.id, name: workspace.name, role: workspace.role }}
      activeSection="bugs"
      headerActions={
        <div className={uiStyles.row}>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => void handleRefreshAll()}
            disabled={isReposLoading || isReportsLoading || isDetailLoading}
          >
            Refresh
          </Button>
        </div>
      }
    >
      <PageHeader
        title="Bug Intelligence & Patch Preview"
        meta={`Workspace: ${workspace.name}`}
        description="Submit diagnostic context, inspect observed facts vs. ranked hypotheses, and review commit-anchored patch previews."
      />

      <StateNotice variant="info" title="Grounded Bug Intelligence & Preview-Only Patches">
        <span>
          Analysis uses only explicitly <code>selected</code> GitHub repositories, separates
          directly <strong>observed evidence</strong> from ranked <strong>hypotheses</strong>, and
          emits patch proposals strictly as <strong>preview-only unified diffs</strong> against an
          explicit <code>baseCommitSha</code>. Patches are never auto-applied.
        </span>
      </StateNotice>

      <WorkspacePresenceBar
        connectionState={socketState}
        members={presenceMembers}
        onRefresh={() => void loadPresence()}
        isRefreshing={isPresenceLoading}
      />

      <NotificationsPanel
        notifications={notifications}
        unreadCount={unreadNotificationCount}
        isLoading={isNotificationsLoading}
        error={notificationsError}
        connectionState={socketState}
        onMarkRead={handleMarkNotificationRead}
        onMarkAllRead={handleMarkAllNotificationsRead}
        onRefresh={() => void loadNotifications()}
        onSelectTarget={handleSelectNotificationTarget}
      />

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
        title="Submit Diagnostic Bug Report"
        description="Provide a title and at least one diagnostic signal (description, stack trace, logs, or test failure output). Secrets are redacted server-side before persistence or AI prompts."
        actions={
          selectedRepos.length > 0 ? (
            <Badge variant="accent">{selectedRepos.length} selected repos</Badge>
          ) : undefined
        }
      >
        {reposError && (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadSelectedRepositories()}>
                Retry
              </Button>
            }
          >
            {reposError}
          </StateNotice>
        )}

        {!isReposLoading && selectedRepos.length === 0 && (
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
            No GitHub repositories are currently selected in this workspace. You can still record
            diagnostics, or select and index a repository first for grounded code &amp; patch
            analysis.
          </StateNotice>
        )}

        {!canEdit ? (
          <p className={uiStyles.mutedText}>
            Viewers have read-only access and cannot submit bug reports, run analysis, or review
            patch proposals.
          </p>
        ) : (
          <form className={uiStyles.stack} onSubmit={handleSubmitBugReport} noValidate>
            {formError && <StateNotice variant="error">{formError}</StateNotice>}

            <div className={uiStyles.gridTwo}>
              <FormField id="bug-title-input" label="Title" required>
                <input
                  id="bug-title-input"
                  type="text"
                  className={inputClassName()}
                  value={formTitle}
                  onChange={(event) => setFormTitle(event.target.value)}
                  placeholder="e.g. SessionGuard throws 500 when cookie payload is malformed"
                  maxLength={200}
                  disabled={isSubmittingReport}
                  required
                />
              </FormField>

              <FormField id="bug-repo-select" label="Repository Scope (Selected Repos Only)">
                <select
                  id="bug-repo-select"
                  className={selectClassName()}
                  value={formRepositoryId}
                  onChange={(event) => setFormRepositoryId(event.target.value)}
                  disabled={isSubmittingReport || isReposLoading}
                >
                  <option value="">
                    Auto-detect from workspace selected repos ({selectedRepos.length})
                  </option>
                  {selectedRepos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.fullName} ({repo.defaultBranch}
                      {repo.lastIndexedCommitSha
                        ? ` @ ${shortSha(repo.lastIndexedCommitSha)}`
                        : ' — not indexed yet'}
                      )
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="bug-severity-select" label="Severity">
                <select
                  id="bug-severity-select"
                  className={selectClassName()}
                  value={formSeverity}
                  onChange={(event) => setFormSeverity(event.target.value as BugSeverity)}
                  disabled={isSubmittingReport}
                >
                  {SEVERITY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </FormField>
            </div>

            <FormField id="bug-description-input" label="Description">
              <textarea
                id="bug-description-input"
                className={textareaClassName()}
                rows={2}
                value={formDescription}
                onChange={(event) => setFormDescription(event.target.value)}
                placeholder="Observed symptom, reproduction steps, or failing endpoint/command..."
                maxLength={5000}
                disabled={isSubmittingReport}
              />
            </FormField>

            <div className={uiStyles.gridTwo}>
              <FormField id="bug-stack-trace-input" label="Stack Trace">
                <textarea
                  id="bug-stack-trace-input"
                  className={textareaClassName()}
                  rows={5}
                  value={formStackTrace}
                  onChange={(event) => setFormStackTrace(event.target.value)}
                  placeholder="Paste full stack trace..."
                  maxLength={50000}
                  disabled={isSubmittingReport}
                />
              </FormField>

              <FormField id="bug-logs-input" label="Logs">
                <textarea
                  id="bug-logs-input"
                  className={textareaClassName()}
                  rows={5}
                  value={formLogs}
                  onChange={(event) => setFormLogs(event.target.value)}
                  placeholder="Paste relevant service or runtime log lines..."
                  maxLength={100000}
                  disabled={isSubmittingReport}
                />
              </FormField>
            </div>

            <FormField id="bug-test-output-input" label="Test Failure Output">
              <textarea
                id="bug-test-output-input"
                className={textareaClassName()}
                rows={4}
                value={formTestFailureOutput}
                onChange={(event) => setFormTestFailureOutput(event.target.value)}
                placeholder="Paste failing Vitest, Jest, pytest, or go test output..."
                maxLength={50000}
                disabled={isSubmittingReport}
              />
            </FormField>

            <div className={uiStyles.rowBetween}>
              <span className={uiStyles.mutedText}>
                At least one of description, stack trace, logs, or test failure output is required.
              </span>
              <Button type="submit" variant="primary" disabled={isSubmittingReport}>
                {isSubmittingReport ? 'Submitting...' : 'Submit Bug Report'}
              </Button>
            </div>
          </form>
        )}
      </SectionCard>

      <SectionCard
        title={`Bug Reports (${reportsTotal})`}
        description="Select a report to inspect observed evidence, ranked hypotheses, next step, and patch previews."
      >
        <div className={uiStyles.gridMetrics}>
          <FormField id="bug-filter-status" label="Status">
            <select
              id="bug-filter-status"
              aria-label="Filter by status"
              className={selectClassName()}
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as '' | BugReportStatus)}
            >
              {STATUS_FILTER_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </FormField>

          <FormField id="bug-filter-severity" label="Severity">
            <select
              id="bug-filter-severity"
              aria-label="Filter by severity"
              className={selectClassName()}
              value={severityFilter}
              onChange={(event) => setSeverityFilter(event.target.value as '' | BugSeverity)}
            >
              {SEVERITY_FILTER_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </FormField>

          <FormField id="bug-filter-repository" label="Repository">
            <select
              id="bug-filter-repository"
              aria-label="Filter by repository"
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

          <FormField id="bug-filter-limit" label="Limit">
            <select
              id="bug-filter-limit"
              aria-label="Result limit"
              className={selectClassName()}
              value={limitFilter}
              onChange={(event) => setLimitFilter(Number(event.target.value))}
            >
              {REPORT_LIMIT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt} max
                </option>
              ))}
            </select>
          </FormField>
        </div>

        {reportsError && (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadBugReports()}>
                Retry
              </Button>
            }
          >
            {reportsError}
          </StateNotice>
        )}

        <div className={uiStyles.splitPane}>
          <aside aria-label="Bug reports list" className={uiStyles.stack}>
            {isReportsLoading && reports.length === 0 ? (
              <StateNotice variant="loading">Loading bug reports...</StateNotice>
            ) : reports.length === 0 ? (
              <StateNotice variant="empty">
                No bug reports match the current filters. Submit a diagnostic report above to start.
              </StateNotice>
            ) : (
              <DataList ariaLabel="Bug reports" scrollable maxHeight={720}>
                {reports.map((report) => {
                  const isSelected = selectedReportId === report.id;
                  const scopedRepo = report.repositoryId ? repoById.get(report.repositoryId) : null;
                  return (
                    <DataListItem key={report.id} active={isSelected}>
                      <div className={uiStyles.rowBetween}>
                        <Badge variant={getReportStatusBadgeVariant(report.status)}>
                          {getReportStatusLabel(report.status)}
                        </Badge>
                        <Badge variant={getSeverityBadgeVariant(report.severity)}>
                          {report.severity}
                        </Badge>
                      </div>
                      <strong>{report.title}</strong>
                      <span className={uiStyles.metaText}>
                        {scopedRepo
                          ? scopedRepo.fullName
                          : report.repositoryId
                            ? `Repo ${report.repositoryId}`
                            : 'Auto-detect selected repos'}
                      </span>
                      <span className={uiStyles.metaText}>
                        Updated {formatDateTime(report.updatedAt)}
                      </span>
                      <div className={uiStyles.row}>
                        <Button
                          size="sm"
                          variant={isSelected ? 'primary' : 'secondary'}
                          aria-pressed={isSelected}
                          onClick={() => setSelectedReportId(report.id)}
                        >
                          {isSelected ? 'Selected' : 'Inspect Report'}
                        </Button>
                      </div>
                    </DataListItem>
                  );
                })}
              </DataList>
            )}
          </aside>

          <section aria-label="Bug report detail" className={uiStyles.stack}>
            {!selectedReportId ? (
              <StateNotice variant="empty">
                Select a bug report from the list to view diagnostics, evidence, hypotheses, and
                patch previews.
              </StateNotice>
            ) : isDetailLoading && !activeDetail ? (
              <StateNotice variant="loading">Loading bug report details...</StateNotice>
            ) : detailError && !activeDetail ? (
              <StateNotice
                variant="error"
                actions={
                  <Button size="sm" onClick={() => void loadBugReportDetail(selectedReportId)}>
                    Retry
                  </Button>
                }
              >
                {detailError}
              </StateNotice>
            ) : activeReport ? (
              <>
                {detailError && (
                  <StateNotice
                    variant="error"
                    actions={
                      <Button size="sm" onClick={() => void loadBugReportDetail(activeReport.id)}>
                        Retry
                      </Button>
                    }
                  >
                    {detailError}
                  </StateNotice>
                )}

                <SectionCard
                  title={activeReport.title}
                  headingLevel="h3"
                  description={
                    <>
                      Scope:{' '}
                      <strong>
                        {activeReportRepo
                          ? activeReportRepo.fullName
                          : activeReport.repositoryId
                            ? activeReport.repositoryId
                            : 'Auto-detect from workspace selected repos'}
                      </strong>{' '}
                      · Created {formatDateTime(activeReport.createdAt)} · Updated{' '}
                      {formatDateTime(activeReport.updatedAt)}
                    </>
                  }
                  actions={
                    canEdit ? (
                      <Button
                        variant="primary"
                        onClick={() => void handleRunAnalysis(activeReport)}
                        disabled={isDispatchingAnalysis || isAnalyzingNow}
                      >
                        {isDispatchingAnalysis
                          ? 'Dispatching...'
                          : isAnalyzingNow
                            ? 'Analysis Running...'
                            : 'Run Analysis'}
                      </Button>
                    ) : undefined
                  }
                >
                  <div className={uiStyles.row}>
                    <Badge variant={getReportStatusBadgeVariant(activeReport.status)}>
                      {getReportStatusLabel(activeReport.status)}
                    </Badge>
                    <Badge variant={getSeverityBadgeVariant(activeReport.severity)}>
                      {activeReport.severity}
                    </Badge>
                    {activeReport.baseCommitSha && (
                      <Badge variant="neutral">
                        Base SHA: {shortSha(activeReport.baseCommitSha)}
                      </Badge>
                    )}
                  </div>

                  {(isAnalyzingNow || activeJob) && (
                    <StateNotice
                      variant={activeJob?.status === 'FAILED' ? 'error' : 'info'}
                      live={activeJob?.status !== 'FAILED'}
                      title={
                        isAnalyzingNow
                          ? 'AI Analysis Job Active (Live Polling)'
                          : 'Latest AI Analysis Job'
                      }
                      actions={
                        activeJob ? (
                          <Badge variant={getJobStatusBadgeVariant(activeJob.status)}>
                            {activeJob.status}
                          </Badge>
                        ) : undefined
                      }
                    >
                      {activeJob && (
                        <span className={uiStyles.metaText}>
                          Job <code>{activeJob.id}</code> · Attempt {activeJob.attempts}/
                          {activeJob.maxAttempts}
                        </span>
                      )}
                      {activeJob?.errorMessage && <span>Error: {activeJob.errorMessage}</span>}
                      {activeJob && activeJob.logs.length > 0 && (
                        <span className={uiStyles.metaText}>
                          Latest log: {activeJob.logs[activeJob.logs.length - 1]?.message}
                        </span>
                      )}
                    </StateNotice>
                  )}

                  {activeReport.staleContextWarning && (
                    <StateNotice
                      variant="warn"
                      title="Stale Context Warning"
                      actions={
                        <Link
                          className={buttonClassName({ size: 'sm' })}
                          href={`/workspaces/${encodeURIComponent(workspaceId)}/jobs`}
                        >
                          Sync &amp; Re-index
                        </Link>
                      }
                    >
                      {activeReport.staleContextWarning}
                    </StateNotice>
                  )}

                  {(activeReport.insufficientContext ||
                    activeReport.status === 'needs_more_context') && (
                    <StateNotice
                      variant="info"
                      title="Not Enough Grounded Context"
                      actions={
                        <Link
                          className={buttonClassName({ size: 'sm' })}
                          href={`/workspaces/${encodeURIComponent(workspaceId)}/${selectedRepos.length > 0 ? 'jobs' : 'github'}`}
                        >
                          {selectedRepos.length > 0 ? 'Check Sync Jobs' : 'Select Repositories'}
                        </Link>
                      }
                    >
                      ATLAS could not verify enough indexed repository context to confirm a root
                      cause or generate a safe patch without guessing.{' '}
                      {selectedRepos.length === 0
                        ? 'Select and index at least one GitHub repository first.'
                        : 'Ensure the target repository is selected and indexed, or supply more stack/log details.'}
                    </StateNotice>
                  )}

                  <details className={uiStyles.detailsBox}>
                    <summary className={uiStyles.detailsSummary}>
                      Submitted Diagnostic Context (Redacted)
                    </summary>
                    <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                      {activeReport.description && (
                        <div className={uiStyles.stack}>
                          <span className={uiStyles.metaText}>Description</span>
                          <p>{activeReport.description}</p>
                        </div>
                      )}
                      {activeReport.stackTrace && (
                        <div className={uiStyles.stack}>
                          <span className={uiStyles.metaText}>Stack Trace</span>
                          <CodeBlock>{activeReport.stackTrace}</CodeBlock>
                        </div>
                      )}
                      {activeReport.logs && (
                        <div className={uiStyles.stack}>
                          <span className={uiStyles.metaText}>Logs</span>
                          <CodeBlock>{activeReport.logs}</CodeBlock>
                        </div>
                      )}
                      {activeReport.testFailureOutput && (
                        <div className={uiStyles.stack}>
                          <span className={uiStyles.metaText}>Test Failure Output</span>
                          <CodeBlock>{activeReport.testFailureOutput}</CodeBlock>
                        </div>
                      )}
                    </div>
                  </details>
                </SectionCard>

                {/* 1. Observed Evidence */}
                <SectionCard
                  title={`1. Observed Evidence (${activeReport.observedEvidence.length})`}
                  headingLevel="h4"
                  ariaLabel="Observed Evidence"
                  description="Directly observed log lines, stack frames, test outputs, and cited code excerpts — strictly separated from hypotheses."
                  actions={<Badge variant="ok">Direct Facts</Badge>}
                >
                  {activeReport.observedEvidence.length === 0 ? (
                    <StateNotice variant="empty">
                      {isAnalyzingNow
                        ? 'Extracting observed evidence...'
                        : 'No observed evidence extracted yet. Click Run Analysis to inspect the diagnostics.'}
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Observed evidence items">
                      {activeReport.observedEvidence.map((item, idx) => (
                        <DataListItem key={`${activeReport.id}-ev-${idx}`} as="article">
                          <div className={uiStyles.row}>
                            <Badge variant="neutral">{getEvidenceKindLabel(item.kind)}</Badge>
                            <strong>{item.summary}</strong>
                          </div>
                          <CodeBlock>{item.excerpt}</CodeBlock>
                          {item.citation && (
                            <CitationList
                              scopeId={`${activeReport.id}-ev-${idx}`}
                              citations={[item.citation]}
                            />
                          )}
                        </DataListItem>
                      ))}
                    </DataList>
                  )}
                </SectionCard>

                {/* 2. Ranked Hypotheses */}
                <SectionCard
                  title={`2. Ranked Hypotheses (${activeFindings.length})`}
                  headingLevel="h4"
                  ariaLabel="Ranked Hypotheses"
                  description="Ranked candidate explanations with supporting/contradicting evidence and a verification step. Hypotheses are never presented as confirmed causes until you verify them."
                  actions={<Badge variant="warn">Hypotheses — Not Confirmed</Badge>}
                >
                  {activeFindings.length === 0 ? (
                    <StateNotice variant="empty">
                      {isAnalyzingNow
                        ? 'Generating ranked hypotheses...'
                        : 'No ranked hypotheses generated yet.'}
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Ranked hypotheses items">
                      {activeFindings.map((finding) => (
                        <DataListItem key={finding.id} as="article">
                          <div className={uiStyles.rowBetween}>
                            <div className={uiStyles.row}>
                              <Badge variant="accent">Hypothesis #{finding.rank}</Badge>
                              <strong>{finding.title}</strong>
                            </div>
                            <Badge variant="warn">
                              {Math.round(finding.confidence * 100)}% confidence
                            </Badge>
                          </div>

                          <p>{finding.hypothesis}</p>

                          <div className={uiStyles.gridTwo}>
                            <DataListItem>
                              <div className={uiStyles.rowBetween}>
                                <strong>Supporting Evidence</strong>
                                <Badge variant="ok">{finding.supportingEvidence.length}</Badge>
                              </div>
                              {finding.supportingEvidence.length === 0 ? (
                                <p className={uiStyles.mutedText}>None recorded.</p>
                              ) : (
                                <ul>
                                  {finding.supportingEvidence.map((ev, idx) => (
                                    <li key={`${finding.id}-sup-${idx}`}>{ev}</li>
                                  ))}
                                </ul>
                              )}
                            </DataListItem>

                            <DataListItem>
                              <div className={uiStyles.rowBetween}>
                                <strong>Contradicting / Caveat Evidence</strong>
                                <Badge variant="warn">{finding.contradictingEvidence.length}</Badge>
                              </div>
                              {finding.contradictingEvidence.length === 0 ? (
                                <p className={uiStyles.mutedText}>None recorded.</p>
                              ) : (
                                <ul>
                                  {finding.contradictingEvidence.map((ev, idx) => (
                                    <li key={`${finding.id}-con-${idx}`}>{ev}</li>
                                  ))}
                                </ul>
                              )}
                            </DataListItem>
                          </div>

                          <DataListItem>
                            <span>
                              <strong>How to Verify:</strong> {finding.verificationStep}
                            </span>
                          </DataListItem>

                          <CitationList scopeId={finding.id} citations={finding.citations} />
                        </DataListItem>
                      ))}
                    </DataList>
                  )}
                </SectionCard>

                {/* 3. Suggested Next Step */}
                <SectionCard
                  title="3. Suggested Next Step"
                  headingLevel="h4"
                  ariaLabel="Suggested Next Step"
                  description="Smallest diagnostic check or targeted verification to try first."
                >
                  {activeReport.suggestedNextStep ? (
                    <DataListItem>{activeReport.suggestedNextStep}</DataListItem>
                  ) : (
                    <StateNotice variant="empty">
                      {isAnalyzingNow
                        ? 'Determining smallest next verification step...'
                        : 'No suggested next step yet.'}
                    </StateNotice>
                  )}
                </SectionCard>

                {/* 4. Patch Preview */}
                <SectionCard
                  title={`4. Patch Preview (${activePatches.length})`}
                  headingLevel="h4"
                  ariaLabel="Patch Preview"
                  description="Unified diffs are anchored to a specific commit SHA and remain preview-only. Approving records human review; ATLAS never auto-applies patches or runs untrusted code."
                  actions={<Badge variant="neutral">Preview-Only · Never Auto-Applied</Badge>}
                >
                  {activePatches.length === 0 ? (
                    <StateNotice variant="empty">
                      {isAnalyzingNow
                        ? 'Checking if a grounded patch preview can be generated...'
                        : activeReport.insufficientContext
                          ? 'No patch preview generated because context was insufficient or repository scope was ambiguous.'
                          : 'No patch proposals generated for this bug report yet.'}
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Patch proposals">
                      {activePatches.map((patch) => {
                        const patchRepo = repoById.get(patch.repositoryId) ?? null;
                        const currentKnownSha = patchRepo?.lastKnownCommitSha ?? null;
                        const currentIndexedSha = patchRepo?.lastIndexedCommitSha ?? null;
                        const commitDrifted = Boolean(
                          (currentKnownSha && currentKnownSha !== patch.baseCommitSha) ||
                          (currentIndexedSha && currentIndexedSha !== patch.baseCommitSha),
                        );
                        const isStale = patch.status === 'stale' || commitDrifted;
                        const isMutatingThis = mutatingPatchId === patch.id;
                        const patchError = patchErrors[patch.id];

                        return (
                          <DataListItem key={patch.id} as="article">
                            <div className={uiStyles.rowBetween}>
                              <div className={uiStyles.stack}>
                                <div className={uiStyles.row}>
                                  <Badge variant={getPatchStatusBadgeVariant(patch.status)}>
                                    {patch.status.toUpperCase()}
                                  </Badge>
                                  <Badge
                                    variant={getVerificationBadgeVariant(patch.verificationStatus)}
                                  >
                                    Verification: {getVerificationLabel(patch.verificationStatus)}
                                  </Badge>
                                </div>
                                <strong>{patch.title}</strong>
                              </div>

                              <div className={uiStyles.stack}>
                                <span className={uiStyles.metaText}>
                                  Branch: <code>{patch.targetBranch}</code>
                                </span>
                                <span className={uiStyles.metaText}>
                                  Base SHA: <code>{patch.baseCommitSha}</code>
                                </span>
                              </div>
                            </div>

                            <p>{patch.summary}</p>

                            {isStale && (
                              <StateNotice variant="warn" title="Stale Patch Warning">
                                {patch.status === 'stale'
                                  ? 'This patch proposal has been marked STALE and cannot be approved. Regenerate to produce a fresh preview against the current commit SHA.'
                                  : `Repository HEAD/indexed commit (${shortSha(currentKnownSha ?? currentIndexedSha)}) has moved past baseCommitSha ${shortSha(patch.baseCommitSha)}. Regenerate before approving.`}
                              </StateNotice>
                            )}

                            {patch.verificationNotes && (
                              <div className={uiStyles.mutedText}>
                                <strong>Verification Notes:</strong> {patch.verificationNotes}
                              </div>
                            )}

                            {patch.affectedFiles.length > 0 && (
                              <div className={uiStyles.row}>
                                <span className={uiStyles.metaText}>Affected files:</span>
                                {patch.affectedFiles.map((file) => (
                                  <code key={file}>{file}</code>
                                ))}
                              </div>
                            )}

                            <CodeBlock ariaLabel={`Unified diff for ${patch.title}`}>
                              {patch.unifiedDiff}
                            </CodeBlock>

                            {(patch.reviewedAt || patch.reviewComment || patch.supersededById) && (
                              <div className={uiStyles.metaText}>
                                {patch.reviewedAt && (
                                  <span>Reviewed {formatDateTime(patch.reviewedAt)}</span>
                                )}
                                {patch.reviewComment && (
                                  <span> · Comment: &ldquo;{patch.reviewComment}&rdquo;</span>
                                )}
                                {patch.supersededById && (
                                  <span>
                                    {' '}
                                    · Superseded by <code>{patch.supersededById}</code>
                                  </span>
                                )}
                              </div>
                            )}

                            {patchError && <StateNotice variant="error">{patchError}</StateNotice>}

                            {canEdit && (
                              <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                                <FormField
                                  id={`patch-comment-${patch.id}`}
                                  label="Review Comment (optional)"
                                >
                                  <input
                                    id={`patch-comment-${patch.id}`}
                                    type="text"
                                    className={inputClassName()}
                                    value={reviewComments[patch.id] ?? ''}
                                    onChange={(event) =>
                                      setReviewComments((prev) => ({
                                        ...prev,
                                        [patch.id]: event.target.value,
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
                                    onClick={() => void handlePatchDecision(patch, 'approve')}
                                    disabled={
                                      isMutatingThis ||
                                      isStale ||
                                      patch.status === 'approved' ||
                                      patch.status === 'rejected'
                                    }
                                  >
                                    {isMutatingThis ? 'Working...' : 'Approve Preview'}
                                  </Button>

                                  <Button
                                    variant="danger"
                                    onClick={() => void handlePatchDecision(patch, 'reject')}
                                    disabled={
                                      isMutatingThis ||
                                      patch.status === 'stale' ||
                                      patch.status === 'rejected'
                                    }
                                  >
                                    Reject
                                  </Button>

                                  <Button
                                    onClick={() => void handleRegeneratePatch(patch)}
                                    disabled={isMutatingThis || isAnalyzingNow}
                                  >
                                    Regenerate Patch
                                  </Button>
                                </div>
                              </div>
                            )}

                            <ThreadedCommentsPanel
                              targetType="patch_proposal"
                              targetId={patch.id}
                              targetLabel={patch.title}
                              userRole={userRole}
                              members={workspaceMembers}
                              comments={
                                commentsByTarget[commentTargetKey('patch_proposal', patch.id)] ?? []
                              }
                              isLoading={
                                commentsLoadingByTarget[
                                  commentTargetKey('patch_proposal', patch.id)
                                ] ?? false
                              }
                              error={
                                commentsErrorByTarget[
                                  commentTargetKey('patch_proposal', patch.id)
                                ] ?? null
                              }
                              connectionState={socketState}
                              onSubmitComment={handleSubmitCollaborationComment}
                              onRefresh={() =>
                                void loadCommentsForTarget('patch_proposal', patch.id)
                              }
                            />
                          </DataListItem>
                        );
                      })}
                    </DataList>
                  )}
                </SectionCard>

                {/* 5. Multi-Agent Analysis Trace */}
                <SectionCard
                  title={`5. Multi-Agent Analysis Trace (${activeStageTraces.length})`}
                  headingLevel="h4"
                  ariaLabel="Multi-Agent Analysis Trace"
                  description="Bounded 4-stage pipeline (planner → retriever → analyst → reviewer) with zero tool/shell execution, zero auto-apply, and redacted stage summaries."
                  actions={
                    <div className={uiStyles.row}>
                      <Badge variant="neutral">planner → retriever → analyst → reviewer</Badge>
                      <Button
                        size="sm"
                        onClick={() => void handleReloadTraces(activeReport.id)}
                        disabled={isTracesLoading}
                      >
                        {isTracesLoading ? 'Loading...' : 'Reload Traces'}
                      </Button>
                    </div>
                  }
                >
                  {tracesError && <StateNotice variant="error">{tracesError}</StateNotice>}

                  {activeStageTraces.length === 0 ? (
                    <StateNotice variant={isAnalyzingNow ? 'info' : 'empty'} live={isAnalyzingNow}>
                      {isAnalyzingNow
                        ? 'Multi-agent analysis pipeline (planner → retriever → analyst → reviewer) is currently running. Stage traces will appear here once committed.'
                        : 'No multi-agent stage traces recorded for this report yet. Click Run Analysis to execute the bounded pipeline.'}
                    </StateNotice>
                  ) : (
                    <DataList ariaLabel="Multi-agent stage traces">
                      {activeStageTraces.map((trace) => {
                        const totalTokens =
                          (trace.promptTokens ?? 0) + (trace.completionTokens ?? 0);
                        return (
                          <DataListItem key={trace.id} as="article">
                            <div className={uiStyles.rowBetween}>
                              <div className={uiStyles.row}>
                                <Badge variant="accent">Stage {trace.stageOrder}</Badge>
                                <strong>{getStageLabel(trace.stageName)}</strong>
                                <code>{trace.stageName}</code>
                                <Badge variant={getStageStatusBadgeVariant(trace.status)}>
                                  {trace.status.toUpperCase()}
                                </Badge>
                              </div>
                              <span className={uiStyles.metaText}>
                                Run <code>{trace.runId}</code> · {formatDateTime(trace.createdAt)}
                              </span>
                            </div>

                            <div className={uiStyles.row}>
                              <span className={uiStyles.metaText}>
                                Model: <code>{trace.model ?? 'deterministic'}</code>
                              </span>
                              <span className={uiStyles.metaText}>
                                Tokens:{' '}
                                <code>
                                  prompt {trace.promptTokens ?? 0} / completion{' '}
                                  {trace.completionTokens ?? 0} (total {totalTokens})
                                </code>
                              </span>
                              <span className={uiStyles.metaText}>
                                Duration: <code>{trace.durationMs} ms</code>
                              </span>
                            </div>

                            {trace.validationWarnings.length > 0 && (
                              <StateNotice
                                variant="warn"
                                title={`Validation & Downgrade Warnings (${trace.validationWarnings.length})`}
                              >
                                <ul>
                                  {trace.validationWarnings.map((warning, idx) => (
                                    <li key={`${trace.id}-warn-${idx}`}>{warning}</li>
                                  ))}
                                </ul>
                              </StateNotice>
                            )}

                            <div className={uiStyles.gridTwo}>
                              <details className={uiStyles.detailsBox}>
                                <summary className={uiStyles.detailsSummary}>
                                  Redacted Input Summary
                                </summary>
                                <div className={uiStyles.dividerTop}>
                                  <CodeBlock
                                    ariaLabel={`Input summary for ${trace.stageName}`}
                                    maxHeight={240}
                                  >
                                    {formatTraceJson(trace.inputSummary)}
                                  </CodeBlock>
                                </div>
                              </details>

                              <details className={uiStyles.detailsBox}>
                                <summary className={uiStyles.detailsSummary}>
                                  Redacted Output Summary
                                </summary>
                                <div className={uiStyles.dividerTop}>
                                  <CodeBlock
                                    ariaLabel={`Output summary for ${trace.stageName}`}
                                    maxHeight={240}
                                  >
                                    {formatTraceJson(trace.outputSummary)}
                                  </CodeBlock>
                                </div>
                              </details>
                            </div>
                          </DataListItem>
                        );
                      })}
                    </DataList>
                  )}
                </SectionCard>

                <ThreadedCommentsPanel
                  targetType="bug_report"
                  targetId={activeReport.id}
                  targetLabel={activeReport.title}
                  userRole={userRole}
                  members={workspaceMembers}
                  comments={commentsByTarget[commentTargetKey('bug_report', activeReport.id)] ?? []}
                  isLoading={
                    commentsLoadingByTarget[commentTargetKey('bug_report', activeReport.id)] ??
                    false
                  }
                  error={
                    commentsErrorByTarget[commentTargetKey('bug_report', activeReport.id)] ?? null
                  }
                  connectionState={socketState}
                  onSubmitComment={handleSubmitCollaborationComment}
                  onRefresh={() => void loadCommentsForTarget('bug_report', activeReport.id)}
                />
              </>
            ) : null}
          </section>
        </div>
      </SectionCard>
    </AppShell>
  );
}

export default function WorkspaceBugsPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Bug Intelligence & Patch Preview" />
          <StateNotice variant="loading" title="Loading Bug Intelligence">
            Loading Bug Intelligence workspace...
          </StateNotice>
        </AppShell>
      }
    >
      <WorkspaceBugsContent workspaceId={workspaceId} />
    </Suspense>
  );
}
