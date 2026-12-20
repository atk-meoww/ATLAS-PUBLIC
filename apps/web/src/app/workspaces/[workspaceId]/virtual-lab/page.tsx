'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  DEFAULT_LOCAL_AGENT_PORT,
  confirmVirtualLabBridgedSchema,
  createVirtualLabActionSchema,
  createVirtualLabPlanSchema,
  createVirtualLabSnapshotSchema,
  decideVirtualLabActionSchema,
  virtualLabHostResourcesRequestSchema,
  virtualLabVerifySha256RequestSchema,
} from '@atlas/contracts';
import type {
  AuthSessionInfo,
  KaliOfficialGuidanceResponse,
  LocalDeviceSummary,
  VirtualLabActionRequestSummary,
  VirtualLabActionStatus,
  VirtualLabActionType,
  VirtualLabHostResourcesResponse,
  VirtualLabNetworkMode,
  VirtualLabSafeNetworkMode,
  VirtualLabSha256VerifyResponse,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  VirtualLabVmStatus,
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
import {
  LocalAgentVirtualLabError,
  assertLoopbackAgentUrl,
  createVirtualLabAgentClient,
  createWorkspaceClient,
  getApiErrorInfo,
  type VirtualLabAgentExecuteResponse,
} from '../../../../lib/workspace-client';

const SAFE_NETWORK_MODES: Array<{ value: VirtualLabSafeNetworkMode; label: string }> = [
  { value: 'NAT', label: 'NAT (Default Isolated)' },
  { value: 'HOST_ONLY', label: 'HOST_ONLY (Local Host Network)' },
  { value: 'INTERNAL', label: 'INTERNAL (VM-Only Network)' },
];

const ALL_ACTION_TYPES: Array<{ value: VirtualLabActionType; label: string }> = [
  { value: 'CREATE_VM', label: 'CREATE_VM (createvm --register)' },
  { value: 'CREATE_SNAPSHOT', label: 'CREATE_SNAPSHOT (snapshot take)' },
  { value: 'MODIFY_VM', label: 'MODIFY_VM (modifyvm — snapshot required)' },
  { value: 'START_VM', label: 'START_VM (startvm --type headless)' },
  { value: 'STOP_VM', label: 'STOP_VM (controlvm acpipowerbutton)' },
  { value: 'DELETE_VM', label: 'DELETE_VM (unregistervm --delete — snapshot required)' },
];

const ACTION_STATUS_FILTERS: Array<{ value: '' | VirtualLabActionStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'PENDING_CONSENT', label: 'Pending Consent' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'DENIED', label: 'Denied' },
  { value: 'EXECUTED', label: 'Executed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'EXPIRED', label: 'Expired' },
];

function canMutateVirtualLab(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function getPlanStatusVariant(status: VirtualLabVmStatus): BadgeVariant {
  if (status === 'READY' || status === 'RUNNING') return 'ok';
  if (status === 'PROVISIONING' || status === 'DRAFT') return 'warn';
  if (status === 'ERROR' || status === 'DELETED') return 'error';
  return 'neutral';
}

function getNetworkModeVariant(mode: VirtualLabNetworkMode): BadgeVariant {
  if (mode === 'BRIDGED') return 'warn';
  return 'accent';
}

function getActionStatusVariant(status: VirtualLabActionStatus): BadgeVariant {
  if (status === 'APPROVED' || status === 'EXECUTED') return 'ok';
  if (status === 'PENDING_CONSENT') return 'warn';
  if (status === 'DENIED' || status === 'FAILED' || status === 'EXPIRED') return 'error';
  return 'neutral';
}

function WorkspaceVirtualLabContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [kaliGuidance, setKaliGuidance] = useState<KaliOfficialGuidanceResponse | null>(null);
  const [isGuidanceLoading, setIsGuidanceLoading] = useState(false);
  const [guidanceError, setGuidanceError] = useState<string | null>(null);

  const [devices, setDevices] = useState<LocalDeviceSummary[]>([]);
  const [isDevicesLoading, setIsDevicesLoading] = useState(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);

  const [agentUrlInput, setAgentUrlInput] = useState(
    `http://127.0.0.1:${DEFAULT_LOCAL_AGENT_PORT}`,
  );
  const [deviceTokenInput, setDeviceTokenInput] = useState('');

  const [hostTargetPath, setHostTargetPath] = useState('');
  const [isCheckingHost, setIsCheckingHost] = useState(false);
  const [hostCheckError, setHostCheckError] = useState<string | null>(null);
  const [hostResources, setHostResources] = useState<VirtualLabHostResourcesResponse | null>(null);

  const [verifyRepoId, setVerifyRepoId] = useState('');
  const [verifyFilePath, setVerifyFilePath] = useState('');
  const [verifyExpectedSha256, setVerifyExpectedSha256] = useState('');
  const [isVerifyingSha, setIsVerifyingSha] = useState(false);
  const [verifyShaError, setVerifyShaError] = useState<string | null>(null);
  const [verifyShaResult, setVerifyShaResult] = useState<VirtualLabSha256VerifyResponse | null>(
    null,
  );

  const [plans, setPlans] = useState<VirtualLabVmPlanSummary[]>([]);
  const [isPlansLoading, setIsPlansLoading] = useState(false);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [planDetail, setPlanDetail] = useState<VirtualLabVmPlanDetail | null>(null);
  const [isPlanDetailLoading, setIsPlanDetailLoading] = useState(false);
  const [planDetailError, setPlanDetailError] = useState<string | null>(null);
  const plansRequestRef = useRef(0);
  const planDetailRequestRef = useRef(0);

  const [newPlanName, setNewPlanName] = useState('');
  const [newVmName, setNewVmName] = useState('');
  const [newGuestOs, setNewGuestOs] = useState('Debian_64');
  const [newCpuCount, setNewCpuCount] = useState('2');
  const [newMemoryMb, setNewMemoryMb] = useState('4096');
  const [newDiskGb, setNewDiskGb] = useState('40');
  const [newNetworkMode, setNewNetworkMode] = useState<VirtualLabSafeNetworkMode>('NAT');
  const [newPlanNotes, setNewPlanNotes] = useState('');
  const [isCreatingPlan, setIsCreatingPlan] = useState(false);
  const [createPlanError, setCreatePlanError] = useState<string | null>(null);

  const [ackBridgedWarning, setAckBridgedWarning] = useState(false);
  const [confirmBridgedCheck, setConfirmBridgedCheck] = useState(false);
  const [isConfirmingBridged, setIsConfirmingBridged] = useState(false);
  const [bridgedError, setBridgedError] = useState<string | null>(null);

  const [snapshotNameInput, setSnapshotNameInput] = useState('');
  const [snapshotDescInput, setSnapshotDescInput] = useState('');
  const [isCreatingSnapshot, setIsCreatingSnapshot] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [reqDeviceId, setReqDeviceId] = useState('');
  const [reqActionType, setReqActionType] = useState<VirtualLabActionType>('CREATE_VM');
  const [reqSnapshotName, setReqSnapshotName] = useState('');
  const [reqModifyCpu, setReqModifyCpu] = useState('');
  const [reqModifyMemory, setReqModifyMemory] = useState('');
  const [reqModifyNetworkMode, setReqModifyNetworkMode] = useState<'' | VirtualLabNetworkMode>('');
  const [reqActionNote, setReqActionNote] = useState('');
  const [isCreatingAction, setIsCreatingAction] = useState(false);
  const [createActionError, setCreateActionError] = useState<string | null>(null);

  const [actions, setActions] = useState<VirtualLabActionRequestSummary[]>([]);
  const [actionsTotal, setActionsTotal] = useState(0);
  const [isActionsLoading, setIsActionsLoading] = useState(false);
  const [actionsError, setActionsError] = useState<string | null>(null);
  const [actionStatusFilter, setActionStatusFilter] = useState<'' | VirtualLabActionStatus>('');
  const [actionPlanFilter, setActionPlanFilter] = useState<string>('');
  const [decisionReasons, setDecisionReasons] = useState<Record<string, string>>({});
  const [decidingActionId, setDecidingActionId] = useState<string | null>(null);
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const [oneTimeConsentTokens, setOneTimeConsentTokens] = useState<Record<string, string>>({});
  const [executingActionId, setExecutingActionId] = useState<string | null>(null);
  const [executionErrors, setExecutionErrors] = useState<Record<string, string>>({});
  const [executionResults, setExecutionResults] = useState<
    Record<string, VirtualLabAgentExecuteResponse>
  >({});
  const actionsRequestRef = useRef(0);

  const userRole = workspace?.role ?? null;
  const canEdit = canMutateVirtualLab(userRole);

  const activeVmDevices = useMemo(
    () =>
      devices.filter(
        (device) => device.status === 'ACTIVE' && device.capabilities.includes('vm_manage'),
      ),
    [devices],
  );
  const deviceById = useMemo(
    () => new Map(devices.map((device) => [device.id, device])),
    [devices],
  );
  const planById = useMemo(() => new Map(plans.map((plan) => [plan.id, plan])), [plans]);

  const selectedPlan =
    planDetail?.plan ?? (selectedPlanId ? (planById.get(selectedPlanId) ?? null) : null);
  const selectedSnapshots: VirtualLabSnapshotSummary[] = planDetail?.snapshots ?? [];
  const hasSnapshot = selectedSnapshots.length > 0;

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadGuidance = useCallback(async () => {
    if (!workspaceId) return;
    setIsGuidanceLoading(true);
    setGuidanceError(null);
    try {
      const guidance = await client.getVirtualLabKaliGuidance(workspaceId);
      setKaliGuidance(guidance);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load official Kali Linux guidance.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setGuidanceError(info.message);
    } finally {
      setIsGuidanceLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadDevices = useCallback(async () => {
    if (!workspaceId) return;
    setIsDevicesLoading(true);
    setDevicesError(null);
    try {
      const response = await client.listLocalDevices(workspaceId);
      setDevices(response.items);
      const vmCapable = response.items.filter(
        (device) => device.status === 'ACTIVE' && device.capabilities.includes('vm_manage'),
      );
      setReqDeviceId((current) =>
        current && vmCapable.some((device) => device.id === current)
          ? current
          : (vmCapable[0]?.id ?? ''),
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load paired Local Agent devices.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setDevicesError(info.message);
    } finally {
      setIsDevicesLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadPlans = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++plansRequestRef.current;
    setIsPlansLoading(true);
    setPlansError(null);
    try {
      const response = await client.listVirtualLabPlans(workspaceId, { limit: 100 });
      if (plansRequestRef.current !== requestId) return;
      setPlans(response.items);
      setSelectedPlanId((current) => {
        if (current && response.items.some((plan) => plan.id === current)) {
          return current;
        }
        return response.items[0]?.id ?? '';
      });
    } catch (error) {
      if (plansRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load Virtual Lab VM plans.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPlansError(info.message);
    } finally {
      if (plansRequestRef.current === requestId) {
        setIsPlansLoading(false);
      }
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadPlanDetail = useCallback(
    async (planId: string) => {
      if (!workspaceId || !planId) {
        setPlanDetail(null);
        setPlanDetailError(null);
        return;
      }
      const requestId = ++planDetailRequestRef.current;
      setIsPlanDetailLoading(true);
      setPlanDetailError(null);
      try {
        const detail = await client.getVirtualLabPlan(workspaceId, planId);
        if (planDetailRequestRef.current !== requestId) return;
        setPlanDetail(detail);
      } catch (error) {
        if (planDetailRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load Virtual Lab VM plan details.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setPlanDetailError(info.message);
      } finally {
        if (planDetailRequestRef.current === requestId) {
          setIsPlanDetailLoading(false);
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
      const response = await client.listVirtualLabActions(workspaceId, {
        planId: actionPlanFilter || undefined,
        status: actionStatusFilter || undefined,
        limit: 50,
      });
      if (actionsRequestRef.current !== requestId) return;
      setActions(response.items);
      setActionsTotal(response.total);
    } catch (error) {
      if (actionsRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load Virtual Lab action requests.');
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
  }, [actionPlanFilter, actionStatusFilter, client, handleUnauthenticated, workspaceId]);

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
    void Promise.all([loadGuidance(), loadDevices(), loadPlans()]);
  }, [workspace, isInitialLoading, loadGuidance, loadDevices, loadPlans]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    if (!selectedPlanId) {
      planDetailRequestRef.current += 1;
      setPlanDetail(null);
      setPlanDetailError(null);
      return;
    }
    setAckBridgedWarning(false);
    setConfirmBridgedCheck(false);
    setBridgedError(null);
    void loadPlanDetail(selectedPlanId);
  }, [workspace, isInitialLoading, selectedPlanId, loadPlanDetail]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void loadActions();
  }, [workspace, isInitialLoading, loadActions]);

  function buildAgentClient(overridePort?: number) {
    const rawUrl =
      agentUrlInput.trim() || `http://127.0.0.1:${overridePort ?? DEFAULT_LOCAL_AGENT_PORT}`;
    const validatedUrl = assertLoopbackAgentUrl(rawUrl);
    if (!deviceTokenInput.trim()) {
      throw new LocalAgentVirtualLabError(
        'Enter your active Local Agent device token (from pairing) before calling the loopback agent.',
        401,
        'MISSING_DEVICE_TOKEN',
      );
    }
    return createVirtualLabAgentClient({
      agentBaseUrl: validatedUrl,
      deviceToken: deviceTokenInput.trim(),
    });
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

  async function handleCheckHostResources(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setHostCheckError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsedInput = virtualLabHostResourcesRequestSchema.safeParse({
      targetPath: hostTargetPath.trim() ? hostTargetPath.trim() : undefined,
    });
    if (!parsedInput.success) {
      setHostCheckError(
        parsedInput.error.issues[0]?.message ?? 'Enter a valid host check configuration.',
      );
      return;
    }

    let agentClient: ReturnType<typeof createVirtualLabAgentClient>;
    try {
      agentClient = buildAgentClient();
    } catch (error) {
      setHostCheckError(
        error instanceof Error ? error.message : 'Invalid loopback Local Agent configuration.',
      );
      return;
    }

    setIsCheckingHost(true);
    try {
      const result = await agentClient.checkHostResources(parsedInput.data);
      setHostResources(result);
      setActionSuccess(
        `Inspected host resources via loopback Python Local Agent (${result.cpuCores} cores, ${result.freeDiskGb} GB free disk).`,
      );
    } catch (error) {
      if (error instanceof LocalAgentVirtualLabError) {
        setHostCheckError(
          error.status === 401
            ? `Local Agent rejected device token (401): ${error.message}`
            : error.message,
        );
      } else {
        setHostCheckError(getApiErrorInfo(error, 'Failed to inspect host resources.').message);
      }
    } finally {
      setIsCheckingHost(false);
    }
  }

  async function handleVerifySha256(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setVerifyShaError(null);
    setVerifyShaResult(null);
    setActionError(null);
    setActionSuccess(null);

    const parsedInput = virtualLabVerifySha256RequestSchema.safeParse({
      repositoryId: verifyRepoId.trim() ? verifyRepoId.trim() : undefined,
      filePath: verifyFilePath,
      expectedSha256: verifyExpectedSha256,
    });
    if (!parsedInput.success) {
      setVerifyShaError(
        parsedInput.error.issues[0]?.message ??
          'Provide an allowlisted file path and a valid 64-character SHA-256 hex digest.',
      );
      return;
    }

    let agentClient: ReturnType<typeof createVirtualLabAgentClient>;
    try {
      agentClient = buildAgentClient();
    } catch (error) {
      setVerifyShaError(
        error instanceof Error ? error.message : 'Invalid loopback Local Agent configuration.',
      );
      return;
    }

    setIsVerifyingSha(true);
    try {
      const result = await agentClient.verifySha256(parsedInput.data);
      setVerifyShaResult(result);
      setActionSuccess(
        result.matches
          ? `SHA-256 verified: ${result.filePath} matches expected digest.`
          : `SHA-256 mismatch detected for ${result.filePath}. Do not use an unverified image.`,
      );
    } catch (error) {
      if (error instanceof LocalAgentVirtualLabError) {
        setVerifyShaError(
          error.status === 401
            ? `Local Agent rejected device token (401): ${error.message}`
            : error.message,
        );
      } else {
        setVerifyShaError(getApiErrorInfo(error, 'Failed to verify file SHA-256.').message);
      }
    } finally {
      setIsVerifyingSha(false);
    }
  }

  async function handleCreatePlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreatePlanError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = createVirtualLabPlanSchema.safeParse({
      name: newPlanName,
      vmName: newVmName,
      guestOs: newGuestOs,
      cpuCount: newCpuCount,
      memoryMb: newMemoryMb,
      diskGb: newDiskGb,
      networkMode: newNetworkMode,
      notes: newPlanNotes.trim() ? newPlanNotes.trim() : undefined,
    });
    if (!parsed.success) {
      setCreatePlanError(parsed.error.issues[0]?.message ?? 'Enter valid VM plan parameters.');
      return;
    }

    setIsCreatingPlan(true);
    try {
      const created = await client.createVirtualLabPlan(workspaceId, parsed.data);
      setNewPlanName('');
      setNewVmName('');
      setNewPlanNotes('');
      setNewNetworkMode('NAT');
      await loadPlans();
      setSelectedPlanId(created.id);
      setActionSuccess(
        `Created VM plan "${created.name}" (${created.vmName}) with isolated ${created.networkMode} networking.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to create Virtual Lab VM plan.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setCreatePlanError(info.message);
    } finally {
      setIsCreatingPlan(false);
    }
  }

  async function handleConfirmBridged(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedPlan) return;
    setBridgedError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = confirmVirtualLabBridgedSchema.safeParse({
      confirmBridged: confirmBridgedCheck,
      acknowledgeWarning: ackBridgedWarning,
    });
    if (!parsed.success) {
      setBridgedError(
        'Both explicit warning acknowledgement and bridged confirmation checkboxes must be checked.',
      );
      return;
    }

    setIsConfirmingBridged(true);
    try {
      const updated = await client.confirmVirtualLabBridged(
        workspaceId,
        selectedPlan.id,
        parsed.data,
      );
      setAckBridgedWarning(false);
      setConfirmBridgedCheck(false);
      await Promise.all([loadPlans(), loadPlanDetail(updated.id)]);
      setActionSuccess(`Explicitly confirmed BRIDGED networking for VM plan "${updated.name}".`);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to confirm bridged networking.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setBridgedError(info.message);
    } finally {
      setIsConfirmingBridged(false);
    }
  }

  async function handleCreateSnapshot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedPlan) return;
    setSnapshotError(null);
    setActionError(null);
    setActionSuccess(null);

    const parsed = createVirtualLabSnapshotSchema.safeParse({
      snapshotName: snapshotNameInput,
      description: snapshotDescInput.trim() ? snapshotDescInput.trim() : undefined,
    });
    if (!parsed.success) {
      setSnapshotError(
        parsed.error.issues[0]?.message ?? 'Enter a valid alphanumeric snapshot name.',
      );
      return;
    }

    setIsCreatingSnapshot(true);
    try {
      const created = await client.createVirtualLabSnapshot(
        workspaceId,
        selectedPlan.id,
        parsed.data,
      );
      setSnapshotNameInput('');
      setSnapshotDescInput('');
      await loadPlanDetail(selectedPlan.id);
      setActionSuccess(
        `Recorded snapshot "${created.snapshotName}" for VM plan "${selectedPlan.name}".`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to record Virtual Lab snapshot.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setSnapshotError(info.message);
    } finally {
      setIsCreatingSnapshot(false);
    }
  }

  async function handleCreateAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedPlan) return;
    setCreateActionError(null);
    setActionError(null);
    setActionSuccess(null);

    if ((reqActionType === 'MODIFY_VM' || reqActionType === 'DELETE_VM') && !hasSnapshot) {
      setCreateActionError(
        'Snapshot required before modifying or deleting VM. Record a snapshot first.',
      );
      return;
    }

    const modifySpecs =
      reqActionType === 'MODIFY_VM'
        ? {
            cpuCount: reqModifyCpu.trim() ? reqModifyCpu.trim() : undefined,
            memoryMb: reqModifyMemory.trim() ? reqModifyMemory.trim() : undefined,
            networkMode: reqModifyNetworkMode || undefined,
          }
        : undefined;

    const parsed = createVirtualLabActionSchema.safeParse({
      planId: selectedPlan.id,
      deviceId: reqDeviceId,
      actionType: reqActionType,
      snapshotName: reqActionType === 'CREATE_SNAPSHOT' ? reqSnapshotName : undefined,
      modifySpecs,
      note: reqActionNote.trim() ? reqActionNote.trim() : undefined,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const prefix = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      setCreateActionError(
        issue ? `${prefix}${issue.message}` : 'Enter valid Virtual Lab action parameters.',
      );
      return;
    }

    setIsCreatingAction(true);
    try {
      const created = await client.createVirtualLabAction(workspaceId, parsed.data);
      setReqSnapshotName('');
      setReqModifyCpu('');
      setReqModifyMemory('');
      setReqModifyNetworkMode('');
      setReqActionNote('');
      await Promise.all([loadActions(), loadPlanDetail(selectedPlan.id)]);
      setActionSuccess(
        `Created ${created.actionType} consent request (preview SHA-256 ${created.previewSha256.slice(0, 12)}...). Approve below before executing on the Local Agent.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to request Virtual Lab VM action.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setCreateActionError(info.message);
    } finally {
      setIsCreatingAction(false);
    }
  }

  async function handleDecideAction(
    action: VirtualLabActionRequestSummary,
    decision: 'approve' | 'deny',
  ) {
    setActionError(null);
    setActionSuccess(null);
    setDecisionErrors((prev) => {
      const next = { ...prev };
      delete next[action.id];
      return next;
    });

    const parsed = decideVirtualLabActionSchema.safeParse({
      decision,
      reason: decisionReasons[action.id]?.trim() ? decisionReasons[action.id]!.trim() : undefined,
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
      const result = await client.decideVirtualLabAction(workspaceId, action.id, parsed.data);
      setDecisionReasons((prev) => ({ ...prev, [action.id]: '' }));
      setActions((prev) =>
        prev.map((item) => (item.id === result.action.id ? result.action : item)),
      );

      if (decision === 'approve' && result.consentToken) {
        const token = result.consentToken;
        setOneTimeConsentTokens((prev) => ({ ...prev, [result.action.id]: token }));
        setActionSuccess(
          `Approved ${result.action.actionType}. Single-use consent token is shown once below for Local Agent execution.`,
        );
      } else {
        setOneTimeConsentTokens((prev) => {
          const next = { ...prev };
          delete next[result.action.id];
          return next;
        });
        setActionSuccess(
          `Denied ${result.action.actionType}. Denied actions can never execute on the Local Agent.`,
        );
      }
    } catch (error) {
      const info = getApiErrorInfo(error, `Failed to ${decision} Virtual Lab action.`);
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

  async function handleExecuteOnLocalAgent(action: VirtualLabActionRequestSummary) {
    setActionError(null);
    setActionSuccess(null);
    setExecutionErrors((prev) => {
      const next = { ...prev };
      delete next[action.id];
      return next;
    });

    const consentToken = oneTimeConsentTokens[action.id];
    if (!consentToken) {
      setExecutionErrors((prev) => ({
        ...prev,
        [action.id]:
          'Single-use consentToken is not in memory. Approve a new action request if the token was dismissed or already used.',
      }));
      return;
    }

    const plan = planById.get(action.planId) ?? selectedPlan;
    if (!plan) {
      setExecutionErrors((prev) => ({
        ...prev,
        [action.id]: 'Associated VM plan could not be resolved; refresh VM plans first.',
      }));
      return;
    }

    const device = deviceById.get(action.deviceId);
    let agentClient: ReturnType<typeof createVirtualLabAgentClient>;
    try {
      agentClient = buildAgentClient(device?.loopbackPort);
    } catch (error) {
      setExecutionErrors((prev) => ({
        ...prev,
        [action.id]:
          error instanceof Error ? error.message : 'Invalid loopback Local Agent configuration.',
      }));
      return;
    }

    let effectiveNetworkMode: VirtualLabNetworkMode = plan.networkMode;
    if (action.actionType === 'MODIFY_VM') {
      const nicIdx = action.commandArgs.indexOf('--nic1');
      if (nicIdx !== -1 && nicIdx + 1 < action.commandArgs.length) {
        const nicArg = action.commandArgs[nicIdx + 1];
        if (nicArg === 'nat') effectiveNetworkMode = 'NAT';
        else if (nicArg === 'hostonly') effectiveNetworkMode = 'HOST_ONLY';
        else if (nicArg === 'intnet') effectiveNetworkMode = 'INTERNAL';
        else if (nicArg === 'bridged') effectiveNetworkMode = 'BRIDGED';
      }
    }

    setExecutingActionId(action.id);
    try {
      const executed = await agentClient.executeVirtualLabAction({
        actionId: action.id,
        consentToken,
        planId: plan.id,
        vmName: plan.vmName,
        networkMode: effectiveNetworkMode,
        actionType: action.actionType,
        commandArgs: action.commandArgs,
        previewSha256: action.previewSha256,
      });

      setOneTimeConsentTokens((prev) => {
        const next = { ...prev };
        delete next[action.id];
        return next;
      });
      setExecutionResults((prev) => ({ ...prev, [action.id]: executed }));
      await Promise.all([
        loadPlans(),
        loadActions(),
        selectedPlanId === plan.id ? loadPlanDetail(plan.id) : Promise.resolve(),
      ]);
      setActionSuccess(
        executed.exitCode === 0
          ? `Executed VBoxManage for ${action.actionType} on "${plan.vmName}" (exit code 0).`
          : `VBoxManage exited with code ${executed.exitCode} for ${action.actionType}.`,
      );
    } catch (error) {
      if (error instanceof LocalAgentVirtualLabError) {
        if (error.status === 503) {
          setExecutionErrors((prev) => ({
            ...prev,
            [action.id]: `Hypervisor unavailable (503): ${error.message}`,
          }));
        } else {
          setExecutionErrors((prev) => ({
            ...prev,
            [action.id]: `Local Agent (${error.status}): ${error.message}`,
          }));
        }
      } else {
        setExecutionErrors((prev) => ({
          ...prev,
          [action.id]: getApiErrorInfo(error, 'Failed executing Virtual Lab action.').message,
        }));
      }
    } finally {
      setExecutingActionId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Virtual Lab" />
        <StateNotice variant="loading" title="Loading Virtual Lab">
          Loading workspace session, Kali guidance, VM plans, and consent queue...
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
        <PageHeader title="Virtual Lab" />
        <StateNotice
          variant="error"
          title="Unable to Load Virtual Lab"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Virtual Lab page.'}
        </StateNotice>
      </AppShell>
    );
  }

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={{ id: workspace.id, name: workspace.name, role: workspace.role }}
      activeSection="virtual-lab"
      headerActions={
        <div className={uiStyles.row}>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => {
              void loadGuidance();
              void loadDevices();
              void loadPlans();
              void loadActions();
              if (selectedPlanId) {
                void loadPlanDetail(selectedPlanId);
              }
            }}
            disabled={isGuidanceLoading || isDevicesLoading || isPlansLoading || isActionsLoading}
          >
            Refresh
          </Button>
        </div>
      }
    >
      <PageHeader
        title="Virtual Lab Assistant"
        meta={`Workspace: ${workspace.name}`}
        description="Plan isolated Kali Linux VMs, inspect host resources and SHA-256 digests via the loopback Python Local Agent, enforce snapshots before changes, and approve every VBoxManage command explicitly."
      />

      <StateNotice
        variant="info"
        title="VM-Only Boundary — No Hypervisor Install & No Host OS Changes"
      >
        <span>
          ATLAS only plans and manages VirtualBox VMs through explicit per-action{' '}
          <code>vm_manage</code> consent on your loopback Python Local Agent (<code>127.0.0.1</code>
          ). ATLAS never installs VirtualBox or any hypervisor, never modifies the host OS, never
          enables bridged networking or elevated privileges automatically, and never hardcodes ISO
          checksums.
        </span>
      </StateNotice>

      {!canEdit && (
        <StateNotice variant="info" title={`Read-only Access (${workspace.role})`}>
          Viewers can inspect official Kali guidance, VM plans, snapshots, and action consent logs,
          but cannot create plans, confirm bridged networking, record snapshots, or request/approve
          VM actions.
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

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="1. Host Resource & Hypervisor Check"
          description="Read-only inspection via the loopback Python Local Agent (POST /v1/virtual-lab/host-resources). Device tokens remain in memory only and are never saved in browser storage."
          actions={<Badge variant="accent">Read-Only Probe</Badge>}
        >
          {hostCheckError && <StateNotice variant="error">{hostCheckError}</StateNotice>}

          <form className={uiStyles.stack} onSubmit={handleCheckHostResources}>
            <FormField
              id="vl-agent-url"
              label="Loopback Local Agent URL"
              hint="Strictly validated loopback only (127.0.0.1, localhost, or [::1])."
              required
            >
              <input
                id="vl-agent-url"
                type="url"
                className={inputClassName()}
                value={agentUrlInput}
                onChange={(event) => setAgentUrlInput(event.target.value)}
                placeholder="http://127.0.0.1:4765"
                disabled={isCheckingHost || isVerifyingSha}
                required
              />
            </FormField>

            <FormField
              id="vl-device-token"
              label="Local Agent Device Token"
              hint="Issued once when pairing the Python Local Agent on 127.0.0.1."
              required
            >
              <input
                id="vl-device-token"
                type="password"
                className={inputClassName()}
                value={deviceTokenInput}
                onChange={(event) => setDeviceTokenInput(event.target.value)}
                placeholder="atlas_dev_..."
                autoComplete="off"
                disabled={isCheckingHost || isVerifyingSha}
                required
              />
            </FormField>

            <FormField
              id="vl-host-target-path"
              label="Allowlisted Path for Disk Probe (optional)"
              hint="Leave empty to probe the system drive; otherwise specify a relative path inside an allowlisted directory."
            >
              <input
                id="vl-host-target-path"
                type="text"
                className={inputClassName()}
                value={hostTargetPath}
                onChange={(event) => setHostTargetPath(event.target.value)}
                placeholder="."
                maxLength={1024}
                disabled={isCheckingHost}
              />
            </FormField>

            <Button type="submit" variant="primary" disabled={isCheckingHost}>
              {isCheckingHost ? 'Checking Host Resources...' : 'Check Host Resources'}
            </Button>
          </form>

          {hostResources && (
            <div className={uiStyles.stack}>
              <div className={uiStyles.gridMetrics}>
                <div className={uiStyles.metricTile}>
                  <span className={uiStyles.metricLabel}>CPU Cores</span>
                  <span className={uiStyles.metricValue}>{hostResources.cpuCores}</span>
                </div>
                <div className={uiStyles.metricTile}>
                  <span className={uiStyles.metricLabel}>Available / Total RAM</span>
                  <span className={uiStyles.metricValue}>
                    {hostResources.availableMemoryMb} / {hostResources.totalMemoryMb} MB
                  </span>
                </div>
                <div className={uiStyles.metricTile}>
                  <span className={uiStyles.metricLabel}>Free / Total Disk</span>
                  <span className={uiStyles.metricValue}>
                    {hostResources.freeDiskGb} / {hostResources.totalDiskGb} GB
                  </span>
                </div>
                <div className={uiStyles.metricTile}>
                  <span className={uiStyles.metricLabel}>VirtualBox VBoxManage</span>
                  <span className={uiStyles.metricValue}>
                    {hostResources.hypervisor.virtualBoxAvailable ? 'Available' : 'Not Found'}
                  </span>
                </div>
              </div>

              <div className={uiStyles.metaText}>
                Platform: <code>{hostResources.platform}</code> · VBoxManage:{' '}
                <code>{hostResources.hypervisor.vboxManageVersion ?? 'unavailable'}</code> ·
                Hyper-V:{' '}
                <code>
                  {hostResources.hypervisor.hyperVStatus ??
                    (hostResources.hypervisor.hyperVAvailable === null ? 'N/A' : 'Unavailable')}
                </code>{' '}
                · Checked: {formatDateTime(hostResources.checkedAt)}
              </div>

              {hostResources.warnings.length > 0 && (
                <StateNotice variant="warn" title="Host Limit & Hypervisor Warnings">
                  <ul className={uiStyles.stack}>
                    {hostResources.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </StateNotice>
              )}
            </div>
          )}
        </SectionCard>

        <SectionCard
          title="2. Official Kali Guidance & SHA-256 Verify"
          description="Official Kali Linux links and GPG + SHA256SUMS verification instructions (zero hardcoded ISO checksums)."
          busy={isGuidanceLoading}
        >
          {guidanceError && (
            <StateNotice
              variant="error"
              actions={
                <Button size="sm" onClick={() => void loadGuidance()}>
                  Retry
                </Button>
              }
            >
              {guidanceError}
            </StateNotice>
          )}

          {isGuidanceLoading ? (
            <StateNotice variant="loading">Loading official Kali guidance...</StateNotice>
          ) : kaliGuidance ? (
            <div className={uiStyles.stack}>
              <StateNotice variant="info" title="Security Policy">
                {kaliGuidance.securityNotice}
              </StateNotice>

              <DataList ariaLabel="Official Kali Linux resources">
                {kaliGuidance.officialLinks.map((link) => (
                  <DataListItem key={link.url}>
                    <div className={uiStyles.rowBetween}>
                      <strong>{link.label}</strong>
                      <a
                        className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open Official Link
                      </a>
                    </div>
                    <div className={uiStyles.metaText}>
                      <code>{link.url}</code>
                    </div>
                    <p className={uiStyles.mutedText}>{link.purpose}</p>
                  </DataListItem>
                ))}
              </DataList>

              <details className={uiStyles.detailsBox}>
                <summary className={uiStyles.detailsSummary}>
                  GPG Signature &amp; SHA256SUMS Verification Steps
                </summary>
                <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                  <div>
                    <strong>1. GPG Signature Verification</strong>
                    <ol className={uiStyles.stack}>
                      {kaliGuidance.gpgSignatureVerificationSteps.map((step) => (
                        <li key={step} className={uiStyles.metaText}>
                          {step}
                        </li>
                      ))}
                    </ol>
                  </div>
                  <div>
                    <strong>2. SHA256SUMS Checksum Verification</strong>
                    <ol className={uiStyles.stack}>
                      {kaliGuidance.checksumVerificationSteps.map((step) => (
                        <li key={step} className={uiStyles.metaText}>
                          {step}
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>
              </details>
            </div>
          ) : null}

          <form
            className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
            onSubmit={handleVerifySha256}
          >
            <h3>Verify Local File SHA-256 (Read-Only)</h3>
            {verifyShaError && <StateNotice variant="error">{verifyShaError}</StateNotice>}

            <FormField
              id="vl-sha-file-path"
              label="Allowlisted Relative File Path"
              hint="Uses the loopback URL & device token from Section 1; file must reside inside an active allowlisted directory."
              required
            >
              <input
                id="vl-sha-file-path"
                type="text"
                className={inputClassName()}
                value={verifyFilePath}
                onChange={(event) => setVerifyFilePath(event.target.value)}
                placeholder="kali-linux-2026.1-installer-amd64.iso"
                maxLength={1024}
                disabled={isVerifyingSha}
                required
              />
            </FormField>

            <FormField
              id="vl-sha-expected"
              label="Expected SHA-256 Digest (from verified SHA256SUMS)"
              required
            >
              <input
                id="vl-sha-expected"
                type="text"
                className={inputClassName()}
                value={verifyExpectedSha256}
                onChange={(event) => setVerifyExpectedSha256(event.target.value)}
                placeholder="64-character SHA-256 hex digest"
                maxLength={64}
                disabled={isVerifyingSha}
                required
              />
            </FormField>

            <FormField id="vl-sha-repo-id" label="Repository ID (optional)">
              <input
                id="vl-sha-repo-id"
                type="text"
                className={inputClassName()}
                value={verifyRepoId}
                onChange={(event) => setVerifyRepoId(event.target.value)}
                placeholder="Optional allowlist repository ID"
                maxLength={128}
                disabled={isVerifyingSha}
              />
            </FormField>

            <Button type="submit" variant="secondary" disabled={isVerifyingSha}>
              {isVerifyingSha ? 'Hashing File...' : 'Verify SHA-256 via Local Agent'}
            </Button>

            {verifyShaResult && (
              <StateNotice
                variant={verifyShaResult.matches ? 'ok' : 'error'}
                title={verifyShaResult.matches ? 'SHA-256 Match' : 'SHA-256 Mismatch'}
              >
                <span>
                  File: <code>{verifyShaResult.filePath}</code> ({verifyShaResult.sizeBytes} bytes)
                </span>
                <span>
                  Actual: <code>{verifyShaResult.actualSha256}</code>
                </span>
                <span>
                  Expected: <code>{verifyShaResult.expectedSha256}</code>
                </span>
              </StateNotice>
            )}
          </form>
        </SectionCard>
      </div>

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="3. VM Plans (Safe Isolated Defaults)"
          description="Plan creation defaults to NAT and strictly disallows BRIDGED networking on creation."
          actions={<span className={uiStyles.metaText}>{plans.length} plans</span>}
        >
          {plansError && (
            <StateNotice
              variant="error"
              actions={
                <Button size="sm" onClick={() => void loadPlans()}>
                  Retry
                </Button>
              }
            >
              {plansError}
            </StateNotice>
          )}

          {isPlansLoading ? (
            <StateNotice variant="loading">Loading Virtual Lab VM plans...</StateNotice>
          ) : plans.length === 0 ? (
            <StateNotice variant="empty">
              No VM plans yet. Create an isolated NAT/HOST_ONLY/INTERNAL VM plan below.
            </StateNotice>
          ) : (
            <DataList ariaLabel="Virtual Lab VM plans" scrollable maxHeight={340}>
              {plans.map((plan) => {
                const isSelected = plan.id === selectedPlanId;
                return (
                  <DataListItem key={plan.id} active={isSelected} as="article">
                    <div className={uiStyles.rowBetween}>
                      <div>
                        <strong>{plan.name}</strong>{' '}
                        <span className={uiStyles.metaText}>
                          <code>{plan.vmName}</code>
                        </span>
                      </div>
                      <div className={uiStyles.row}>
                        <Badge variant={getNetworkModeVariant(plan.networkMode)}>
                          {plan.networkMode}
                        </Badge>
                        <Badge variant={getPlanStatusVariant(plan.status)}>{plan.status}</Badge>
                      </div>
                    </div>

                    <div className={uiStyles.metaText}>
                      OS: <code>{plan.guestOs}</code> · {plan.cpuCount} vCPU · {plan.memoryMb} MB
                      RAM · {plan.diskGb} GB disk
                      {plan.bridgedWarningAccepted ? ' · Bridged warning accepted' : ''}
                    </div>

                    {plan.notes && <p className={uiStyles.mutedText}>{plan.notes}</p>}

                    <div className={uiStyles.rowBetween}>
                      <span className={uiStyles.metaText}>
                        Updated {formatDateTime(plan.updatedAt)}
                      </span>
                      <Button
                        size="sm"
                        variant={isSelected ? 'primary' : 'secondary'}
                        onClick={() => setSelectedPlanId(plan.id)}
                      >
                        {isSelected ? 'Selected Plan' : 'Inspect Plan'}
                      </Button>
                    </div>
                  </DataListItem>
                );
              })}
            </DataList>
          )}

          {canEdit ? (
            <form
              className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
              onSubmit={handleCreatePlan}
            >
              <h3>Create VM Plan</h3>
              {createPlanError && <StateNotice variant="error">{createPlanError}</StateNotice>}

              <div className={uiStyles.gridTwo}>
                <FormField id="vl-plan-name" label="Plan Label" required>
                  <input
                    id="vl-plan-name"
                    type="text"
                    className={inputClassName()}
                    value={newPlanName}
                    onChange={(event) => setNewPlanName(event.target.value)}
                    placeholder="Kali Isolated Lab"
                    maxLength={120}
                    disabled={isCreatingPlan}
                    required
                  />
                </FormField>

                <FormField
                  id="vl-plan-vm-name"
                  label="VirtualBox VM Name"
                  hint="Starts with alphanumeric; only [A-Za-z0-9._-] (max 63)."
                  required
                >
                  <input
                    id="vl-plan-vm-name"
                    type="text"
                    className={inputClassName()}
                    value={newVmName}
                    onChange={(event) => setNewVmName(event.target.value)}
                    placeholder="kali-lab-01"
                    maxLength={63}
                    disabled={isCreatingPlan}
                    required
                  />
                </FormField>
              </div>

              <div className={uiStyles.gridTwo}>
                <FormField id="vl-plan-guest-os" label="Guest OS Type">
                  <input
                    id="vl-plan-guest-os"
                    type="text"
                    className={inputClassName()}
                    value={newGuestOs}
                    onChange={(event) => setNewGuestOs(event.target.value)}
                    placeholder="Debian_64"
                    maxLength={64}
                    disabled={isCreatingPlan}
                  />
                </FormField>

                <FormField id="vl-plan-network" label="Initial Network Mode">
                  <select
                    id="vl-plan-network"
                    className={selectClassName()}
                    value={newNetworkMode}
                    onChange={(event) =>
                      setNewNetworkMode(event.target.value as VirtualLabSafeNetworkMode)
                    }
                    disabled={isCreatingPlan}
                  >
                    {SAFE_NETWORK_MODES.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </FormField>
              </div>

              <div className={uiStyles.gridMetrics}>
                <FormField id="vl-plan-cpu" label="CPU Cores (1–16)">
                  <input
                    id="vl-plan-cpu"
                    type="number"
                    min={1}
                    max={16}
                    className={inputClassName()}
                    value={newCpuCount}
                    onChange={(event) => setNewCpuCount(event.target.value)}
                    disabled={isCreatingPlan}
                  />
                </FormField>

                <FormField id="vl-plan-ram" label="Memory MB (512–65536)">
                  <input
                    id="vl-plan-ram"
                    type="number"
                    min={512}
                    max={65536}
                    className={inputClassName()}
                    value={newMemoryMb}
                    onChange={(event) => setNewMemoryMb(event.target.value)}
                    disabled={isCreatingPlan}
                  />
                </FormField>

                <FormField id="vl-plan-disk" label="Disk GB (10–2048)">
                  <input
                    id="vl-plan-disk"
                    type="number"
                    min={10}
                    max={2048}
                    className={inputClassName()}
                    value={newDiskGb}
                    onChange={(event) => setNewDiskGb(event.target.value)}
                    disabled={isCreatingPlan}
                  />
                </FormField>
              </div>

              <FormField id="vl-plan-notes" label="Notes (optional)">
                <textarea
                  id="vl-plan-notes"
                  className={textareaClassName()}
                  rows={2}
                  value={newPlanNotes}
                  onChange={(event) => setNewPlanNotes(event.target.value)}
                  placeholder="Isolated Kali testing VM..."
                  maxLength={2000}
                  disabled={isCreatingPlan}
                />
              </FormField>

              <Button type="submit" variant="primary" disabled={isCreatingPlan}>
                {isCreatingPlan ? 'Creating VM Plan...' : 'Create Isolated VM Plan'}
              </Button>
            </form>
          ) : null}
        </SectionCard>

        <SectionCard
          title="4. Plan Detail, Bridged Warning & Snapshots"
          description="Explicit confirmation is required before switching any VM plan to BRIDGED. MODIFY_VM and DELETE_VM remain blocked until at least one snapshot is recorded."
          busy={isPlanDetailLoading}
          actions={
            selectedPlan ? (
              <Badge variant={getNetworkModeVariant(selectedPlan.networkMode)}>
                {selectedPlan.networkMode}
              </Badge>
            ) : undefined
          }
        >
          {planDetailError && (
            <StateNotice
              variant="error"
              actions={
                selectedPlanId ? (
                  <Button size="sm" onClick={() => void loadPlanDetail(selectedPlanId)}>
                    Retry
                  </Button>
                ) : undefined
              }
            >
              {planDetailError}
            </StateNotice>
          )}

          {!selectedPlan ? (
            <StateNotice variant="empty">
              Select or create a VM plan on the left to manage bridged confirmation and snapshots.
            </StateNotice>
          ) : (
            <div className={uiStyles.stack}>
              <div className={uiStyles.metaText}>
                Selected: <strong>{selectedPlan.name}</strong> (<code>{selectedPlan.vmName}</code>)
                · Status: <code>{selectedPlan.status}</code> · Snapshots:{' '}
                <strong>{selectedSnapshots.length}</strong>
              </div>

              <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                <h3>Bridged Networking Confirmation</h3>
                {selectedPlan.networkMode === 'BRIDGED' && selectedPlan.bridgedWarningAccepted ? (
                  <StateNotice variant="warn" title="BRIDGED Networking Confirmed">
                    Confirmed at {formatDateTime(selectedPlan.bridgedConfirmedAt)}. This VM may
                    attach directly to the host LAN when modified/started.
                  </StateNotice>
                ) : (
                  <div className={uiStyles.stack}>
                    <StateNotice variant="warn" title="LAN Exposure Warning">
                      Switching a VM to <code>BRIDGED</code> places it directly on your physical
                      network segment alongside host and peer devices. Only enable bridged mode with
                      explicit acknowledgement.
                    </StateNotice>

                    {bridgedError && <StateNotice variant="error">{bridgedError}</StateNotice>}

                    {canEdit && selectedPlan.status !== 'DELETED' ? (
                      <form className={uiStyles.stack} onSubmit={handleConfirmBridged}>
                        <label className={checkboxLabelClassName()}>
                          <input
                            type="checkbox"
                            checked={ackBridgedWarning}
                            onChange={(event) => setAckBridgedWarning(event.target.checked)}
                            disabled={isConfirmingBridged}
                          />
                          <span>
                            I acknowledge the security warning that BRIDGED networking exposes the
                            VM directly to the local LAN.
                          </span>
                        </label>

                        <label className={checkboxLabelClassName()}>
                          <input
                            type="checkbox"
                            checked={confirmBridgedCheck}
                            onChange={(event) => setConfirmBridgedCheck(event.target.checked)}
                            disabled={isConfirmingBridged}
                          />
                          <span>
                            Confirm switching VM plan <code>{selectedPlan.vmName}</code> to BRIDGED
                            networking.
                          </span>
                        </label>

                        <Button
                          type="submit"
                          variant="danger"
                          disabled={
                            isConfirmingBridged || !ackBridgedWarning || !confirmBridgedCheck
                          }
                        >
                          {isConfirmingBridged
                            ? 'Confirming Bridged Mode...'
                            : 'Confirm Bridged Networking'}
                        </Button>
                      </form>
                    ) : null}
                  </div>
                )}
              </div>

              <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                <div className={uiStyles.rowBetween}>
                  <h3>Recorded Snapshots</h3>
                  <Badge variant={hasSnapshot ? 'ok' : 'warn'}>
                    {hasSnapshot ? `${selectedSnapshots.length} recorded` : 'Snapshot required'}
                  </Badge>
                </div>

                {selectedSnapshots.length === 0 ? (
                  <StateNotice variant="empty">
                    No snapshots recorded yet. <code>MODIFY_VM</code> and <code>DELETE_VM</code>{' '}
                    actions are blocked until at least one snapshot exists.
                  </StateNotice>
                ) : (
                  <DataTable
                    caption="Snapshots for selected VM plan"
                    columns={[
                      { key: 'name', header: 'Snapshot' },
                      { key: 'desc', header: 'Description' },
                      { key: 'created', header: 'Created' },
                    ]}
                  >
                    {selectedSnapshots.map((snap) => (
                      <tr key={snap.id}>
                        <td>
                          <code>{snap.snapshotName}</code>
                        </td>
                        <td>{snap.description ?? '—'}</td>
                        <td>{formatDateTime(snap.createdAt)}</td>
                      </tr>
                    ))}
                  </DataTable>
                )}

                {canEdit && selectedPlan.status !== 'DELETED' ? (
                  <form className={uiStyles.stack} onSubmit={handleCreateSnapshot}>
                    {snapshotError && <StateNotice variant="error">{snapshotError}</StateNotice>}

                    <div className={uiStyles.gridTwo}>
                      <FormField id="vl-snap-name" label="Snapshot Name" required>
                        <input
                          id="vl-snap-name"
                          type="text"
                          className={inputClassName()}
                          value={snapshotNameInput}
                          onChange={(event) => setSnapshotNameInput(event.target.value)}
                          placeholder="pre-modify-baseline"
                          maxLength={63}
                          disabled={isCreatingSnapshot}
                          required
                        />
                      </FormField>

                      <FormField id="vl-snap-desc" label="Description (optional)">
                        <input
                          id="vl-snap-desc"
                          type="text"
                          className={inputClassName()}
                          value={snapshotDescInput}
                          onChange={(event) => setSnapshotDescInput(event.target.value)}
                          placeholder="Baseline state before CPU/network changes"
                          maxLength={1000}
                          disabled={isCreatingSnapshot}
                        />
                      </FormField>
                    </div>

                    <Button type="submit" variant="secondary" disabled={isCreatingSnapshot}>
                      {isCreatingSnapshot ? 'Recording Snapshot...' : 'Record Snapshot'}
                    </Button>
                  </form>
                ) : null}
              </div>
            </div>
          )}
        </SectionCard>
      </div>

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="5. Request Consent-Gated VM Action"
          description="VBoxManage command arguments are generated strictly server-side from the selected plan and never execute without explicit human consent."
        >
          {devicesError && <StateNotice variant="error">{devicesError}</StateNotice>}
          {createActionError && <StateNotice variant="error">{createActionError}</StateNotice>}

          {!canEdit ? (
            <p className={uiStyles.mutedText}>Viewers cannot request Virtual Lab VM actions.</p>
          ) : !selectedPlan ? (
            <StateNotice variant="empty">
              Select a VM plan above before requesting a VM action.
            </StateNotice>
          ) : activeVmDevices.length === 0 ? (
            <StateNotice variant="warn" title="No Active Device with vm_manage Capability">
              <span>
                Pair an active Local Agent device with the <code>vm_manage</code> capability in{' '}
                <Link href={`/workspaces/${encodeURIComponent(workspaceId)}/local-agent`}>
                  Local Agent Control
                </Link>{' '}
                before requesting Virtual Lab VM actions.
              </span>
            </StateNotice>
          ) : (
            <form className={uiStyles.stack} onSubmit={handleCreateAction}>
              <FormField id="vl-action-device" label="Target Device (vm_manage)" required>
                <select
                  id="vl-action-device"
                  className={selectClassName()}
                  value={reqDeviceId}
                  onChange={(event) => setReqDeviceId(event.target.value)}
                  disabled={isCreatingAction}
                  required
                >
                  {activeVmDevices.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.deviceName} (127.0.0.1:{device.loopbackPort})
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField id="vl-action-type" label="VM Action">
                <select
                  id="vl-action-type"
                  className={selectClassName()}
                  value={reqActionType}
                  onChange={(event) => setReqActionType(event.target.value as VirtualLabActionType)}
                  disabled={isCreatingAction}
                >
                  {ALL_ACTION_TYPES.map((opt) => {
                    const needsSnapshot =
                      (opt.value === 'MODIFY_VM' || opt.value === 'DELETE_VM') && !hasSnapshot;
                    return (
                      <option key={opt.value} value={opt.value} disabled={needsSnapshot}>
                        {opt.label}
                        {needsSnapshot ? ' [Blocked: record snapshot first]' : ''}
                      </option>
                    );
                  })}
                </select>
              </FormField>

              {!hasSnapshot && (
                <StateNotice variant="warn" title="Snapshot-Before-Change Guard">
                  <code>MODIFY_VM</code> and <code>DELETE_VM</code> remain disabled until at least
                  one snapshot is recorded for <code>{selectedPlan.vmName}</code>.
                </StateNotice>
              )}

              {reqActionType === 'CREATE_SNAPSHOT' && (
                <FormField id="vl-action-snapshot-name" label="Snapshot Name" required>
                  <input
                    id="vl-action-snapshot-name"
                    type="text"
                    className={inputClassName()}
                    value={reqSnapshotName}
                    onChange={(event) => setReqSnapshotName(event.target.value)}
                    placeholder="pre-upgrade-snap"
                    maxLength={63}
                    disabled={isCreatingAction}
                    required
                  />
                </FormField>
              )}

              {reqActionType === 'MODIFY_VM' && (
                <div className={uiStyles.gridMetrics}>
                  <FormField id="vl-mod-cpu" label="New CPU Cores (optional)">
                    <input
                      id="vl-mod-cpu"
                      type="number"
                      min={1}
                      max={16}
                      className={inputClassName()}
                      value={reqModifyCpu}
                      onChange={(event) => setReqModifyCpu(event.target.value)}
                      placeholder={String(selectedPlan.cpuCount)}
                      disabled={isCreatingAction}
                    />
                  </FormField>

                  <FormField id="vl-mod-ram" label="New Memory MB (optional)">
                    <input
                      id="vl-mod-ram"
                      type="number"
                      min={512}
                      max={65536}
                      className={inputClassName()}
                      value={reqModifyMemory}
                      onChange={(event) => setReqModifyMemory(event.target.value)}
                      placeholder={String(selectedPlan.memoryMb)}
                      disabled={isCreatingAction}
                    />
                  </FormField>

                  <FormField id="vl-mod-net" label="New Network Mode (optional)">
                    <select
                      id="vl-mod-net"
                      className={selectClassName()}
                      value={reqModifyNetworkMode}
                      onChange={(event) =>
                        setReqModifyNetworkMode(event.target.value as '' | VirtualLabNetworkMode)
                      }
                      disabled={isCreatingAction}
                    >
                      <option value="">Keep current ({selectedPlan.networkMode})</option>
                      <option value="NAT">NAT</option>
                      <option value="HOST_ONLY">HOST_ONLY</option>
                      <option value="INTERNAL">INTERNAL</option>
                      <option value="BRIDGED" disabled={!selectedPlan.bridgedWarningAccepted}>
                        BRIDGED
                        {!selectedPlan.bridgedWarningAccepted ? ' (Confirm Bridged first)' : ''}
                      </option>
                    </select>
                  </FormField>
                </div>
              )}

              <FormField id="vl-action-note" label="Note for Reviewer (optional)">
                <input
                  id="vl-action-note"
                  type="text"
                  className={inputClassName()}
                  value={reqActionNote}
                  onChange={(event) => setReqActionNote(event.target.value)}
                  placeholder="Describe why this VM change is needed..."
                  maxLength={1000}
                  disabled={isCreatingAction}
                />
              </FormField>

              <Button
                type="submit"
                variant="primary"
                disabled={
                  isCreatingAction ||
                  ((reqActionType === 'MODIFY_VM' || reqActionType === 'DELETE_VM') && !hasSnapshot)
                }
              >
                {isCreatingAction ? 'Requesting Consent...' : 'Request VM Action Consent'}
              </Button>
            </form>
          )}
        </SectionCard>

        <SectionCard
          title="6. Consent Queue & Local VBoxManage Execution"
          actions={<span className={uiStyles.metaText}>{actionsTotal} total</span>}
        >
          <div className={uiStyles.gridTwo}>
            <FormField id="vl-filter-plan" label="Filter by Plan">
              <select
                id="vl-filter-plan"
                className={selectClassName()}
                value={actionPlanFilter}
                onChange={(event) => setActionPlanFilter(event.target.value)}
              >
                <option value="">All VM plans</option>
                {plans.map((plan) => (
                  <option key={plan.id} value={plan.id}>
                    {plan.name} ({plan.vmName})
                  </option>
                ))}
              </select>
            </FormField>

            <FormField id="vl-filter-status" label="Filter by Status">
              <select
                id="vl-filter-status"
                className={selectClassName()}
                value={actionStatusFilter}
                onChange={(event) =>
                  setActionStatusFilter(event.target.value as '' | VirtualLabActionStatus)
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
            <StateNotice variant="loading">Loading Virtual Lab action queue...</StateNotice>
          ) : actions.length === 0 ? (
            <StateNotice variant="empty">
              No Virtual Lab action requests match the current filter.
            </StateNotice>
          ) : (
            <DataList ariaLabel="Virtual Lab action consent queue">
              {actions.map((action) => {
                const plan = planById.get(action.planId);
                const device = deviceById.get(action.deviceId);
                const isPending = action.status === 'PENDING_CONSENT';
                const isDeciding = decidingActionId === action.id;
                const isExecuting = executingActionId === action.id;
                const decisionError = decisionErrors[action.id];
                const executionError = executionErrors[action.id];
                const consentToken = oneTimeConsentTokens[action.id];
                const liveExecResult = executionResults[action.id];

                return (
                  <DataListItem key={action.id} as="article">
                    <div className={uiStyles.rowBetween}>
                      <div className={uiStyles.row}>
                        <strong>{action.actionType}</strong>
                        <span className={uiStyles.metaText}>
                          {plan ? `${plan.name} (${plan.vmName})` : action.planId}
                        </span>
                      </div>
                      <Badge variant={getActionStatusVariant(action.status)}>{action.status}</Badge>
                    </div>

                    <div className={uiStyles.metaText}>
                      Device: <strong>{device ? device.deviceName : action.deviceId}</strong> ·
                      Created: {formatDateTime(action.createdAt)}
                      {action.consentExpiresAt
                        ? ` · Consent expires: ${formatDateTime(action.consentExpiresAt)}`
                        : ''}
                    </div>

                    <div className={uiStyles.metaText}>
                      Preview SHA-256: <code>{action.previewSha256}</code>
                    </div>

                    <CodeBlock ariaLabel={`Server-generated VBoxManage command for ${action.id}`}>
                      {JSON.stringify(action.commandArgs)}
                    </CodeBlock>
                    <div className={uiStyles.metaText}>
                      Preview command: <code>{action.previewText}</code>
                    </div>

                    {consentToken && (
                      <div role="region" aria-label={`Single-use consent token for ${action.id}`}>
                        <StateNotice
                          variant="info"
                          title="Single-Use Consent Token (Shown Once)"
                          actions={
                            <div className={uiStyles.row}>
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void handleExecuteOnLocalAgent(action)}
                                disabled={isExecuting}
                              >
                                {isExecuting ? 'Executing...' : 'Execute on Local Agent'}
                              </Button>
                              <Button
                                size="sm"
                                onClick={() => void handleCopyText('consent token', consentToken)}
                                disabled={isExecuting}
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
                                disabled={isExecuting}
                              >
                                Hide
                              </Button>
                            </div>
                          }
                        >
                          <CodeBlock>{consentToken}</CodeBlock>
                          <span className={uiStyles.metaText}>
                            Uses your Local Agent URL + device token from Section 1 to call{' '}
                            <code>POST /v1/virtual-lab/actions/execute</code>. If VirtualBox is
                            absent, the agent returns <code>503</code> without consuming this token.
                          </span>
                        </StateNotice>
                      </div>
                    )}

                    {executionError && <StateNotice variant="error">{executionError}</StateNotice>}

                    {liveExecResult && (
                      <StateNotice
                        variant={liveExecResult.exitCode === 0 ? 'ok' : 'error'}
                        title={`Local Agent Execution (Exit Code ${liveExecResult.exitCode})`}
                      >
                        <span>
                          Synced to API: <code>{String(liveExecResult.reportSynced)}</code>
                        </span>
                        {liveExecResult.stdout && (
                          <CodeBlock maxHeight={180}>{liveExecResult.stdout}</CodeBlock>
                        )}
                        {liveExecResult.stderr && (
                          <CodeBlock maxHeight={180}>{liveExecResult.stderr}</CodeBlock>
                        )}
                      </StateNotice>
                    )}

                    {!liveExecResult &&
                      (action.executedAt ||
                        action.exitCode !== null ||
                        action.errorMessage ||
                        action.stdout ||
                        action.stderr) && (
                        <StateNotice
                          variant={action.status === 'EXECUTED' ? 'ok' : 'info'}
                          title="Recorded Execution Outcome"
                        >
                          <span>
                            Exit code: <code>{action.exitCode ?? '—'}</code> · Executed:{' '}
                            {formatDateTime(action.executedAt)}
                          </span>
                          {action.errorMessage && <span>{action.errorMessage}</span>}
                          {action.stdout && <CodeBlock maxHeight={180}>{action.stdout}</CodeBlock>}
                          {action.stderr && <CodeBlock maxHeight={180}>{action.stderr}</CodeBlock>}
                        </StateNotice>
                      )}

                    {decisionError && <StateNotice variant="error">{decisionError}</StateNotice>}

                    {canEdit && isPending && (
                      <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
                        <FormField
                          id={`vl-decision-reason-${action.id}`}
                          label="Consent Decision Reason (optional)"
                        >
                          <input
                            id={`vl-decision-reason-${action.id}`}
                            type="text"
                            className={inputClassName()}
                            value={decisionReasons[action.id] ?? ''}
                            onChange={(event) =>
                              setDecisionReasons((prev) => ({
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
                            {isDeciding ? 'Working...' : 'Approve'}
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

export default function WorkspaceVirtualLabPage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Virtual Lab" />
          <StateNotice variant="loading" title="Loading Virtual Lab">
            Loading workspace Virtual Lab assistant...
          </StateNotice>
        </AppShell>
      }
    >
      <WorkspaceVirtualLabContent workspaceId={workspaceId} />
    </Suspense>
  );
}
