'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createAllowlistEntrySchema,
  createPairingCodeSchema,
  decideLocalActionSchema,
  requestLocalActionSchema,
} from '@atlas/contracts';
import type {
  AuthSessionInfo,
  CreatePairingCodeResponse,
  GithubRepositorySummary,
  LocalActionStatus,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceStatus,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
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

const ALL_CAPABILITIES: Array<{ value: LocalCapability; label: string; description: string }> = [
  {
    value: 'read',
    label: 'read',
    description: 'Read files, list directories, and run git status inside approved repositories.',
  },
  {
    value: 'file_write',
    label: 'file_write',
    description: 'Write files inside approved repositories (still requires per-action consent).',
  },
  {
    value: 'run_tests',
    label: 'run_tests',
    description:
      'Run test commands inside approved repositories (still requires per-action consent).',
  },
  {
    value: 'install_package',
    label: 'install_package',
    description:
      'Run package installation commands inside approved repositories (still requires per-action consent).',
  },
  {
    value: 'shell_command',
    label: 'shell_command',
    description:
      'Run constrained commands inside approved repositories (still requires per-action consent).',
  },
  {
    value: 'vm_manage',
    label: 'vm_manage',
    description:
      'Execute consented VirtualBox VBoxManage VM actions in Virtual Lab after snapshot verification.',
  },
];

const ACTION_TYPE_OPTIONS: Array<{ value: LocalActionType; label: string }> = [
  { value: 'READ_FILE', label: 'READ_FILE (read)' },
  { value: 'LIST_DIRECTORY', label: 'LIST_DIRECTORY (read)' },
  { value: 'GIT_STATUS', label: 'GIT_STATUS (read)' },
  { value: 'FILE_WRITE', label: 'FILE_WRITE (consented mutation)' },
  { value: 'RUN_TESTS', label: 'RUN_TESTS (consented execution)' },
  { value: 'INSTALL_PACKAGE', label: 'INSTALL_PACKAGE (consented execution)' },
  { value: 'SHELL_COMMAND', label: 'SHELL_COMMAND (consented execution)' },
];

const ACTION_STATUS_FILTERS: Array<{ value: '' | LocalActionStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'PENDING_CONSENT', label: 'Pending Consent' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'DENIED', label: 'Denied' },
  { value: 'EXECUTED', label: 'Executed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'EXPIRED', label: 'Expired' },
];

function canMutateLocalAgent(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function getDeviceStatusBadgeVariant(status: LocalDeviceStatus): BadgeVariant {
  if (status === 'ACTIVE') return 'ok';
  if (status === 'PENDING_PAIRING') return 'warn';
  return 'error';
}

function getActionStatusBadgeVariant(status: LocalActionStatus): BadgeVariant {
  if (status === 'APPROVED' || status === 'EXECUTED') return 'ok';
  if (status === 'PENDING_CONSENT') return 'warn';
  if (status === 'DENIED' || status === 'FAILED' || status === 'EXPIRED') {
    return 'error';
  }
  return 'neutral';
}

function parseCommandArgs(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function WorkspaceLocalAgentContent({ workspaceId }: { workspaceId: string }) {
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

  const [pairingDeviceName, setPairingDeviceName] = useState('');
  const [pairingCapabilities, setPairingCapabilities] = useState<LocalCapability[]>(['read']);
  const [isCreatingPairing, setIsCreatingPairing] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [latestPairing, setLatestPairing] = useState<CreatePairingCodeResponse | null>(null);

  const [devices, setDevices] = useState<LocalDeviceSummary[]>([]);
  const [isDevicesLoading, setIsDevicesLoading] = useState(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [confirmRevokeDeviceId, setConfirmRevokeDeviceId] = useState<string | null>(null);
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);
  const devicesRequestRef = useRef(0);

  const [allowlists, setAllowlists] = useState<LocalDirectoryAllowlistSummary[]>([]);
  const [isAllowlistLoading, setIsAllowlistLoading] = useState(false);
  const [allowlistError, setAllowlistError] = useState<string | null>(null);
  const [allowlistRepoId, setAllowlistRepoId] = useState('');
  const [allowlistLocalPath, setAllowlistLocalPath] = useState('');
  const [isAddingAllowlist, setIsAddingAllowlist] = useState(false);
  const [allowlistFormError, setAllowlistFormError] = useState<string | null>(null);
  const [removingAllowlistId, setRemovingAllowlistId] = useState<string | null>(null);
  const allowlistRequestRef = useRef(0);

  const [reqDeviceId, setReqDeviceId] = useState('');
  const [reqRepositoryId, setReqRepositoryId] = useState('');
  const [reqActionType, setReqActionType] = useState<LocalActionType>('FILE_WRITE');
  const [reqTargetPath, setReqTargetPath] = useState('');
  const [reqPreviewTitle, setReqPreviewTitle] = useState('');
  const [reqPreviewDetail, setReqPreviewDetail] = useState('');
  const [reqCommandArgsRaw, setReqCommandArgsRaw] = useState('');
  const [reqWriteContent, setReqWriteContent] = useState('');
  const [isRequestingAction, setIsRequestingAction] = useState(false);
  const [requestActionError, setRequestActionError] = useState<string | null>(null);

  const [actions, setActions] = useState<LocalAgentActionRequestSummary[]>([]);
  const [actionsTotal, setActionsTotal] = useState(0);
  const [isActionsLoading, setIsActionsLoading] = useState(false);
  const [actionsError, setActionsError] = useState<string | null>(null);
  const [actionDeviceFilter, setActionDeviceFilter] = useState('');
  const [actionStatusFilter, setActionStatusFilter] = useState<'' | LocalActionStatus>('');
  const [decisionComments, setDecisionComments] = useState<Record<string, string>>({});
  const [decidingActionId, setDecidingActionId] = useState<string | null>(null);
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const [oneTimeConsentTokens, setOneTimeConsentTokens] = useState<Record<string, string>>({});
  const actionsRequestRef = useRef(0);

  const userRole = workspace?.role ?? null;
  const canEdit = canMutateLocalAgent(userRole);

  const repoById = useMemo(
    () => new Map(selectedRepos.map((repo) => [repo.id, repo])),
    [selectedRepos],
  );
  const deviceById = useMemo(
    () => new Map(devices.map((device) => [device.id, device])),
    [devices],
  );
  const activeDevices = useMemo(
    () => devices.filter((device) => device.status === 'ACTIVE'),
    [devices],
  );
  const selectedDevice = selectedDeviceId ? (deviceById.get(selectedDeviceId) ?? null) : null;

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadSelectedRepos = useCallback(async () => {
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
      setAllowlistRepoId((current) =>
        current && collected.some((repo) => repo.id === current)
          ? current
          : (collected[0]?.id ?? ''),
      );
      setReqRepositoryId((current) =>
        current && collected.some((repo) => repo.id === current)
          ? current
          : (collected[0]?.id ?? ''),
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load selected GitHub repositories.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setReposError(info.message);
    } finally {
      setIsReposLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadDevices = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++devicesRequestRef.current;
    setIsDevicesLoading(true);
    setDevicesError(null);

    try {
      const response = await client.listLocalDevices(workspaceId);
      if (devicesRequestRef.current !== requestId) return;

      setDevices(response.items);
      setSelectedDeviceId((current) => {
        if (current && response.items.some((item) => item.id === current)) {
          return current;
        }
        return (
          response.items.find((item) => item.status === 'ACTIVE')?.id ?? response.items[0]?.id ?? ''
        );
      });
      setReqDeviceId((current) => {
        if (
          current &&
          response.items.some((item) => item.id === current && item.status === 'ACTIVE')
        ) {
          return current;
        }
        return response.items.find((item) => item.status === 'ACTIVE')?.id ?? '';
      });
      setActionDeviceFilter((current) =>
        current && !response.items.some((item) => item.id === current) ? '' : current,
      );
    } catch (error) {
      if (devicesRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load paired Local Agent devices.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setDevicesError(info.message);
    } finally {
      if (devicesRequestRef.current === requestId) {
        setIsDevicesLoading(false);
      }
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadAllowlist = useCallback(
    async (deviceId: string) => {
      if (!workspaceId || !deviceId) {
        setAllowlists([]);
        setAllowlistError(null);
        return;
      }
      const requestId = ++allowlistRequestRef.current;
      setIsAllowlistLoading(true);
      setAllowlistError(null);

      try {
        const response = await client.listLocalAllowlist(workspaceId, deviceId);
        if (allowlistRequestRef.current !== requestId) return;
        setAllowlists(response.items);
      } catch (error) {
        if (allowlistRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load directory allowlist entries.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setAllowlistError(info.message);
      } finally {
        if (allowlistRequestRef.current === requestId) {
          setIsAllowlistLoading(false);
        }
      }
    },
    [client, handleUnauthenticated, workspaceId],
  );

  const loadActions = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++actionsRequestRef.current;
    setIsActionsLoading(true);
    setActionsError(null);

    try {
      const response = await client.listLocalActions(workspaceId, {
        deviceId: actionDeviceFilter || undefined,
        status: actionStatusFilter || undefined,
        limit: 50,
      });
      if (actionsRequestRef.current !== requestId) return;
      setActions(response.items);
      setActionsTotal(response.total);
    } catch (error) {
      if (actionsRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load Local Agent action requests.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionsError(info.message);
    } finally {
      if (actionsRequestRef.current === requestId) {
        setIsActionsLoading(false);
      }
    }
  }, [actionDeviceFilter, actionStatusFilter, client, handleUnauthenticated, workspaceId]);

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
    void Promise.all([loadSelectedRepos(), loadDevices()]);
  }, [workspace, isInitialLoading, loadSelectedRepos, loadDevices]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    if (!selectedDeviceId) {
      allowlistRequestRef.current += 1;
      setAllowlists([]);
      setAllowlistError(null);
      return;
    }
    void loadAllowlist(selectedDeviceId);
  }, [workspace, isInitialLoading, selectedDeviceId, loadAllowlist]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void loadActions();
  }, [workspace, isInitialLoading, loadActions]);

  function handleToggleCapability(cap: LocalCapability) {
    setPairingError(null);
    setPairingCapabilities((prev) =>
      prev.includes(cap) ? prev.filter((item) => item !== cap) : [...prev, cap],
    );
  }

  async function handleCopyText(label: string, text: string) {
    setActionError(null);
    try {
      await navigator.clipboard.writeText(text);
      setActionSuccess(`Copied ${label} to clipboard.`);
    } catch {
      setActionError(`Unable to copy ${label} to clipboard. Copy it manually from the box below.`);
    }
  }

  async function handleCreatePairing(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPairingError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = createPairingCodeSchema.safeParse({
      deviceName: pairingDeviceName,
      capabilities: pairingCapabilities,
    });
    if (!parsed.success) {
      setPairingError(
        parsed.error.issues[0]?.message ?? 'Provide a device name and at least one capability.',
      );
      return;
    }

    setIsCreatingPairing(true);
    try {
      const created = await client.createLocalAgentPairing(workspaceId, parsed.data);
      setLatestPairing(created);
      setPairingDeviceName('');
      setActionSuccess(
        `Generated short-lived one-time pairing code for "${created.deviceName}". Complete pairing on loopback 127.0.0.1 before ${formatDateTime(created.expiresAt)}.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to generate Local Agent pairing code.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPairingError(info.message);
    } finally {
      setIsCreatingPairing(false);
    }
  }

  async function handleConfirmRevokeDevice(device: LocalDeviceSummary) {
    setActionError(null);
    setActionSuccess(null);
    setRevokingDeviceId(device.id);

    try {
      const revoked = await client.revokeLocalDevice(workspaceId, device.id);
      setConfirmRevokeDeviceId(null);
      setDevices((prev) => prev.map((item) => (item.id === revoked.id ? revoked : item)));
      await Promise.all([
        loadDevices(),
        loadActions(),
        selectedDeviceId === device.id ? loadAllowlist(device.id) : Promise.resolve(),
      ]);
      setActionSuccess(
        `Revoked and unpaired "${revoked.deviceName}". Its device token was wiped and any subsequent Local Agent request is blocked immediately (401).`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to revoke Local Agent device.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setRevokingDeviceId(null);
    }
  }

  async function handleAddAllowlist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedDevice) return;

    setAllowlistFormError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = createAllowlistEntrySchema.safeParse({
      repositoryId: allowlistRepoId,
      localPath: allowlistLocalPath,
    });
    if (!parsed.success) {
      setAllowlistFormError(
        parsed.error.issues[0]?.message ??
          'Select an authorized GitHub repository and enter a valid absolute local directory path.',
      );
      return;
    }

    setIsAddingAllowlist(true);
    try {
      const created = await client.addLocalAllowlistEntry(
        workspaceId,
        selectedDevice.id,
        parsed.data,
      );
      setAllowlistLocalPath('');
      await loadAllowlist(selectedDevice.id);
      const repoName = repoById.get(created.repositoryId)?.fullName ?? created.repositoryId;
      setActionSuccess(
        `Approved allowlist directory ${created.localPath} for ${repoName} on ${selectedDevice.deviceName}.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to add repository-tied allowlist directory.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setAllowlistFormError(info.message);
    } finally {
      setIsAddingAllowlist(false);
    }
  }

  async function handleRemoveAllowlist(entry: LocalDirectoryAllowlistSummary) {
    setActionError(null);
    setActionSuccess(null);
    setRemovingAllowlistId(entry.id);

    try {
      await client.removeLocalAllowlistEntry(workspaceId, entry.deviceId, entry.id);
      await loadAllowlist(entry.deviceId);
      setActionSuccess(`Removed directory allowlist entry ${entry.localPath}.`);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to remove directory allowlist entry.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setRemovingAllowlistId(null);
    }
  }

  async function handleRequestAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRequestActionError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsedArgs = parseCommandArgs(reqCommandArgsRaw);
    const payload = {
      deviceId: reqDeviceId,
      repositoryId: reqRepositoryId,
      actionType: reqActionType,
      targetPath: reqTargetPath,
      previewTitle: reqPreviewTitle,
      previewDetail: reqPreviewDetail,
      commandArgs: parsedArgs,
      writeContent: reqActionType === 'FILE_WRITE' ? reqWriteContent : undefined,
    };

    const parsed = requestLocalActionSchema.safeParse(payload);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const prefix =
        firstIssue && firstIssue.path.length > 0 ? `${firstIssue.path.join('.')}: ` : '';
      setRequestActionError(
        firstIssue ? `${prefix}${firstIssue.message}` : 'Enter valid Local Agent action details.',
      );
      return;
    }

    setIsRequestingAction(true);
    try {
      const created = await client.requestLocalAction(workspaceId, parsed.data);
      setReqTargetPath('');
      setReqPreviewTitle('');
      setReqPreviewDetail('');
      setReqCommandArgsRaw('');
      setReqWriteContent('');
      await loadActions();
      setActionSuccess(
        `Created ${created.actionType} consent request "${created.previewTitle}" (preview SHA-256 ${created.previewSha256.slice(0, 12)}...). Explicit human approval is required before execution.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to create Local Agent action request.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setRequestActionError(info.message);
    } finally {
      setIsRequestingAction(false);
    }
  }

  async function handleDecideAction(
    action: LocalAgentActionRequestSummary,
    decision: 'approve' | 'deny',
  ) {
    setActionError(null);
    setActionSuccess(null);
    setDecisionErrors((prev) => {
      const next = { ...prev };
      delete next[action.id];
      return next;
    });

    const parsed = decideLocalActionSchema.safeParse({
      decision,
      comment: decisionComments[action.id] ?? '',
    });
    if (!parsed.success) {
      setDecisionErrors((prev) => ({
        ...prev,
        [action.id]: parsed.error.issues[0]?.message ?? 'Invalid consent decision input.',
      }));
      return;
    }

    setDecidingActionId(action.id);
    try {
      const result = await client.decideLocalAction(workspaceId, action.id, parsed.data);
      setDecisionComments((prev) => ({ ...prev, [action.id]: '' }));
      setActions((prev) =>
        prev.map((item) => (item.id === result.action.id ? result.action : item)),
      );

      const token = result.consentToken;
      if (decision === 'approve' && token) {
        setOneTimeConsentTokens((prev) => ({ ...prev, [result.action.id]: token }));
        setActionSuccess(
          `Approved consent for "${result.action.previewTitle}". A single-use consent token was surfaced below for loopback execution.`,
        );
      } else {
        setOneTimeConsentTokens((prev) => {
          const next = { ...prev };
          delete next[result.action.id];
          return next;
        });
        setActionSuccess(
          `Denied action "${result.action.previewTitle}". Denied actions can never execute on the Local Agent.`,
        );
      }
    } catch (error) {
      const info = getApiErrorInfo(error, `Failed to ${decision} Local Agent action.`);
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setDecisionErrors((prev) => ({
        ...prev,
        [action.id]: info.message,
      }));
      if (info.status === 409) {
        await loadActions();
      }
    } finally {
      setDecidingActionId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Local Agent & Desktop Control" />
        <StateNotice variant="loading" title="Loading Local Agent Control">
          Loading workspace session, paired Local Agent devices, and consent queue...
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
        <PageHeader title="Local Agent & Desktop Control" />
        <StateNotice
          variant="error"
          title="Unable to Load Local Agent"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Local Agent control page.'}
        </StateNotice>
      </AppShell>
    );
  }

  const activeAllowlists = allowlists.filter((entry) => entry.revokedAt === null);

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={{ id: workspace.id, name: workspace.name, role: workspace.role }}
      activeSection="local-agent"
      headerActions={
        <div className={uiStyles.row}>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => {
              void loadSelectedRepos();
              void loadDevices();
              void loadActions();
              if (selectedDeviceId) {
                void loadAllowlist(selectedDeviceId);
              }
            }}
            disabled={isReposLoading || isDevicesLoading || isAllowlistLoading || isActionsLoading}
          >
            Refresh
          </Button>
        </div>
      }
    >
      <PageHeader
        title="Local Agent & Desktop Control"
        meta={`Workspace: ${workspace.name}`}
        description="Pair loopback-only local agents, bind directory allowlists to selected GitHub repositories, and approve per-action consent requests."
      />

      <StateNotice
        variant="info"
        title="Loopback-Only Local Agent (127.0.0.1) & Explicit Human Consent"
      >
        <span>
          Paired desktop/agent instances bind strictly to loopback <code>127.0.0.1</code>, require
          directory allowlists tied to explicitly <code>selected</code> GitHub repositories, and
          never execute file writes, tests, package installs, or commands without separate human
          consent and a verified preview. Revoking a device immediately blocks its next request.
        </span>
      </StateNotice>

      {!canEdit && (
        <StateNotice variant="info" title={`Read-only Access (${workspace.role})`}>
          Viewers can inspect paired devices, directory allowlists, and action consent logs, but
          cannot generate pairing codes, modify allowlists, revoke devices, or approve/deny Local
          Agent actions.
        </StateNotice>
      )}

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

      {reposError && (
        <StateNotice
          variant="error"
          actions={
            <Button size="sm" onClick={() => void loadSelectedRepos()}>
              Retry Repos
            </Button>
          }
        >
          {reposError}
        </StateNotice>
      )}

      {!isReposLoading && selectedRepos.length === 0 && (
        <StateNotice variant="error" title="No Selected GitHub Repositories">
          <span>
            ATLAS never allows arbitrary local disk access. Select at least one authorized
            repository in{' '}
            <Link href={`/workspaces/${encodeURIComponent(workspaceId)}/github`}>
              GitHub Integration
            </Link>{' '}
            before creating allowlist entries or Local Agent actions.
          </span>
        </StateNotice>
      )}

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="1. Pair Local Agent Device"
          description="Generate a short-lived, single-use pairing code. Exchange it from your Python Local Agent or Electron desktop app on 127.0.0.1 to receive a scoped expiring device token."
          actions={<Badge variant="accent">127.0.0.1 loopback</Badge>}
        >
          {pairingError && <StateNotice variant="error">{pairingError}</StateNotice>}

          {canEdit ? (
            <form className={uiStyles.stack} onSubmit={handleCreatePairing}>
              <FormField id="pairing-device-name" label="Device Name" required>
                <input
                  id="pairing-device-name"
                  type="text"
                  className={inputClassName()}
                  value={pairingDeviceName}
                  onChange={(event) => setPairingDeviceName(event.target.value)}
                  placeholder="Windows-Dev-Workstation"
                  maxLength={120}
                  disabled={isCreatingPairing}
                  required
                />
              </FormField>

              <FormFieldGroup legend="Granted Capabilities">
                <div className={uiStyles.stack}>
                  {ALL_CAPABILITIES.map((cap) => {
                    const checked = pairingCapabilities.includes(cap.value);
                    return (
                      <label key={cap.value} className={checkboxLabelClassName()}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleCapability(cap.value)}
                          disabled={isCreatingPairing}
                        />
                        <span>
                          <code>{cap.label}</code>{' '}
                          <span className={uiStyles.metaText}>{cap.description}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </FormFieldGroup>

              <Button type="submit" variant="primary" disabled={isCreatingPairing}>
                {isCreatingPairing ? 'Generating Code...' : 'Generate Pairing Code'}
              </Button>
            </form>
          ) : (
            <p className={uiStyles.mutedText}>
              Only workspace Owners, Admins, and Developers can generate pairing codes.
            </p>
          )}

          {latestPairing && (
            <div role="region" aria-label="One-time pairing code">
              <StateNotice
                variant="info"
                title={`One-Time Pairing Code (${latestPairing.deviceName})`}
                actions={
                  <Button
                    size="sm"
                    onClick={() => void handleCopyText('pairing code', latestPairing.pairingCode)}
                  >
                    Copy Code
                  </Button>
                }
              >
                <CodeBlock>{latestPairing.pairingCode}</CodeBlock>
                <div className={uiStyles.row}>
                  <span>
                    Expires: <strong>{formatDateTime(latestPairing.expiresAt)}</strong> ·
                    Capabilities:
                  </span>
                  {latestPairing.capabilities.map((cap) => (
                    <code key={cap}>{cap}</code>
                  ))}
                </div>
                <span className={uiStyles.metaText}>
                  Loopback notice: This code is shown once and stored as a SHA-256 hash. Pair only
                  with an agent listening on <code>127.0.0.1</code> (default port <code>4765</code>
                  ).
                </span>
              </StateNotice>
            </div>
          )}
        </SectionCard>

        <SectionCard
          title="2. Paired Local Devices"
          actions={<span className={uiStyles.metaText}>{devices.length} total</span>}
        >
          {devicesError && (
            <StateNotice
              variant="error"
              actions={
                <Button size="sm" onClick={() => void loadDevices()}>
                  Retry
                </Button>
              }
            >
              {devicesError}
            </StateNotice>
          )}

          {isDevicesLoading ? (
            <StateNotice variant="loading">Loading paired devices...</StateNotice>
          ) : devices.length === 0 ? (
            <StateNotice variant="empty">
              No paired Local Agent devices yet. Generate a pairing code to connect your local agent
              on <code>127.0.0.1</code>.
            </StateNotice>
          ) : (
            <DataList ariaLabel="Paired local devices">
              {devices.map((device) => {
                const isSelected = device.id === selectedDeviceId;
                const isRevoking = revokingDeviceId === device.id;
                const isConfirming = confirmRevokeDeviceId === device.id;

                return (
                  <DataListItem key={device.id} active={isSelected} as="article">
                    <div className={uiStyles.rowBetween}>
                      <div>
                        <strong>{device.deviceName}</strong>{' '}
                        <span className={uiStyles.metaText}>
                          ({device.platform} · v{device.agentVersion})
                        </span>
                      </div>
                      <Badge variant={getDeviceStatusBadgeVariant(device.status)}>
                        {device.status}
                      </Badge>
                    </div>

                    <div className={uiStyles.metaText}>
                      Loopback: <code>127.0.0.1:{device.loopbackPort}</code> · Token Prefix:{' '}
                      <code>{device.tokenPrefix ?? 'wiped'}</code> · Expires:{' '}
                      {formatDateTime(device.tokenExpiresAt)}
                    </div>

                    <div className={uiStyles.metaText}>
                      Last seen: {formatDateTime(device.lastSeenAt)}
                      {device.revokedAt ? ` · Revoked: ${formatDateTime(device.revokedAt)}` : ''}
                    </div>

                    <div className={uiStyles.row}>
                      {device.capabilities.map((cap) => (
                        <Badge key={cap} variant="neutral">
                          {cap}
                        </Badge>
                      ))}
                    </div>

                    <div className={uiStyles.rowBetween}>
                      <Button
                        size="sm"
                        variant={isSelected ? 'primary' : 'secondary'}
                        onClick={() => setSelectedDeviceId(device.id)}
                      >
                        {isSelected ? 'Selected for Allowlist' : 'Manage Allowlist'}
                      </Button>

                      {canEdit && device.status === 'ACTIVE' && !isConfirming && (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => setConfirmRevokeDeviceId(device.id)}
                          disabled={isRevoking}
                        >
                          Revoke / Unpair
                        </Button>
                      )}
                    </div>

                    {canEdit && isConfirming && (
                      <StateNotice
                        variant="error"
                        title={`Revoke ${device.deviceName}?`}
                        actions={
                          <div className={uiStyles.row}>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => void handleConfirmRevokeDevice(device)}
                              disabled={isRevoking}
                            >
                              {isRevoking ? 'Revoking...' : 'Confirm Revoke / Unpair'}
                            </Button>
                            <Button
                              size="sm"
                              onClick={() => setConfirmRevokeDeviceId(null)}
                              disabled={isRevoking}
                            >
                              Cancel
                            </Button>
                          </div>
                        }
                      >
                        This immediately wipes its device token, revokes its allowlist entries,
                        expires pending consent requests, and blocks the next Local Agent request.
                      </StateNotice>
                    )}
                  </DataListItem>
                );
              })}
            </DataList>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="3. Repository-Tied Directory Allowlist"
        description="Every allowlisted local directory must bind to an explicitly selected GitHub repository in this workspace. Relative paths, .., root drives, UNC paths, and .git paths are rejected."
        actions={
          selectedDevice ? (
            <Badge variant="accent">
              Device: {selectedDevice.deviceName} ({activeAllowlists.length} active)
            </Badge>
          ) : undefined
        }
      >
        {!selectedDevice ? (
          <StateNotice variant="empty">
            Pair or select a Local Agent device above to inspect or manage its directory allowlist.
          </StateNotice>
        ) : (
          <div className={uiStyles.gridTwo}>
            <div className={uiStyles.stack}>
              <h3>Allowlist Entries for {selectedDevice.deviceName}</h3>

              {allowlistError && (
                <StateNotice
                  variant="error"
                  actions={
                    <Button size="sm" onClick={() => void loadAllowlist(selectedDevice.id)}>
                      Retry
                    </Button>
                  }
                >
                  {allowlistError}
                </StateNotice>
              )}

              {isAllowlistLoading ? (
                <StateNotice variant="loading">Loading allowlist entries...</StateNotice>
              ) : allowlists.length === 0 ? (
                <StateNotice variant="empty">
                  No allowlisted directories for this device yet. The Local Agent cannot access any
                  files until you bind a local checkout directory to a selected GitHub repository.
                </StateNotice>
              ) : (
                <DataList ariaLabel="Allowlist entries">
                  {allowlists.map((entry) => {
                    const repo = repoById.get(entry.repositoryId);
                    const isRevoked = entry.revokedAt !== null;
                    const isRemoving = removingAllowlistId === entry.id;

                    return (
                      <DataListItem key={entry.id}>
                        <div className={uiStyles.rowBetween}>
                          <code>{entry.localPath}</code>
                          <Badge variant={isRevoked ? 'error' : 'ok'}>
                            {isRevoked ? 'REVOKED' : 'ACTIVE'}
                          </Badge>
                        </div>
                        <div className={uiStyles.metaText}>
                          Repository: <strong>{repo ? repo.fullName : entry.repositoryId}</strong> ·
                          Added: {formatDateTime(entry.createdAt)}
                        </div>
                        {canEdit && !isRevoked && (
                          <div className={uiStyles.row}>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => void handleRemoveAllowlist(entry)}
                              disabled={isRemoving}
                            >
                              {isRemoving ? 'Removing...' : 'Remove'}
                            </Button>
                          </div>
                        )}
                      </DataListItem>
                    );
                  })}
                </DataList>
              )}
            </div>

            <div className={uiStyles.stack}>
              <h3>Approve Directory for Selected Repo</h3>

              {allowlistFormError && (
                <StateNotice variant="error">{allowlistFormError}</StateNotice>
              )}

              {!canEdit ? (
                <p className={uiStyles.mutedText}>
                  Viewers cannot add or remove repository-tied directory allowlists.
                </p>
              ) : selectedDevice.status !== 'ACTIVE' ? (
                <p className={uiStyles.mutedText}>
                  Only <code>ACTIVE</code> devices can receive new allowlist entries (selected
                  device is <code>{selectedDevice.status}</code>).
                </p>
              ) : selectedRepos.length === 0 ? (
                <p className={uiStyles.mutedText}>
                  Select at least one GitHub repository first to bind a local checkout directory.
                </p>
              ) : (
                <form className={uiStyles.stack} onSubmit={handleAddAllowlist}>
                  <FormField id="allowlist-repo" label="Selected GitHub Repository" required>
                    <select
                      id="allowlist-repo"
                      className={selectClassName()}
                      value={allowlistRepoId}
                      onChange={(event) => setAllowlistRepoId(event.target.value)}
                      disabled={isAddingAllowlist}
                      required
                    >
                      {selectedRepos.map((repo) => (
                        <option key={repo.id} value={repo.id}>
                          {repo.fullName} ({repo.defaultBranch})
                        </option>
                      ))}
                    </select>
                  </FormField>

                  <FormField
                    id="allowlist-local-path"
                    label="Absolute Local Checkout Path"
                    required
                  >
                    <input
                      id="allowlist-local-path"
                      type="text"
                      className={inputClassName()}
                      value={allowlistLocalPath}
                      onChange={(event) => setAllowlistLocalPath(event.target.value)}
                      placeholder="D:\Code\ATLAS or /home/dev/atlas"
                      maxLength={1024}
                      disabled={isAddingAllowlist}
                      required
                    />
                  </FormField>

                  <Button type="submit" variant="primary" disabled={isAddingAllowlist}>
                    {isAddingAllowlist ? 'Approving Directory...' : 'Add Allowlist Entry'}
                  </Button>
                </form>
              )}
            </div>
          </div>
        )}
      </SectionCard>

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="4. Request Local Agent Action"
          description="Create an explicit action request with preview metadata. Mutating or command actions (FILE_WRITE, RUN_TESTS, INSTALL_PACKAGE, SHELL_COMMAND) remain blocked until approved below with a single-use consent token."
        >
          {requestActionError && <StateNotice variant="error">{requestActionError}</StateNotice>}

          {!canEdit ? (
            <p className={uiStyles.mutedText}>Viewers cannot request Local Agent actions.</p>
          ) : activeDevices.length === 0 || selectedRepos.length === 0 ? (
            <p className={uiStyles.mutedText}>
              You need at least one <code>ACTIVE</code> paired device and one selected GitHub
              repository to request a Local Agent action.
            </p>
          ) : (
            <form className={uiStyles.stack} onSubmit={handleRequestAction}>
              <FormField id="req-device" label="Target Active Device" required>
                <select
                  id="req-device"
                  className={selectClassName()}
                  value={reqDeviceId}
                  onChange={(event) => setReqDeviceId(event.target.value)}
                  disabled={isRequestingAction}
                  required
                >
                  {activeDevices.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.deviceName} (127.0.0.1:{device.loopbackPort})
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="req-repo" label="Authorized GitHub Repository" required>
                <select
                  id="req-repo"
                  className={selectClassName()}
                  value={reqRepositoryId}
                  onChange={(event) => setReqRepositoryId(event.target.value)}
                  disabled={isRequestingAction}
                  required
                >
                  {selectedRepos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.fullName}
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="req-action-type" label="Action Type">
                <select
                  id="req-action-type"
                  className={selectClassName()}
                  value={reqActionType}
                  onChange={(event) => setReqActionType(event.target.value as LocalActionType)}
                  disabled={isRequestingAction}
                >
                  {ACTION_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField
                id="req-target-path"
                label="Relative Target Path (or . for directory/command actions)"
                required
              >
                <input
                  id="req-target-path"
                  type="text"
                  className={inputClassName()}
                  value={reqTargetPath}
                  onChange={(event) => setReqTargetPath(event.target.value)}
                  placeholder="apps/api/src/health.ts or ."
                  maxLength={1024}
                  disabled={isRequestingAction}
                  required
                />
              </FormField>

              <FormField id="req-preview-title" label="Preview Title" required>
                <input
                  id="req-preview-title"
                  type="text"
                  className={inputClassName()}
                  value={reqPreviewTitle}
                  onChange={(event) => setReqPreviewTitle(event.target.value)}
                  placeholder="Run unit tests for apps/api"
                  maxLength={200}
                  disabled={isRequestingAction}
                  required
                />
              </FormField>

              <FormField
                id="req-preview-detail"
                label="Preview Detail (shown to reviewer)"
                required
              >
                <textarea
                  id="req-preview-detail"
                  className={textareaClassName()}
                  rows={3}
                  value={reqPreviewDetail}
                  onChange={(event) => setReqPreviewDetail(event.target.value)}
                  placeholder="Explain the exact file write or command arguments to review before consent..."
                  maxLength={8000}
                  disabled={isRequestingAction}
                  required
                />
              </FormField>

              <FormField
                id="req-command-args"
                label="Command Arguments (optional, one argument per line)"
              >
                <textarea
                  id="req-command-args"
                  className={textareaClassName()}
                  rows={2}
                  value={reqCommandArgsRaw}
                  onChange={(event) => setReqCommandArgsRaw(event.target.value)}
                  placeholder={'pnpm\n--filter\n@atlas/api\ntest'}
                  disabled={isRequestingAction}
                />
              </FormField>

              {reqActionType === 'FILE_WRITE' && (
                <FormField
                  id="req-write-content"
                  label="Write Content (required for FILE_WRITE)"
                  required
                >
                  <textarea
                    id="req-write-content"
                    className={textareaClassName()}
                    rows={5}
                    value={reqWriteContent}
                    onChange={(event) => setReqWriteContent(event.target.value)}
                    placeholder="Exact file content to write after explicit consent..."
                    disabled={isRequestingAction}
                    required
                  />
                </FormField>
              )}

              <Button type="submit" variant="primary" disabled={isRequestingAction}>
                {isRequestingAction ? 'Submitting Request...' : 'Request Action Consent'}
              </Button>
            </form>
          )}
        </SectionCard>

        <SectionCard
          title="5. Action Consent Queue & Audit"
          actions={<span className={uiStyles.metaText}>{actionsTotal} total</span>}
        >
          <div className={uiStyles.gridTwo}>
            <FormField id="filter-action-device" label="Filter by Device">
              <select
                id="filter-action-device"
                className={selectClassName()}
                value={actionDeviceFilter}
                onChange={(event) => setActionDeviceFilter(event.target.value)}
              >
                <option value="">All devices</option>
                {devices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.deviceName} ({device.status})
                  </option>
                ))}
              </select>
            </FormField>

            <FormField id="filter-action-status" label="Filter by Status">
              <select
                id="filter-action-status"
                className={selectClassName()}
                value={actionStatusFilter}
                onChange={(event) =>
                  setActionStatusFilter(event.target.value as '' | LocalActionStatus)
                }
              >
                {ACTION_STATUS_FILTERS.map((opt) => (
                  <option key={opt.value || 'all'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          {actionsError && (
            <StateNotice
              variant="error"
              actions={
                <Button size="sm" onClick={() => void loadActions()}>
                  Retry
                </Button>
              }
            >
              {actionsError}
            </StateNotice>
          )}

          {isActionsLoading ? (
            <StateNotice variant="loading">Loading Local Agent action requests...</StateNotice>
          ) : actions.length === 0 ? (
            <StateNotice variant="empty">
              No Local Agent action requests match the current filter. Create an action request to
              preview and review consent.
            </StateNotice>
          ) : (
            <DataList ariaLabel="Local Agent action requests">
              {actions.map((action) => {
                const device = deviceById.get(action.deviceId);
                const repo = repoById.get(action.repositoryId);
                const isPending = action.status === 'PENDING_CONSENT';
                const isDeciding = decidingActionId === action.id;
                const decisionError = decisionErrors[action.id];
                const consentToken = oneTimeConsentTokens[action.id];

                return (
                  <DataListItem key={action.id} as="article">
                    <div className={uiStyles.rowBetween}>
                      <div className={uiStyles.row}>
                        <strong>{action.previewTitle}</strong>
                        <Badge variant="neutral">{action.actionType}</Badge>
                      </div>
                      <Badge variant={getActionStatusBadgeVariant(action.status)}>
                        {action.status}
                      </Badge>
                    </div>

                    <p>{action.previewDetail}</p>

                    <div className={uiStyles.metaText}>
                      Device: <strong>{device ? device.deviceName : action.deviceId}</strong> ·
                      Repository: <strong>{repo ? repo.fullName : action.repositoryId}</strong> ·
                      Target: <code>{action.targetPath}</code>
                    </div>

                    <div className={uiStyles.metaText}>
                      Allowlist ID: <code>{action.allowlistId ?? '—'}</code> · Approved Root:{' '}
                      <code>{action.approvedRoot ?? '—'}</code>
                    </div>

                    <div className={uiStyles.metaText}>
                      Preview SHA-256: <code>{action.previewSha256}</code>
                    </div>

                    <div className={uiStyles.metaText}>
                      Created: {formatDateTime(action.createdAt)} · Expires:{' '}
                      {formatDateTime(action.expiresAt)}
                      {action.consentedAt
                        ? ` · Decided: ${formatDateTime(action.consentedAt)}`
                        : ''}
                    </div>

                    {action.commandArgs.length > 0 && (
                      <div className={uiStyles.metaText}>
                        Command args: <code>{action.commandArgs.join(' ')}</code>
                      </div>
                    )}

                    {action.writeContent !== null && (
                      <CodeBlock maxHeight={220}>{action.writeContent}</CodeBlock>
                    )}

                    {(action.executedAt || action.executionSummary) && (
                      <StateNotice variant="info" title="Execution Outcome">
                        <span>
                          Exit code <code>{action.executionExitCode ?? '—'}</code> ·{' '}
                          {formatDateTime(action.executedAt)}
                        </span>
                        {action.executionSummary && <span>{action.executionSummary}</span>}
                      </StateNotice>
                    )}

                    {consentToken && (
                      <div role="region" aria-label={`One-time consent token for ${action.id}`}>
                        <StateNotice
                          variant="info"
                          title="One-Time Consent Token (Loopback Execution)"
                          actions={
                            <div className={uiStyles.row}>
                              <Button
                                size="sm"
                                onClick={() => void handleCopyText('consent token', consentToken)}
                              >
                                Copy Token
                              </Button>
                              <Button
                                size="sm"
                                onClick={() =>
                                  setOneTimeConsentTokens((prev) => {
                                    const next = { ...prev };
                                    delete next[action.id];
                                    return next;
                                  })
                                }
                              >
                                Hide
                              </Button>
                            </div>
                          }
                        >
                          <CodeBlock>{consentToken}</CodeBlock>
                          <span className={uiStyles.metaText}>
                            Forward this single-use token together with <code>previewSha256</code>
                            {action.allowlistId ? (
                              <>
                                {' '}
                                and <code>allowlistId</code> (<code>{action.allowlistId}</code>)
                              </>
                            ) : null}{' '}
                            to{' '}
                            <code>
                              http://127.0.0.1:{device?.loopbackPort ?? 4765}/v1/actions/execute
                            </code>
                            . Shown once; not stored in browser storage.
                          </span>
                        </StateNotice>
                      </div>
                    )}

                    {decisionError && <StateNotice variant="error">{decisionError}</StateNotice>}

                    {canEdit && isPending && (
                      <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                        <FormField
                          id={`action-comment-${action.id}`}
                          label="Consent Decision Comment (optional)"
                        >
                          <input
                            id={`action-comment-${action.id}`}
                            type="text"
                            className={inputClassName()}
                            value={decisionComments[action.id] ?? ''}
                            onChange={(event) =>
                              setDecisionComments((prev) => ({
                                ...prev,
                                [action.id]: event.target.value,
                              }))
                            }
                            placeholder="Record consent rationale or denial reason..."
                            maxLength={2000}
                            disabled={isDeciding}
                          />
                        </FormField>

                        <div className={uiStyles.row}>
                          <Button
                            variant="primary"
                            onClick={() => void handleDecideAction(action, 'approve')}
                            disabled={isDeciding}
                          >
                            {isDeciding ? 'Working...' : 'Approve Consent'}
                          </Button>

                          <Button
                            variant="danger"
                            onClick={() => void handleDecideAction(action, 'deny')}
                            disabled={isDeciding}
                          >
                            Deny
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
      </div>
    </AppShell>
  );
}

export default function WorkspaceLocalAgentPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Local Agent & Desktop Control" />
          <StateNotice variant="loading" title="Loading Local Agent Control">
            Loading Local Agent &amp; Desktop Control page...
          </StateNotice>
        </AppShell>
      }
    >
      <WorkspaceLocalAgentContent workspaceId={workspaceId} />
    </Suspense>
  );
}
