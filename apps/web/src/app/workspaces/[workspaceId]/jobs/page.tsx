'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { jobStatusSchema, triggerRepoSyncSchema } from '@atlas/contracts';
import type {
  AuthSessionInfo,
  CollaborationCommentTargetType,
  GithubRepositorySummary,
  IndexingJobSummary,
  JobStatus,
  PresenceEntry,
  QueueMetricsSummary,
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
  DataTable,
  FormField,
  NotificationsPanel,
  PageHeader,
  SectionCard,
  StateNotice,
  WorkspacePresenceBar,
  buttonClassName,
  inputClassName,
  selectClassName,
  uiStyles,
  type BadgeVariant,
  type DataTableColumn,
} from '../../../../components';
import {
  CollaborationSocketError,
  createCollaborationSocketClient,
  type CollaborationConnectionState,
  type CollaborationSocketClient,
} from '../../../../lib/collaboration-socket';
import { createWorkspaceClient, getApiErrorInfo } from '../../../../lib/workspace-client';

const JOB_STATUS_OPTIONS: Array<{ value: '' | JobStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'QUEUED', label: 'Queued' },
  { value: 'PROCESSING', label: 'Processing' },
  { value: 'PAUSED', label: 'Paused' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const JOB_LIMIT_OPTIONS = [20, 50, 100] as const;

const JOBS_TABLE_COLUMNS: DataTableColumn[] = [
  { key: 'job', header: 'Job' },
  { key: 'repo', header: 'Repository / Branch' },
  { key: 'commit', header: 'Commit' },
  { key: 'status', header: 'Status' },
  { key: 'attempts', header: 'Attempts' },
  { key: 'queued', header: 'Queued' },
  { key: 'actions', header: 'Actions' },
];

function canControlJobs(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function getJobStatusBadgeVariant(status: JobStatus): BadgeVariant {
  if (status === 'COMPLETED' || status === 'PROCESSING') return 'ok';
  if (status === 'PAUSED') return 'warn';
  if (status === 'FAILED' || status === 'CANCELLED') return 'error';
  return 'neutral';
}

function getLogLevelBadgeVariant(level: 'info' | 'warn' | 'error'): BadgeVariant {
  if (level === 'error') return 'error';
  if (level === 'warn') return 'warn';
  return 'neutral';
}

function formatDateTime(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function formatDurationMs(value: number | null): string {
  if (value === null) return 'None';
  if (value < 1000) return `${value} ms`;
  const totalSeconds = Math.floor(value / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function shortSha(sha: string | null): string {
  if (!sha) return '—';
  return sha.slice(0, 7);
}

function WorkspaceJobsContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedRepos, setSelectedRepos] = useState<GithubRepositorySummary[]>([]);
  const [isReposLoading, setIsReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);

  const [metrics, setMetrics] = useState<QueueMetricsSummary | null>(null);
  const [isMetricsLoading, setIsMetricsLoading] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);

  const [triggerRepoId, setTriggerRepoId] = useState('');
  const [triggerBranch, setTriggerBranch] = useState('');
  const [triggerCommitSha, setTriggerCommitSha] = useState('');
  const [isTriggeringSync, setIsTriggeringSync] = useState(false);
  const [triggerFormError, setTriggerFormError] = useState<string | null>(null);

  const [jobs, setJobs] = useState<IndexingJobSummary[]>([]);
  const [jobsTotal, setJobsTotal] = useState(0);
  const [isJobsLoading, setIsJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'' | JobStatus>('');
  const [repositoryFilter, setRepositoryFilter] = useState('');
  const [limitFilter, setLimitFilter] = useState<number>(50);
  const jobsRequestRef = useRef(0);

  const [inspectedJob, setInspectedJob] = useState<IndexingJobSummary | null>(null);
  const [isInspectLoading, setIsInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [mutatingJobId, setMutatingJobId] = useState<string | null>(null);

  const [socketState, setSocketState] = useState<CollaborationConnectionState>('offline');
  const [presenceMembers, setPresenceMembers] = useState<PresenceEntry[]>([]);
  const [isPresenceLoading, setIsPresenceLoading] = useState(false);
  const [notifications, setNotifications] = useState<WorkspaceNotificationSummary[]>([]);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  const [isNotificationsLoading, setIsNotificationsLoading] = useState(false);
  const [notificationsError, setNotificationsError] = useState<string | null>(null);
  const socketClientRef = useRef<CollaborationSocketClient | null>(null);

  const userRole = workspace?.role ?? null;
  const hasControlPermission = canControlJobs(userRole);

  const repoById = useMemo(
    () => new Map(selectedRepos.map((repo) => [repo.id, repo])),
    [selectedRepos],
  );
  const activeSelectedRepo = useMemo(
    () => selectedRepos.find((repo) => repo.id === triggerRepoId) ?? null,
    [selectedRepos, triggerRepoId],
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
      setTriggerRepoId((current) => {
        if (current && collected.some((repo) => repo.id === current)) {
          return current;
        }
        return collected[0]?.id ?? '';
      });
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

  const loadMetrics = useCallback(async () => {
    if (!workspaceId) return;
    setIsMetricsLoading(true);
    setMetricsError(null);

    try {
      const result = await client.getQueueMetrics(workspaceId);
      setMetrics(result);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load queue metrics.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setMetricsError(info.message);
    } finally {
      setIsMetricsLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadJobs = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++jobsRequestRef.current;
    setIsJobsLoading(true);
    setJobsError(null);

    try {
      const result = await client.listJobs(workspaceId, {
        status: statusFilter || undefined,
        repositoryId: repositoryFilter || undefined,
        limit: limitFilter,
      });

      if (jobsRequestRef.current !== requestId) return;
      setJobs(result.items);
      setJobsTotal(result.total);
      setInspectedJob((current) => {
        if (!current) return null;
        return result.items.find((item) => item.id === current.id) ?? current;
      });
    } catch (error) {
      if (jobsRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load workspace jobs.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setJobsError(info.message);
    } finally {
      if (jobsRequestRef.current === requestId) {
        setIsJobsLoading(false);
      }
    }
  }, [client, handleUnauthenticated, limitFilter, repositoryFilter, statusFilter, workspaceId]);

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

  const isWorkspaceReady = Boolean(workspace) && !isInitialLoading;

  useEffect(() => {
    if (!isWorkspaceReady) return;
    void Promise.all([
      loadSelectedRepositories(),
      loadMetrics(),
      loadPresence(),
      loadNotifications(),
    ]);
  }, [isWorkspaceReady, loadSelectedRepositories, loadMetrics, loadPresence, loadNotifications]);

  useEffect(() => {
    if (!isWorkspaceReady) return;
    void loadJobs();
  }, [isWorkspaceReady, loadJobs]);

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
        let matchedInList = false;
        setJobs((prev) =>
          prev.map((job) => {
            if (job.id !== event.jobId) return job;
            matchedInList = true;
            return {
              ...job,
              status: event.status,
              attempts: event.attempts,
              maxAttempts: event.maxAttempts,
              errorCode: event.errorCode,
              errorMessage: event.errorMessage,
              updatedAt: event.updatedAt,
            };
          }),
        );
        setInspectedJob((prev) => {
          if (!prev || prev.id !== event.jobId) return prev;
          return {
            ...prev,
            status: event.status,
            attempts: event.attempts,
            maxAttempts: event.maxAttempts,
            errorCode: event.errorCode,
            errorMessage: event.errorMessage,
            updatedAt: event.updatedAt,
          };
        });
        void loadMetrics();
        if (
          !matchedInList ||
          event.status === 'COMPLETED' ||
          event.status === 'FAILED' ||
          event.status === 'CANCELLED'
        ) {
          void loadJobs();
        }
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
      socketClientRef.current = null;
      socket.disconnect();
      setSocketState('offline');
    };
  }, [isWorkspaceReady, workspaceId, handleUnauthenticated, loadMetrics, loadJobs]);

  const hasActiveJobs = useMemo(
    () => jobs.some((job) => job.status === 'QUEUED' || job.status === 'PROCESSING'),
    [jobs],
  );

  useEffect(() => {
    if (!workspace || isInitialLoading || !hasActiveJobs || socketState === 'live') {
      return;
    }
    const timer = setInterval(() => {
      void Promise.all([loadMetrics(), loadJobs()]);
    }, 4000);
    return () => clearInterval(timer);
  }, [workspace, isInitialLoading, hasActiveJobs, socketState, loadMetrics, loadJobs]);

  async function handleSignOut() {
    setIsSigningOut(true);
    setActionError(null);
    try {
      await client.logout();
      router.push('/login');
    } catch (error) {
      setActionError(getApiErrorInfo(error, 'Failed to sign out.').message);
    } finally {
      setIsSigningOut(false);
    }
  }

  async function handleRefreshAll() {
    await Promise.all([
      loadSelectedRepositories(),
      loadMetrics(),
      loadJobs(),
      loadPresence(),
      loadNotifications(),
    ]);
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
    _resourceId: string,
  ) {
    if (resourceType === 'bug_report' || resourceType === 'patch_proposal') {
      router.push(`/workspaces/${encodeURIComponent(workspaceId)}/bugs`);
    }
  }

  async function handleTriggerSync(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTriggerFormError(null);
    setActionError(null);
    setActionSuccess(null);

    if (!activeSelectedRepo || !activeSelectedRepo.selected) {
      setTriggerFormError('Select an authorized repository from the dropdown.');
      return;
    }

    const payload = {
      branch: triggerBranch.trim() ? triggerBranch.trim() : undefined,
      commitSha: triggerCommitSha.trim() ? triggerCommitSha.trim() : undefined,
    };

    const parsed = triggerRepoSyncSchema.safeParse(payload);
    if (!parsed.success) {
      setTriggerFormError(parsed.error.issues[0]?.message ?? 'Invalid sync parameters.');
      return;
    }

    setIsTriggeringSync(true);
    try {
      const result = await client.triggerRepositorySync(
        workspaceId,
        activeSelectedRepo.id,
        parsed.data,
      );
      setTriggerCommitSha('');
      setActionSuccess(
        result.deduplicated
          ? `Attached to existing active sync job ${result.job.id} for ${activeSelectedRepo.fullName} (${result.syncRun.targetBranch} @ ${shortSha(result.syncRun.targetCommitSha)}).`
          : `Queued sync job ${result.job.id} for ${activeSelectedRepo.fullName} (${result.syncRun.targetBranch} @ ${shortSha(result.syncRun.targetCommitSha)}).`,
      );
      setInspectedJob(result.job);
      await Promise.all([loadMetrics(), loadJobs()]);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to trigger repository sync.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setTriggerFormError(info.message);
    } finally {
      setIsTriggeringSync(false);
    }
  }

  async function handleInspectJob(job: IndexingJobSummary) {
    if (inspectedJob?.id === job.id) {
      setInspectedJob(null);
      setInspectError(null);
      return;
    }

    setInspectedJob(job);
    setInspectError(null);
    setIsInspectLoading(true);
    try {
      const fresh = await client.getJob(workspaceId, job.id);
      setInspectedJob(fresh);
      setJobs((prev) => prev.map((item) => (item.id === fresh.id ? fresh : item)));
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load job details.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setInspectError(info.message);
    } finally {
      setIsInspectLoading(false);
    }
  }

  async function handleRefreshInspectedJob() {
    if (!inspectedJob) return;
    setInspectError(null);
    setIsInspectLoading(true);
    try {
      const fresh = await client.getJob(workspaceId, inspectedJob.id);
      setInspectedJob(fresh);
      setJobs((prev) => prev.map((item) => (item.id === fresh.id ? fresh : item)));
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to refresh job details.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setInspectError(info.message);
    } finally {
      setIsInspectLoading(false);
    }
  }

  async function handleJobAction(job: IndexingJobSummary, action: 'pause' | 'resume' | 'cancel') {
    setActionError(null);
    setActionSuccess(null);
    setMutatingJobId(job.id);

    try {
      const updated =
        action === 'pause'
          ? await client.pauseJob(workspaceId, job.id)
          : action === 'resume'
            ? await client.resumeJob(workspaceId, job.id)
            : await client.cancelJob(workspaceId, job.id);

      setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      if (inspectedJob?.id === updated.id) {
        setInspectedJob(updated);
      }
      const actionLabel =
        action === 'pause'
          ? updated.status === 'PAUSED'
            ? 'Paused'
            : 'Requested pause for'
          : action === 'resume'
            ? 'Resumed'
            : updated.status === 'CANCELLED'
              ? 'Cancelled'
              : 'Requested cancellation for';
      setActionSuccess(`${actionLabel} job ${updated.id} (status: ${updated.status}).`);
      await loadMetrics();
    } catch (error) {
      const info = getApiErrorInfo(error, `Failed to ${action} job.`);
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setMutatingJobId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces" session={session} workspace={workspace}>
        <PageHeader title="Sync Jobs & Queue Monitor" />
        <StateNotice variant="loading" title="Loading Sync Jobs">
          Loading workspace session and job queue status...
        </StateNotice>
      </AppShell>
    );
  }

  if (isUnauthenticated) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Authentication Required" />
        <StateNotice
          variant="warn"
          title="Session expired"
          actions={
            <Link className={buttonClassName({ variant: 'primary', size: 'sm' })} href="/login">
              Go to Sign In
            </Link>
          }
        >
          Your session is missing or expired. Redirecting to the sign-in page...
        </StateNotice>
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
        <PageHeader title="Sync Jobs & Queue Monitor" />
        <StateNotice
          variant="error"
          title="Unable to load workspace jobs"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace jobs.'}
        </StateNotice>
      </AppShell>
    );
  }

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={workspace}
      activeSection="jobs"
      headerActions={
        <>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => void handleRefreshAll()}
            disabled={isMetricsLoading || isJobsLoading || isReposLoading}
          >
            Refresh
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => void handleSignOut()}
            disabled={isSigningOut}
          >
            {isSigningOut ? 'Signing out...' : 'Sign Out'}
          </Button>
        </>
      }
    >
      <PageHeader
        title={`Sync Jobs & Queue — ${workspace.name}`}
        meta={
          session ? (
            <>
              Signed in as <strong>{session.user.displayName}</strong> · Role:{' '}
              <code>{workspace.role}</code>
            </>
          ) : (
            <>
              Workspace role: <code>{workspace.role}</code>
            </>
          )
        }
        description="Trigger manual repository syncs, monitor queue depth and limits, and inspect redacted worker logs."
      />

      <StateNotice variant="info" title="Asynchronous Queue & Source Policy">
        <p>
          Only explicitly <code>selected</code> GitHub repositories can be synchronized. Jobs run
          asynchronously in BullMQ workers with per-workspace concurrency limits, incremental commit
          diffing, deduplication, and backpressure protection.
        </p>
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

      {actionSuccess ? (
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
      ) : null}

      {actionError ? (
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
      ) : null}

      <SectionCard
        title="Queue Metrics & Limits"
        description="Live depth, execution counts, and configured worker limits for this workspace."
        busy={isMetricsLoading && !metrics}
        actions={
          <Button size="sm" onClick={() => void loadMetrics()} disabled={isMetricsLoading}>
            {isMetricsLoading ? 'Refreshing...' : 'Refresh Metrics'}
          </Button>
        }
      >
        {metricsError ? (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadMetrics()}>
                Retry
              </Button>
            }
          >
            {metricsError}
          </StateNotice>
        ) : null}

        {isMetricsLoading && !metrics ? (
          <StateNotice variant="loading">Loading queue metrics...</StateNotice>
        ) : metrics ? (
          <>
            <div className={uiStyles.gridMetrics}>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Queued</span>
                <strong className={uiStyles.metricValue}>{metrics.queued}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Running (Processing)</span>
                <strong className={uiStyles.metricValue}>{metrics.processing}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Paused</span>
                <strong className={uiStyles.metricValue}>{metrics.paused}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Completed</span>
                <strong className={uiStyles.metricValue}>{metrics.completed}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Failed</span>
                <strong className={uiStyles.metricValue}>{metrics.failed}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Cancelled</span>
                <strong className={uiStyles.metricValue}>{metrics.cancelled}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Retried Jobs</span>
                <strong className={uiStyles.metricValue}>{metrics.retried}</strong>
              </div>
              <div className={uiStyles.metricTile}>
                <span className={uiStyles.metricLabel}>Oldest Queued Age</span>
                <strong className={uiStyles.metricValue}>
                  {formatDurationMs(metrics.oldestQueuedJobAgeMs)}
                </strong>
              </div>
            </div>

            <div aria-label="Configured queue limits">
              <DataListItem>
                <strong>Configured Limits</strong>
                <div className={uiStyles.row}>
                  <span className={uiStyles.metaText}>
                    Sync concurrency: <code>{metrics.limits.maxConcurrentRepoSyncs}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Index workers: <code>{metrics.limits.maxIndexingWorkers}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Workspace sync limit:{' '}
                    <code>{metrics.limits.maxConcurrentSyncPerWorkspace}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Per-repo index limit: <code>{metrics.limits.maxConcurrentIndexPerRepo}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Queue depth (workspace / global):{' '}
                    <code>
                      {metrics.limits.maxQueueDepthPerWorkspace} /{' '}
                      {metrics.limits.maxQueueDepthGlobal}
                    </code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Max retries: <code>{metrics.limits.maxJobRetries}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Job timeout: <code>{formatDurationMs(metrics.limits.jobTimeoutMs)}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Max file size: <code>{formatBytes(metrics.limits.maxFileSizeBytes)}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Max files / job: <code>{metrics.limits.maxFilesPerJob}</code>
                  </span>
                  <span className={uiStyles.metaText}>
                    Max total / job: <code>{formatBytes(metrics.limits.maxTotalBytesPerJob)}</code>
                  </span>
                </div>
              </DataListItem>
            </div>
          </>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Trigger Manual Repository Sync"
        description="Select a single opted-in repository to enqueue an asynchronous sync & incremental indexing run. Unselected repositories are excluded."
      >
        {reposError ? (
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
        ) : null}

        {isReposLoading && selectedRepos.length === 0 ? (
          <StateNotice variant="loading">Loading selected repositories...</StateNotice>
        ) : selectedRepos.length === 0 ? (
          <StateNotice
            variant="empty"
            actions={
              <Link
                className={buttonClassName({ variant: 'primary', size: 'sm' })}
                href={`/workspaces/${encodeURIComponent(workspaceId)}/github`}
              >
                Select Repositories
              </Link>
            }
          >
            No repositories are currently selected for this workspace. Select a repository first to
            trigger a sync.
          </StateNotice>
        ) : !hasControlPermission ? (
          <p className={uiStyles.mutedText}>
            Viewers have read-only access and cannot trigger repository syncs.
          </p>
        ) : (
          <form className={uiStyles.stack} onSubmit={handleTriggerSync} noValidate>
            {triggerFormError ? (
              <StateNotice variant="error">{triggerFormError}</StateNotice>
            ) : null}

            <div className={uiStyles.gridTwo}>
              <FormField id="sync-repository-select" label="Selected Repository">
                <select
                  id="sync-repository-select"
                  className={selectClassName()}
                  value={triggerRepoId}
                  onChange={(event) => {
                    setTriggerRepoId(event.target.value);
                    setTriggerFormError(null);
                  }}
                  disabled={isTriggeringSync}
                >
                  {selectedRepos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.fullName} ({repo.defaultBranch})
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="sync-branch-input" label="Branch (optional)">
                <input
                  id="sync-branch-input"
                  type="text"
                  className={inputClassName()}
                  value={triggerBranch}
                  onChange={(event) => setTriggerBranch(event.target.value)}
                  placeholder={activeSelectedRepo?.defaultBranch ?? 'main'}
                  maxLength={255}
                  disabled={isTriggeringSync}
                />
              </FormField>

              <FormField id="sync-commit-sha-input" label="Commit SHA (optional)">
                <input
                  id="sync-commit-sha-input"
                  type="text"
                  className={inputClassName()}
                  value={triggerCommitSha}
                  onChange={(event) => setTriggerCommitSha(event.target.value)}
                  placeholder="7-64 hex characters (defaults to branch head)"
                  maxLength={64}
                  disabled={isTriggeringSync}
                />
              </FormField>
            </div>

            <div className={uiStyles.row}>
              <Button
                type="submit"
                variant="primary"
                disabled={isTriggeringSync || !activeSelectedRepo}
              >
                {isTriggeringSync ? 'Queueing Sync...' : 'Trigger Sync'}
              </Button>
              {activeSelectedRepo?.lastIndexedCommitSha ? (
                <span className={uiStyles.metaText}>
                  Last indexed commit:{' '}
                  <code>{shortSha(activeSelectedRepo.lastIndexedCommitSha)}</code>
                </span>
              ) : null}
            </div>
          </form>
        )}
      </SectionCard>

      <SectionCard
        title={`Background Jobs (${jobsTotal})`}
        description="Monitor sync, indexing, and analysis jobs; inspect sanitized logs; or pause, resume, and cancel active work."
        busy={isJobsLoading && jobs.length === 0}
        actions={
          <Button size="sm" onClick={() => void loadJobs()} disabled={isJobsLoading}>
            {isJobsLoading ? 'Loading...' : 'Reload Jobs'}
          </Button>
        }
      >
        <div className={`${uiStyles.row} ${uiStyles.dividerTop}`}>
          <div style={{ minWidth: 160 }}>
            <FormField id="jobs-status-filter" label="Status">
              <select
                id="jobs-status-filter"
                className={selectClassName()}
                value={statusFilter}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val === '') {
                    setStatusFilter('');
                    return;
                  }
                  const parsed = jobStatusSchema.safeParse(val);
                  if (parsed.success) {
                    setStatusFilter(parsed.data);
                  }
                }}
              >
                {JOB_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value || 'ALL'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <div style={{ minWidth: 220, flex: '1 1 220px' }}>
            <FormField id="jobs-repo-filter" label="Repository">
              <select
                id="jobs-repo-filter"
                className={selectClassName()}
                value={repositoryFilter}
                onChange={(event) => setRepositoryFilter(event.target.value)}
              >
                <option value="">All workspace repositories</option>
                {selectedRepos.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.fullName}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <div style={{ minWidth: 100 }}>
            <FormField id="jobs-limit-filter" label="Limit">
              <select
                id="jobs-limit-filter"
                className={selectClassName()}
                value={limitFilter}
                onChange={(event) => setLimitFilter(Number(event.target.value))}
              >
                {JOB_LIMIT_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </FormField>
          </div>
        </div>

        {jobsError ? (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadJobs()}>
                Retry
              </Button>
            }
          >
            {jobsError}
          </StateNotice>
        ) : null}

        {isJobsLoading && jobs.length === 0 ? (
          <StateNotice variant="loading">Loading background jobs...</StateNotice>
        ) : jobs.length === 0 ? (
          <StateNotice variant="empty">
            {statusFilter || repositoryFilter
              ? 'No jobs match the selected filters.'
              : 'No background jobs recorded for this workspace yet. Trigger a manual sync above to get started.'}
          </StateNotice>
        ) : (
          <DataTable
            caption="Workspace background jobs"
            columns={JOBS_TABLE_COLUMNS}
            rows={jobs.map((job) => {
              const repo = job.repositoryId ? repoById.get(job.repositoryId) : undefined;
              const isMutating = mutatingJobId === job.id;
              const canPause =
                hasControlPermission &&
                (job.status === 'QUEUED' || job.status === 'PROCESSING') &&
                !job.pauseRequested &&
                !job.cancelRequested;
              const canResume = hasControlPermission && job.status === 'PAUSED';
              const canCancel =
                hasControlPermission &&
                (job.status === 'QUEUED' ||
                  job.status === 'PROCESSING' ||
                  job.status === 'PAUSED') &&
                !job.cancelRequested;
              const isInspected = inspectedJob?.id === job.id;

              return (
                <tr
                  key={job.id}
                  style={isInspected ? { background: 'var(--accent-subtle)' } : undefined}
                >
                  <td>
                    <div>
                      <Badge variant="neutral">{job.jobType}</Badge>
                    </div>
                    <div className={uiStyles.metaText}>
                      <code>{job.id}</code>
                    </div>
                  </td>

                  <td>
                    <div>
                      <strong>{repo ? repo.fullName : (job.repositoryId ?? 'Workspace')}</strong>
                    </div>
                    <div className={uiStyles.metaText}>
                      Branch: <code>{job.branch ?? '—'}</code>
                    </div>
                  </td>

                  <td>
                    <code title={job.commitSha ?? undefined}>{shortSha(job.commitSha)}</code>
                  </td>

                  <td>
                    <Badge variant={getJobStatusBadgeVariant(job.status)}>{job.status}</Badge>
                    {job.pauseRequested && job.status === 'PROCESSING' ? (
                      <div className={uiStyles.metaText}>Pause requested</div>
                    ) : null}
                    {job.cancelRequested && job.status !== 'CANCELLED' ? (
                      <div className={uiStyles.metaText}>Cancel requested</div>
                    ) : null}
                    {job.isPermanentFailure ? (
                      <div className={uiStyles.metaText}>Permanent failure</div>
                    ) : null}
                  </td>

                  <td>
                    <code>
                      {job.attempts} / {job.maxAttempts}
                    </code>
                    {job.nextRetryAt ? (
                      <div className={uiStyles.metaText}>
                        Retry: {formatDateTime(job.nextRetryAt)}
                      </div>
                    ) : null}
                  </td>

                  <td>
                    <div>{formatDateTime(job.queuedAt)}</div>
                    {job.completedAt ? (
                      <div className={uiStyles.metaText}>
                        Done: {formatDateTime(job.completedAt)}
                      </div>
                    ) : null}
                  </td>

                  <td>
                    <div className={uiStyles.row}>
                      <Button size="sm" onClick={() => void handleInspectJob(job)}>
                        {isInspected ? 'Hide Logs' : 'Inspect'}
                      </Button>

                      {canPause ? (
                        <Button
                          size="sm"
                          onClick={() => void handleJobAction(job, 'pause')}
                          disabled={isMutating}
                        >
                          {isMutating ? '...' : 'Pause'}
                        </Button>
                      ) : null}

                      {canResume ? (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => void handleJobAction(job, 'resume')}
                          disabled={isMutating}
                        >
                          {isMutating ? '...' : 'Resume'}
                        </Button>
                      ) : null}

                      {canCancel ? (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => void handleJobAction(job, 'cancel')}
                          disabled={isMutating}
                        >
                          {isMutating ? '...' : 'Cancel'}
                        </Button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          />
        )}
      </SectionCard>

      {inspectedJob ? (
        <SectionCard
          ariaLabel="Job error and log inspector"
          title={
            <>
              Job Inspector — <code>{inspectedJob.id}</code>
            </>
          }
          description={
            <span className={uiStyles.row}>
              <span>
                Type: <code>{inspectedJob.jobType}</code>
              </span>
              <span>Status:</span>
              <Badge variant={getJobStatusBadgeVariant(inspectedJob.status)}>
                {inspectedJob.status}
              </Badge>
              <span>
                Generation: <code>g{inspectedJob.dispatchGeneration}</code>
              </span>
            </span>
          }
          busy={isInspectLoading}
          actions={
            <>
              <Button
                size="sm"
                onClick={() => void handleRefreshInspectedJob()}
                disabled={isInspectLoading}
              >
                {isInspectLoading ? 'Refreshing...' : 'Refresh Job'}
              </Button>
              <Button size="sm" onClick={() => setInspectedJob(null)}>
                Close
              </Button>
            </>
          }
        >
          {inspectError ? <StateNotice variant="error">{inspectError}</StateNotice> : null}

          <DataListItem>
            <div className={uiStyles.metaText}>
              Idempotency Key: <code>{inspectedJob.idempotencyKey}</code>
            </div>
            <div className={uiStyles.metaText}>
              BullMQ Job ID: <code>{inspectedJob.bullmqJobId ?? '—'}</code> · Sync Run:{' '}
              <code>{inspectedJob.syncRunId ?? '—'}</code>
            </div>
            <div className={uiStyles.metaText}>
              Started: {formatDateTime(inspectedJob.startedAt)} · Completed:{' '}
              {formatDateTime(inspectedJob.completedAt)} · Last Heartbeat:{' '}
              {formatDateTime(inspectedJob.lastHeartbeatAt)}
            </div>
          </DataListItem>

          {inspectedJob.errorCode || inspectedJob.errorMessage ? (
            <div role="region" aria-label="Sanitized job error">
              <StateNotice
                variant="error"
                title={
                  <>
                    Sanitized Error{inspectedJob.errorCode ? ` (${inspectedJob.errorCode})` : ''}
                    {inspectedJob.isPermanentFailure ? ' — Permanent Failure (Not Retried)' : ''}
                  </>
                }
              >
                <CodeBlock ariaLabel="Sanitized job error output">
                  {inspectedJob.errorMessage ?? 'No error message recorded.'}
                </CodeBlock>
              </StateNotice>
            </div>
          ) : null}

          <div className={uiStyles.stack}>
            <h3>Redacted Job Logs ({inspectedJob.logs.length})</h3>
            {inspectedJob.logs.length === 0 ? (
              <StateNotice variant="empty">No log entries recorded for this job yet.</StateNotice>
            ) : (
              <DataList ariaLabel="Redacted job logs" scrollable maxHeight={320}>
                {inspectedJob.logs.map((entry, idx) => (
                  <DataListItem key={`${entry.timestamp}-${entry.event}-${idx}`}>
                    <div className={uiStyles.rowBetween}>
                      <div className={uiStyles.row}>
                        <Badge variant={getLogLevelBadgeVariant(entry.level)}>{entry.level}</Badge>
                        <code>{entry.event}</code>
                      </div>
                      <span className={uiStyles.metaText}>{formatDateTime(entry.timestamp)}</span>
                    </div>
                    <CodeBlock ariaLabel={`Log entry ${entry.event}`}>{entry.message}</CodeBlock>
                  </DataListItem>
                ))}
              </DataList>
            )}
          </div>
        </SectionCard>
      ) : null}
    </AppShell>
  );
}

export default function WorkspaceJobsPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Sync Jobs & Queue Monitor" />
          <StateNotice variant="loading">Loading sync jobs page...</StateNotice>
        </AppShell>
      }
    >
      <WorkspaceJobsContent workspaceId={workspaceId} />
    </Suspense>
  );
}
