'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  completeGithubOAuthSchema,
  linkGithubInstallationSchema,
  syncPolicyModeSchema,
  updateRepositorySyncPolicySchema,
} from '@atlas/contracts';
import type {
  AuthSessionInfo,
  GithubInstallationStatus,
  GithubRepositorySummary,
  GithubStatusResponse,
  IntegrationStatus,
  PaginatedResponse,
  SyncPolicyMode,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AppShell,
  Badge,
  Button,
  DataList,
  DataListItem,
  FormField,
  PageHeader,
  SectionCard,
  StateNotice,
  buttonClassName,
  checkboxLabelClassName,
  inputClassName,
  selectClassName,
  uiStyles,
  type BadgeVariant,
} from '../../../../components';
import { createWorkspaceClient, getApiErrorInfo } from '../../../../lib/workspace-client';

const SYNC_POLICY_OPTIONS: Array<{ value: SyncPolicyMode; label: string }> = [
  { value: 'manual', label: 'Manual' },
  { value: 'webhook', label: 'Webhook (auto-sync on push)' },
  { value: 'scheduled', label: 'Scheduled (cron)' },
];

const PER_PAGE_OPTIONS = [10, 20, 30, 50] as const;

type DisconnectConfirmationState =
  { scope: 'all' } | { scope: 'installation'; installationId: string; accountLogin: string } | null;

function canManageGithub(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

function canManageRepositories(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function getStatusBadgeVariant(
  status: IntegrationStatus | GithubInstallationStatus | 'DISCONNECTED',
): BadgeVariant {
  if (status === 'ACTIVE') return 'ok';
  if (status === 'SUSPENDED') return 'warn';
  return 'error';
}

function formatDateTime(value: string | null): string {
  if (!value) return 'Never';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function shortSha(sha: string | null): string | null {
  if (!sha) return null;
  return sha.slice(0, 7);
}

function WorkspaceGithubContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);
  const [status, setStatus] = useState<GithubStatusResponse | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [isStartingOAuth, setIsStartingOAuth] = useState(false);
  const [isCompletingOAuth, setIsCompletingOAuth] = useState(false);
  const handledOAuthPairRef = useRef<string | null>(null);

  const [installationIdInput, setInstallationIdInput] = useState('');
  const [isLinkingInstallation, setIsLinkingInstallation] = useState(false);
  const [installationFormError, setInstallationFormError] = useState<string | null>(null);

  const [disconnectConfirm, setDisconnectConfirm] = useState<DisconnectConfirmationState>(null);
  const [isDisconnecting, setIsDisconnecting] = useState(false);

  const [repoPageData, setRepoPageData] =
    useState<PaginatedResponse<GithubRepositorySummary> | null>(null);
  const [isReposLoading, setIsReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState<number>(20);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [installationFilter, setInstallationFilter] = useState('');
  const reposRequestRef = useRef(0);

  const [updatingSelectionRepoId, setUpdatingSelectionRepoId] = useState<string | null>(null);
  const [updatingPolicyRepoId, setUpdatingPolicyRepoId] = useState<string | null>(null);
  const [cronDrafts, setCronDrafts] = useState<Record<string, string>>({});

  const userRole = workspace?.role ?? null;
  const hasManagePermission = canManageGithub(userRole);
  const hasRepoPermission = canManageRepositories(userRole);

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadRepositories = useCallback(
    async (options: { refresh?: boolean; targetPage?: number } = {}) => {
      if (!workspaceId) return;
      const requestId = ++reposRequestRef.current;
      const nextPage = options.targetPage ?? page;
      setIsReposLoading(true);
      setReposError(null);

      try {
        const result = await client.listGithubRepositories(workspaceId, {
          page: nextPage,
          perPage,
          selectedOnly: selectedOnly || undefined,
          refresh: options.refresh || undefined,
          search: appliedSearch.trim() ? appliedSearch.trim() : undefined,
          installationId: installationFilter || undefined,
        });

        if (reposRequestRef.current !== requestId) return;
        setRepoPageData(result);
        setCronDrafts((prev) => {
          const next = { ...prev };
          for (const repo of result.items) {
            if (next[repo.id] === undefined) {
              next[repo.id] = repo.scheduleCron ?? '';
            }
          }
          return next;
        });
      } catch (error) {
        if (reposRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load GitHub repositories.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setReposError(info.message);
      } finally {
        if (reposRequestRef.current === requestId) {
          setIsReposLoading(false);
        }
      }
    },
    [
      appliedSearch,
      client,
      handleUnauthenticated,
      installationFilter,
      page,
      perPage,
      selectedOnly,
      workspaceId,
    ],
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
      const [me, workspaces, githubStatus] = await Promise.all([
        client.me(),
        client.listWorkspaces(),
        client.getGithubStatus(workspaceId),
      ]);

      setSession(me);
      const matchedWorkspace = workspaces.find((ws) => ws.id === workspaceId) ?? null;
      if (!matchedWorkspace) {
        setPageError('Workspace not found or you no longer have access to it.');
        setWorkspace(null);
        setStatus(null);
        return;
      }

      setWorkspace(matchedWorkspace);
      setStatus(githubStatus);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load GitHub integration status.');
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
    void loadRepositories();
  }, [workspace, isInitialLoading, loadRepositories]);

  useEffect(() => {
    if (!workspaceId || isInitialLoading || isUnauthenticated || !workspace) {
      return;
    }

    const oauthError = searchParams.get('error');
    const oauthErrorDescription = searchParams.get('error_description');
    if (oauthError) {
      const key = `err:${oauthError}:${oauthErrorDescription ?? ''}`;
      if (handledOAuthPairRef.current === key) return;
      handledOAuthPairRef.current = key;
      setActionError(
        oauthErrorDescription
          ? `GitHub OAuth failed: ${oauthErrorDescription}`
          : `GitHub OAuth failed (${oauthError}).`,
      );
      router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/github`);
      return;
    }

    const code = searchParams.get('code');
    const state = searchParams.get('state');
    if (!code || !state) return;

    const pairKey = `${code}:${state}`;
    if (handledOAuthPairRef.current === pairKey) return;
    handledOAuthPairRef.current = pairKey;

    const redirectUri = `${window.location.origin}/workspaces/${encodeURIComponent(workspaceId)}/github`;
    const parsed = completeGithubOAuthSchema.safeParse({ code, state, redirectUri });
    if (!parsed.success) {
      setActionError(
        parsed.error.issues[0]?.message ?? 'Invalid GitHub OAuth callback parameters.',
      );
      router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/github`);
      return;
    }

    let cancelled = false;
    setIsCompletingOAuth(true);
    setActionError(null);
    setActionSuccess(null);

    void (async () => {
      try {
        const integration = await client.completeGithubOAuth(workspaceId, parsed.data);
        if (cancelled) return;
        setActionSuccess(
          `Connected GitHub account @${integration.providerLogin}. Link a GitHub App installation ID below to catalog repositories.`,
        );
        const updatedStatus = await client.getGithubStatus(workspaceId);
        if (!cancelled) {
          setStatus(updatedStatus);
        }
      } catch (error) {
        if (cancelled) return;
        const info = getApiErrorInfo(error, 'Failed to complete GitHub OAuth authorization.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setActionError(info.message);
      } finally {
        if (!cancelled) {
          setIsCompletingOAuth(false);
          router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/github`);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    client,
    handleUnauthenticated,
    isInitialLoading,
    isUnauthenticated,
    router,
    searchParams,
    workspace,
    workspaceId,
  ]);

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

  async function handleStartOAuth() {
    setActionError(null);
    setActionSuccess(null);
    setIsStartingOAuth(true);

    try {
      const redirectUri = `${window.location.origin}/workspaces/${encodeURIComponent(workspaceId)}/github`;
      const result = await client.startGithubOAuth(workspaceId, { redirectUri });
      window.location.assign(result.authorizeUrl);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to start GitHub OAuth flow.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
      setIsStartingOAuth(false);
    }
  }

  async function handleLinkInstallation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setInstallationFormError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = linkGithubInstallationSchema.safeParse({
      installationId: installationIdInput,
    });
    if (!parsed.success) {
      setInstallationFormError(
        parsed.error.issues[0]?.message ?? 'Enter a valid numeric GitHub installation ID.',
      );
      return;
    }

    setIsLinkingInstallation(true);
    try {
      const linked = await client.linkGithubInstallation(workspaceId, parsed.data);
      setInstallationIdInput('');
      setActionSuccess(
        `Linked GitHub App installation ${linked.installationId} (${linked.accountLogin}). Repositories default to unselected and Manual sync.`,
      );
      const updatedStatus = await client.getGithubStatus(workspaceId);
      setStatus(updatedStatus);
      setPage(1);
      await loadRepositories({ targetPage: 1 });
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to link GitHub App installation.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setInstallationFormError(info.message);
    } finally {
      setIsLinkingInstallation(false);
    }
  }

  async function handleConfirmDisconnect() {
    if (!disconnectConfirm) return;
    setIsDisconnecting(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const payload =
        disconnectConfirm.scope === 'installation'
          ? { installationId: disconnectConfirm.installationId }
          : {};
      const nextStatus = await client.disconnectGithub(workspaceId, payload);
      setStatus(nextStatus);
      setDisconnectConfirm(null);
      setActionSuccess(
        disconnectConfirm.scope === 'installation'
          ? `Disconnected installation ${disconnectConfirm.accountLogin} (${disconnectConfirm.installationId}) and cancelled pending syncs.`
          : 'Disconnected GitHub integration, cleared stored tokens, and cancelled all pending workspace syncs.',
      );
      if (
        disconnectConfirm.scope === 'installation' &&
        installationFilter === disconnectConfirm.installationId
      ) {
        setInstallationFilter('');
      }
      await loadRepositories({ targetPage: 1 });
      setPage(1);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to disconnect GitHub integration.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setIsDisconnecting(false);
    }
  }

  async function handleToggleSelection(repo: GithubRepositorySummary) {
    setActionError(null);
    setActionSuccess(null);
    setUpdatingSelectionRepoId(repo.id);

    try {
      const updated = await client.updateGithubRepositorySelection(workspaceId, repo.id, {
        selected: !repo.selected,
      });

      setRepoPageData((prev) => {
        if (!prev) return prev;
        const nextItems =
          selectedOnly && !updated.selected
            ? prev.items.filter((item) => item.id !== updated.id)
            : prev.items.map((item) => (item.id === updated.id ? updated : item));
        return {
          ...prev,
          items: nextItems,
        };
      });

      const updatedStatus = await client.getGithubStatus(workspaceId);
      setStatus(updatedStatus);
      setActionSuccess(
        updated.selected
          ? `Selected ${updated.fullName} for ATLAS indexing.`
          : `Deselected ${updated.fullName}. Indexing is stopped and retention cleanup is scheduled.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to update repository selection.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setUpdatingSelectionRepoId(null);
    }
  }

  async function handleUpdateSyncPolicy(
    repo: GithubRepositorySummary,
    nextMode: SyncPolicyMode,
    nextCron?: string | null,
  ) {
    setActionError(null);
    setActionSuccess(null);

    const parsedMode = syncPolicyModeSchema.safeParse(nextMode);
    if (!parsedMode.success) {
      setActionError('Invalid sync policy mode.');
      return;
    }

    const scheduleCron =
      parsedMode.data === 'scheduled'
        ? nextCron !== undefined
          ? nextCron?.trim() || null
          : (cronDrafts[repo.id] ?? repo.scheduleCron ?? '').trim() || null
        : null;

    const validation = updateRepositorySyncPolicySchema.safeParse({
      mode: parsedMode.data,
      scheduleCron,
    });
    if (!validation.success) {
      setActionError(validation.error.issues[0]?.message ?? 'Invalid sync policy input.');
      return;
    }

    setUpdatingPolicyRepoId(repo.id);
    try {
      const updatedPolicy = await client.updateGithubRepositorySyncPolicy(
        workspaceId,
        repo.id,
        validation.data,
      );

      setRepoPageData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((item) =>
            item.id === repo.id
              ? {
                  ...item,
                  syncPolicyMode: updatedPolicy.mode,
                  scheduleCron: updatedPolicy.scheduleCron,
                  autoSyncOnWebhook: updatedPolicy.autoSyncOnWebhook,
                }
              : item,
          ),
        };
      });
      setCronDrafts((prev) => ({
        ...prev,
        [repo.id]: updatedPolicy.scheduleCron ?? '',
      }));
      setActionSuccess(
        `Updated sync policy for ${repo.fullName} to ${updatedPolicy.mode.toUpperCase()}.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to update repository sync policy.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setUpdatingPolicyRepoId(null);
    }
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setAppliedSearch(searchInput);
  }

  function handleClearFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setSelectedOnly(false);
    setInstallationFilter('');
    setPage(1);
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces" session={session} workspace={workspace}>
        <PageHeader title="GitHub Integration" />
        <StateNotice variant="loading" title="Loading GitHub Integration">
          Loading workspace GitHub connection status and authorized repositories...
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

  if (pageError || !workspace || !status) {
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
        <PageHeader title="GitHub Integration" />
        <StateNotice
          variant="error"
          title="Unable to load GitHub integration"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace GitHub integration.'}
        </StateNotice>
      </AppShell>
    );
  }

  const integration = status.integration;
  const activeInstallations = status.installations.filter((inst) => inst.status === 'ACTIVE');
  const installationById = new Map(status.installations.map((inst) => [inst.id, inst]));
  const hasFilters = Boolean(appliedSearch || selectedOnly || installationFilter);

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={workspace}
      activeSection="github"
      headerActions={
        <>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => {
              void loadOverview();
              void loadRepositories();
            }}
            disabled={isInitialLoading || isReposLoading}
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
        title={`GitHub Integration — ${workspace.name}`}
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
        description="Connect GitHub OAuth, link authorized GitHub App installations, and explicitly select repositories for indexing."
        actions={
          <Button
            size="sm"
            onClick={() => {
              void loadOverview();
              void loadRepositories();
            }}
            disabled={isInitialLoading || isReposLoading}
          >
            Reload Status
          </Button>
        }
      />

      <StateNotice variant="info" title="GitHub-Only Source Policy">
        <p>
          ATLAS only accesses repositories from your authenticated GitHub account via an authorized
          GitHub App installation, and only indexes repositories you{' '}
          <strong>explicitly select</strong>. Newly cataloged repositories default to{' '}
          <code>unselected</code> and <code>manual</code> sync.
        </p>
      </StateNotice>

      {isCompletingOAuth ? (
        <StateNotice variant="loading" title="Completing OAuth Authorization">
          Completing GitHub OAuth authorization callback...
        </StateNotice>
      ) : null}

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

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="OAuth Connection Status"
          actions={
            <Badge
              variant={getStatusBadgeVariant(
                status.connected && integration ? integration.status : 'DISCONNECTED',
              )}
            >
              {status.connected && integration ? integration.status : 'DISCONNECTED'}
            </Badge>
          }
        >
          {integration ? (
            <div className={uiStyles.stack}>
              <div>
                <span className={uiStyles.mutedText}>GitHub Account:</span>{' '}
                <strong>@{integration.providerLogin}</strong>{' '}
                <span className={uiStyles.metaText}>
                  (ID: <code>{integration.providerAccountId}</code>)
                </span>
              </div>
              <div className={uiStyles.row}>
                <span className={uiStyles.mutedText}>Scopes:</span>
                {integration.scopes.length > 0 ? (
                  integration.scopes.map((scope) => <code key={scope}>{scope}</code>)
                ) : (
                  <span className={uiStyles.mutedText}>Default OAuth app scopes</span>
                )}
              </div>
              <div className={uiStyles.mutedText}>
                Selected repositories: <strong>{status.selectedRepositoryCount}</strong> /{' '}
                <strong>{status.totalRepositoryCount}</strong> cataloged
              </div>
              {integration.disconnectedAt ? (
                <div className={uiStyles.metaText}>
                  Disconnected at: {formatDateTime(integration.disconnectedAt)}
                </div>
              ) : null}
            </div>
          ) : (
            <p className={uiStyles.mutedText}>
              No GitHub account is connected to this workspace yet. Connect via GitHub OAuth to
              verify and link your GitHub App installations.
            </p>
          )}

          {hasManagePermission ? (
            <div className={uiStyles.row}>
              <Button
                variant="primary"
                onClick={() => void handleStartOAuth()}
                disabled={isStartingOAuth || isCompletingOAuth || isDisconnecting}
              >
                {isStartingOAuth
                  ? 'Redirecting to GitHub...'
                  : status.connected
                    ? 'Reconnect GitHub OAuth'
                    : 'Connect GitHub OAuth'}
              </Button>

              {status.connected || activeInstallations.length > 0 ? (
                <Button
                  variant="danger"
                  onClick={() => setDisconnectConfirm({ scope: 'all' })}
                  disabled={isDisconnecting || isStartingOAuth}
                >
                  Disconnect GitHub
                </Button>
              ) : null}
            </div>
          ) : (
            <p className={uiStyles.mutedText}>
              Only workspace Owners and Admins can connect or disconnect GitHub OAuth.
            </p>
          )}

          {disconnectConfirm ? (
            <div role="alertdialog" aria-label="Confirm disconnect">
              <StateNotice
                variant="error"
                title={
                  disconnectConfirm.scope === 'all'
                    ? 'Confirm Full Workspace GitHub Disconnect'
                    : `Confirm Disconnect for ${disconnectConfirm.accountLogin}`
                }
              >
                <p>
                  {disconnectConfirm.scope === 'all'
                    ? 'This will immediately mark the workspace GitHub integration and all linked installations as disconnected, delete stored tokens, and cancel any queued or active sync jobs.'
                    : `This will disconnect installation ${disconnectConfirm.installationId}, delete its cached token, and cancel sync jobs for its repositories. If no other active installations remain, the workspace OAuth connection will also be disconnected.`}
                </p>
                <div className={uiStyles.row}>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => void handleConfirmDisconnect()}
                    disabled={isDisconnecting}
                  >
                    {isDisconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => setDisconnectConfirm(null)}
                    disabled={isDisconnecting}
                  >
                    Cancel
                  </Button>
                </div>
              </StateNotice>
            </div>
          ) : null}
        </SectionCard>

        <SectionCard title="GitHub App Installations">
          {status.installations.length === 0 ? (
            <StateNotice variant="empty">
              No GitHub App installations linked yet. After connecting GitHub OAuth, link an
              installation ID from your GitHub account or organization.
            </StateNotice>
          ) : (
            <DataList ariaLabel="Linked GitHub App installations">
              {status.installations.map((inst) => (
                <DataListItem key={inst.id}>
                  <div className={uiStyles.rowBetween}>
                    <div>
                      <div>
                        <strong>{inst.accountLogin}</strong>{' '}
                        <span className={uiStyles.mutedText}>({inst.accountType})</span>
                      </div>
                      <div className={uiStyles.metaText}>
                        Installation ID: <code>{inst.installationId}</code>
                      </div>
                    </div>
                    <div className={uiStyles.row}>
                      <Badge variant={getStatusBadgeVariant(inst.status)}>{inst.status}</Badge>
                      {hasManagePermission && inst.status === 'ACTIVE' ? (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() =>
                            setDisconnectConfirm({
                              scope: 'installation',
                              installationId: inst.installationId,
                              accountLogin: inst.accountLogin,
                            })
                          }
                          disabled={isDisconnecting}
                        >
                          Disconnect
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </DataListItem>
              ))}
            </DataList>
          )}

          {hasManagePermission ? (
            <form
              className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
              onSubmit={handleLinkInstallation}
              noValidate
            >
              <h3>Link Installation ID</h3>
              {installationFormError ? (
                <StateNotice variant="error">{installationFormError}</StateNotice>
              ) : null}
              <FormField
                id="github-installation-id"
                label="GitHub App Installation ID"
                required
                hint={
                  !status.connected
                    ? 'Connect GitHub OAuth first so ATLAS can verify you own the installation.'
                    : undefined
                }
              >
                <input
                  id="github-installation-id"
                  type="text"
                  inputMode="numeric"
                  className={inputClassName()}
                  value={installationIdInput}
                  onChange={(event) => setInstallationIdInput(event.target.value)}
                  placeholder="12345678"
                  disabled={!status.connected || isLinkingInstallation}
                  required
                />
              </FormField>
              <div>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!status.connected || isLinkingInstallation}
                >
                  {isLinkingInstallation ? 'Linking Installation...' : 'Link Installation'}
                </Button>
              </div>
            </form>
          ) : (
            <p className={`${uiStyles.mutedText} ${uiStyles.dividerTop}`}>
              Only workspace Owners and Admins can link GitHub App installations.
            </p>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Repository Selection & Sync Policy"
        description="Explicitly select individual repositories to allow indexing. New repositories default to unselected and Manual sync."
        actions={
          hasRepoPermission ? (
            <Button
              size="sm"
              onClick={() => void loadRepositories({ refresh: true })}
              disabled={isReposLoading || activeInstallations.length === 0}
            >
              {isReposLoading ? 'Refreshing...' : 'Refresh Catalog from GitHub'}
            </Button>
          ) : undefined
        }
      >
        <form className={`${uiStyles.row} ${uiStyles.dividerTop}`} onSubmit={handleSearchSubmit}>
          <div style={{ flex: '1 1 220px' }}>
            <FormField id="repo-search" label="Search Repositories">
              <input
                id="repo-search"
                type="text"
                className={inputClassName()}
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="owner/repo"
                maxLength={100}
              />
            </FormField>
          </div>

          <div style={{ minWidth: 180 }}>
            <FormField id="repo-installation-filter" label="Installation">
              <select
                id="repo-installation-filter"
                className={selectClassName()}
                value={installationFilter}
                onChange={(event) => {
                  setInstallationFilter(event.target.value);
                  setPage(1);
                }}
              >
                <option value="">All installations</option>
                {status.installations.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.accountLogin} ({inst.status})
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <div style={{ minWidth: 110 }}>
            <FormField id="repo-per-page" label="Per Page">
              <select
                id="repo-per-page"
                className={selectClassName()}
                value={perPage}
                onChange={(event) => {
                  setPerPage(Number(event.target.value));
                  setPage(1);
                }}
              >
                {PER_PAGE_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <label
            htmlFor="repo-selected-only"
            className={checkboxLabelClassName()}
            style={{ alignSelf: 'flex-end', paddingBottom: '0.45rem' }}
          >
            <input
              id="repo-selected-only"
              type="checkbox"
              checked={selectedOnly}
              onChange={(event) => {
                setSelectedOnly(event.target.checked);
                setPage(1);
              }}
            />
            <span>Selected only</span>
          </label>

          <div className={uiStyles.row} style={{ alignSelf: 'flex-end' }}>
            <Button type="submit" variant="primary" disabled={isReposLoading}>
              Search
            </Button>
            {hasFilters ? (
              <Button onClick={handleClearFilters} disabled={isReposLoading}>
                Reset
              </Button>
            ) : null}
          </div>
        </form>

        {reposError ? (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadRepositories()}>
                Retry
              </Button>
            }
          >
            {reposError}
          </StateNotice>
        ) : null}

        {isReposLoading && !repoPageData ? (
          <StateNotice variant="loading">Loading repositories...</StateNotice>
        ) : !repoPageData || repoPageData.items.length === 0 ? (
          <StateNotice variant="empty">
            {hasFilters
              ? 'No repositories match your current search or filter criteria.'
              : status.installations.length === 0
                ? 'Link a GitHub App installation above to browse available repositories.'
                : 'No repositories found for the linked installation(s). Click "Refresh Catalog from GitHub" to fetch repositories.'}
          </StateNotice>
        ) : (
          <DataList ariaLabel="GitHub repositories">
            {repoPageData.items.map((repo) => {
              const isUpdatingSelection = updatingSelectionRepoId === repo.id;
              const isUpdatingPolicy = updatingPolicyRepoId === repo.id;
              const installation = installationById.get(repo.installationId);
              const canSelectRepo =
                hasRepoPermission && status.connected && installation?.status === 'ACTIVE';
              const knownSha = shortSha(repo.lastKnownCommitSha);
              const indexedSha = shortSha(repo.lastIndexedCommitSha);

              return (
                <DataListItem key={repo.id} as="article" active={repo.selected}>
                  <div className={uiStyles.rowBetween}>
                    <div className={uiStyles.stack}>
                      <div className={uiStyles.row}>
                        <strong>{repo.fullName}</strong>
                        <Badge variant="neutral">{repo.isPrivate ? 'Private' : 'Public'}</Badge>
                        <Badge variant={repo.selected ? 'ok' : 'error'}>
                          {repo.selected ? 'Selected' : 'Not Selected'}
                        </Badge>
                      </div>
                      <div className={uiStyles.metaText}>
                        Default branch: <code>{repo.defaultBranch}</code>
                        {installation ? (
                          <>
                            {' '}
                            · Installation: <code>{installation.accountLogin}</code>
                          </>
                        ) : null}
                        {knownSha ? (
                          <>
                            {' '}
                            · Head: <code>{knownSha}</code>
                          </>
                        ) : null}
                        {indexedSha ? (
                          <>
                            {' '}
                            · Indexed: <code>{indexedSha}</code>
                          </>
                        ) : null}
                        {repo.lastSyncedAt ? (
                          <> · Synced: {formatDateTime(repo.lastSyncedAt)}</>
                        ) : null}
                      </div>
                      {!repo.selected && repo.retentionDeleteAfter ? (
                        <div className={uiStyles.metaText}>
                          Deselected — indexed data eligible for retention cleanup after{' '}
                          {formatDateTime(repo.retentionDeleteAfter)}.
                        </div>
                      ) : null}
                    </div>

                    <Button
                      variant={repo.selected ? 'danger' : 'primary'}
                      size="sm"
                      onClick={() => void handleToggleSelection(repo)}
                      disabled={
                        isUpdatingSelection ||
                        isUpdatingPolicy ||
                        (!repo.selected && !canSelectRepo) ||
                        (repo.selected && !hasRepoPermission)
                      }
                      title={
                        !hasRepoPermission
                          ? 'Requires Developer, Admin, or Owner role'
                          : !repo.selected && !canSelectRepo
                            ? 'Requires an active GitHub integration and installation'
                            : undefined
                      }
                    >
                      {isUpdatingSelection
                        ? repo.selected
                          ? 'Deselecting...'
                          : 'Selecting...'
                        : repo.selected
                          ? 'Deselect'
                          : 'Select'}
                    </Button>
                  </div>

                  <div className={`${uiStyles.row} ${uiStyles.dividerTop}`}>
                    <label htmlFor={`sync-policy-${repo.id}`} className={uiStyles.mutedText}>
                      Sync Policy
                    </label>
                    <select
                      id={`sync-policy-${repo.id}`}
                      className={selectClassName()}
                      style={{ width: 'auto', minWidth: 220 }}
                      value={repo.syncPolicyMode}
                      onChange={(event) => {
                        const parsed = syncPolicyModeSchema.safeParse(event.target.value);
                        if (parsed.success) {
                          void handleUpdateSyncPolicy(repo, parsed.data);
                        }
                      }}
                      disabled={!hasRepoPermission || isUpdatingPolicy || isUpdatingSelection}
                    >
                      {SYNC_POLICY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>

                    {repo.syncPolicyMode === 'scheduled' ? (
                      <div className={uiStyles.row} style={{ flex: '1 1 240px' }}>
                        <label htmlFor={`sync-cron-${repo.id}`} className="sr-only">
                          Schedule cron for {repo.fullName}
                        </label>
                        <input
                          id={`sync-cron-${repo.id}`}
                          type="text"
                          className={inputClassName()}
                          style={{ maxWidth: 200 }}
                          aria-label={`Schedule cron for ${repo.fullName}`}
                          value={cronDrafts[repo.id] ?? repo.scheduleCron ?? ''}
                          onChange={(event) =>
                            setCronDrafts((prev) => ({
                              ...prev,
                              [repo.id]: event.target.value,
                            }))
                          }
                          placeholder="0 * * * *"
                          maxLength={100}
                          disabled={!hasRepoPermission || isUpdatingPolicy}
                        />
                        {hasRepoPermission ? (
                          <Button
                            size="sm"
                            onClick={() =>
                              void handleUpdateSyncPolicy(
                                repo,
                                'scheduled',
                                cronDrafts[repo.id] ?? '',
                              )
                            }
                            disabled={isUpdatingPolicy}
                          >
                            {isUpdatingPolicy ? 'Saving...' : 'Save Schedule'}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </DataListItem>
              );
            })}
          </DataList>
        )}

        {repoPageData && repoPageData.totalPages > 0 ? (
          <div className={`${uiStyles.rowBetween} ${uiStyles.dividerTop}`}>
            <span className={uiStyles.mutedText}>
              Page {repoPageData.page} of {repoPageData.totalPages} ({repoPageData.total} total)
            </span>
            <div className={uiStyles.row}>
              <Button
                size="sm"
                onClick={() => setPage((current) => Math.max(1, current - 1))}
                disabled={isReposLoading || page <= 1}
              >
                Previous
              </Button>
              <Button
                size="sm"
                onClick={() => setPage((current) => Math.min(repoPageData.totalPages, current + 1))}
                disabled={isReposLoading || page >= repoPageData.totalPages}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </SectionCard>
    </AppShell>
  );
}

export default function WorkspaceGithubPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="GitHub Integration" />
          <StateNotice variant="loading">Loading GitHub integration page...</StateNotice>
        </AppShell>
      }
    >
      <WorkspaceGithubContent workspaceId={workspaceId} />
    </Suspense>
  );
}
