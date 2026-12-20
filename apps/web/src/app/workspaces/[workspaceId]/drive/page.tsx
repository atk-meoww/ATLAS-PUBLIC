'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { completeDriveOAuthSchema } from '@atlas/contracts';
import type {
  AuthSessionInfo,
  DriveBrowseItem,
  DriveBrowseResponse,
  DriveDocumentChunkSummary,
  DriveItemSummary,
  DriveStatusResponse,
  DriveSyncStatus,
  IntegrationStatus,
  ListDriveItemsResponse,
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

const BROWSE_PAGE_SIZES = [10, 25, 50] as const;
const CATALOG_PER_PAGE_OPTIONS = [10, 20, 30, 50] as const;

interface FolderCrumb {
  id: string | null;
  name: string;
}

function canManageDriveConnection(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

function canManageDriveItems(role: WorkspaceRole | null): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

function getIntegrationBadgeVariant(status: IntegrationStatus | 'DISCONNECTED'): BadgeVariant {
  if (status === 'ACTIVE') return 'ok';
  if (status === 'ERROR') return 'warn';
  return 'error';
}

function getSyncStatusBadgeVariant(status: DriveSyncStatus): BadgeVariant {
  if (status === 'INDEXED') return 'ok';
  if (status === 'PENDING' || status === 'SKIPPED') return 'warn';
  return 'error';
}

function formatDateTime(value: string | null): string {
  if (!value) return 'Never';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function getSafeExternalUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function WorkspaceDriveContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);
  const [status, setStatus] = useState<DriveStatusResponse | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [isStartingOAuth, setIsStartingOAuth] = useState(false);
  const [isCompletingOAuth, setIsCompletingOAuth] = useState(false);
  const handledOAuthPairRef = useRef<string | null>(null);

  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);

  const [folderTrail, setFolderTrail] = useState<FolderCrumb[]>([
    { id: null, name: 'My Drive (Root)' },
  ]);
  const [browseSearchInput, setBrowseSearchInput] = useState('');
  const [appliedBrowseSearch, setAppliedBrowseSearch] = useState('');
  const [browsePageSize, setBrowsePageSize] = useState<number>(25);
  const [currentBrowsePageToken, setCurrentBrowsePageToken] = useState<string | null>(null);
  const [browseTokenHistory, setBrowseTokenHistory] = useState<Array<string | null>>([]);
  const [browseData, setBrowseData] = useState<DriveBrowseResponse | null>(null);
  const [isBrowsing, setIsBrowsing] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const browseRequestRef = useRef(0);

  const [catalogData, setCatalogData] = useState<ListDriveItemsResponse | null>(null);
  const [isCatalogLoading, setIsCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogPerPage, setCatalogPerPage] = useState<number>(20);
  const [catalogSearchInput, setCatalogSearchInput] = useState('');
  const [appliedCatalogSearch, setAppliedCatalogSearch] = useState('');
  const [catalogSelectedOnly, setCatalogSelectedOnly] = useState(false);
  const catalogRequestRef = useRef(0);

  const [mutatingExternalId, setMutatingExternalId] = useState<string | null>(null);
  const [mutatingItemId, setMutatingItemId] = useState<string | null>(null);
  const [syncingItemId, setSyncingItemId] = useState<string | null>(null);

  const [inspectedItem, setInspectedItem] = useState<DriveItemSummary | null>(null);
  const [inspectedChunks, setInspectedChunks] = useState<DriveDocumentChunkSummary[]>([]);
  const [inspectedTotalChunks, setInspectedTotalChunks] = useState(0);
  const [isLoadingChunks, setIsLoadingChunks] = useState(false);
  const [chunksError, setChunksError] = useState<string | null>(null);
  const chunksRequestRef = useRef(0);

  const userRole = workspace?.role ?? null;
  const hasConnectPermission = canManageDriveConnection(userRole);
  const hasItemPermission = canManageDriveItems(userRole);

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadStatus = useCallback(async () => {
    if (!workspaceId) return null;
    const nextStatus = await client.getDriveStatus(workspaceId);
    setStatus(nextStatus);
    return nextStatus;
  }, [client, workspaceId]);

  const loadCatalogItems = useCallback(
    async (targetPage?: number) => {
      if (!workspaceId) return;
      const requestId = ++catalogRequestRef.current;
      const pageToLoad = targetPage ?? catalogPage;
      setIsCatalogLoading(true);
      setCatalogError(null);

      try {
        const result = await client.listDriveItems(workspaceId, {
          page: pageToLoad,
          perPage: catalogPerPage,
          selectedOnly: catalogSelectedOnly || undefined,
          search: appliedCatalogSearch.trim() ? appliedCatalogSearch.trim() : undefined,
        });
        if (catalogRequestRef.current !== requestId) return;
        setCatalogData(result);
      } catch (error) {
        if (catalogRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load cataloged Google Drive items.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setCatalogError(info.message);
      } finally {
        if (catalogRequestRef.current === requestId) {
          setIsCatalogLoading(false);
        }
      }
    },
    [
      appliedCatalogSearch,
      catalogPage,
      catalogPerPage,
      catalogSelectedOnly,
      client,
      handleUnauthenticated,
      workspaceId,
    ],
  );

  const currentFolder = folderTrail[folderTrail.length - 1] ?? {
    id: null,
    name: 'My Drive (Root)',
  };

  const loadBrowseFiles = useCallback(async () => {
    if (!workspaceId || !status?.connected || !hasItemPermission) {
      setBrowseData(null);
      setBrowseError(null);
      return;
    }

    const requestId = ++browseRequestRef.current;
    setIsBrowsing(true);
    setBrowseError(null);

    try {
      const result = await client.browseDriveFiles(workspaceId, {
        folderId: currentFolder.id ?? undefined,
        pageToken: currentBrowsePageToken ?? undefined,
        pageSize: browsePageSize,
        search: appliedBrowseSearch.trim() ? appliedBrowseSearch.trim() : undefined,
      });
      if (browseRequestRef.current !== requestId) return;
      setBrowseData(result);
    } catch (error) {
      if (browseRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to browse Google Drive files.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setBrowseError(info.message);
    } finally {
      if (browseRequestRef.current === requestId) {
        setIsBrowsing(false);
      }
    }
  }, [
    appliedBrowseSearch,
    browsePageSize,
    client,
    currentBrowsePageToken,
    currentFolder.id,
    handleUnauthenticated,
    hasItemPermission,
    status?.connected,
    workspaceId,
  ]);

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
      const [me, workspaces, driveStatus] = await Promise.all([
        client.me(),
        client.listWorkspaces(),
        client.getDriveStatus(workspaceId),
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
      setStatus(driveStatus);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load Google Drive integration status.');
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
    void loadCatalogItems();
  }, [workspace, isInitialLoading, loadCatalogItems]);

  useEffect(() => {
    if (!workspace || isInitialLoading || !status?.connected || !hasItemPermission) {
      return;
    }
    void loadBrowseFiles();
  }, [workspace, isInitialLoading, status?.connected, hasItemPermission, loadBrowseFiles]);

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
          ? `Google Drive OAuth failed: ${oauthErrorDescription}`
          : `Google Drive OAuth failed (${oauthError}).`,
      );
      router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/drive`);
      return;
    }

    const code = searchParams.get('code');
    const state = searchParams.get('state');
    if (!code || !state) return;

    const pairKey = `${code}:${state}`;
    if (handledOAuthPairRef.current === pairKey) return;
    handledOAuthPairRef.current = pairKey;

    const redirectUri = `${window.location.origin}/workspaces/${encodeURIComponent(workspaceId)}/drive`;
    const parsed = completeDriveOAuthSchema.safeParse({ code, state, redirectUri });
    if (!parsed.success) {
      setActionError(
        parsed.error.issues[0]?.message ?? 'Invalid Google Drive OAuth callback parameters.',
      );
      router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/drive`);
      return;
    }

    let cancelled = false;
    setIsCompletingOAuth(true);
    setActionError(null);
    setActionSuccess(null);

    void (async () => {
      try {
        const integration = await client.completeDriveOAuth(workspaceId, parsed.data);
        if (cancelled) return;
        setActionSuccess(
          `Connected Google Drive account ${integration.providerLogin}. Browse files below and explicitly select documents to sync.`,
        );
        const updatedStatus = await client.getDriveStatus(workspaceId);
        if (!cancelled) {
          setStatus(updatedStatus);
        }
      } catch (error) {
        if (cancelled) return;
        const info = getApiErrorInfo(error, 'Failed to complete Google Drive OAuth authorization.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setActionError(info.message);
      } finally {
        if (!cancelled) {
          setIsCompletingOAuth(false);
          router.replace(`/workspaces/${encodeURIComponent(workspaceId)}/drive`);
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

  async function handleStartOAuth() {
    setActionError(null);
    setActionSuccess(null);
    setIsStartingOAuth(true);

    try {
      const redirectUri = `${window.location.origin}/workspaces/${encodeURIComponent(workspaceId)}/drive`;
      const result = await client.startDriveOAuth(workspaceId, { redirectUri });
      window.location.assign(result.authorizeUrl);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to start Google Drive OAuth flow.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
      setIsStartingOAuth(false);
    }
  }

  async function handleConfirmDisconnect() {
    setIsDisconnecting(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const nextStatus = await client.disconnectDrive(workspaceId);
      setStatus(nextStatus);
      setShowDisconnectConfirm(false);
      setBrowseData(null);
      setBrowseError(null);
      setInspectedItem(null);
      setInspectedChunks([]);
      setInspectedTotalChunks(0);
      setChunksError(null);
      setCatalogPage(1);
      await loadCatalogItems(1);
      setActionSuccess(
        'Disconnected Google Drive, wiped stored tokens, stopped synchronization, and cleared extracted document chunks.',
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to disconnect Google Drive integration.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setIsDisconnecting(false);
    }
  }

  function handleOpenFolder(item: DriveBrowseItem) {
    if (item.kind !== 'FOLDER') return;
    setFolderTrail((prev) => [...prev, { id: item.externalFileId, name: item.name }]);
    setCurrentBrowsePageToken(null);
    setBrowseTokenHistory([]);
  }

  function handleNavigateBreadcrumb(index: number) {
    setFolderTrail((prev) => prev.slice(0, index + 1));
    setCurrentBrowsePageToken(null);
    setBrowseTokenHistory([]);
  }

  function handleBrowseSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCurrentBrowsePageToken(null);
    setBrowseTokenHistory([]);
    setAppliedBrowseSearch(browseSearchInput);
  }

  function handleClearBrowseFilters() {
    setBrowseSearchInput('');
    setAppliedBrowseSearch('');
    setCurrentBrowsePageToken(null);
    setBrowseTokenHistory([]);
  }

  function handleBrowseNextPage() {
    if (!browseData?.nextPageToken) return;
    setBrowseTokenHistory((prev) => [...prev, currentBrowsePageToken]);
    setCurrentBrowsePageToken(browseData.nextPageToken);
  }

  function handleBrowsePrevPage() {
    if (browseTokenHistory.length === 0) return;
    const prevToken = browseTokenHistory[browseTokenHistory.length - 1] ?? null;
    setBrowseTokenHistory((prev) => prev.slice(0, -1));
    setCurrentBrowsePageToken(prevToken);
  }

  async function handleSelectBrowseItem(item: DriveBrowseItem, includeDirectChildren = false) {
    setActionError(null);
    setActionSuccess(null);
    setMutatingExternalId(item.externalFileId);

    try {
      const selectedItems = await client.selectDriveItems(workspaceId, {
        items: [
          {
            externalFileId: item.externalFileId,
            parentExternalId: item.parentExternalId,
            name: item.name,
            mimeType: item.mimeType,
            kind: item.kind,
            webViewLink: item.webViewLink,
            modifiedTime: item.modifiedTime,
            md5Checksum: item.md5Checksum,
            sizeBytes: item.sizeBytes,
          },
        ],
        includeDirectChildren: item.kind === 'FOLDER' ? includeDirectChildren : undefined,
      });

      const primary = selectedItems.find((entry) => entry.externalFileId === item.externalFileId);
      setBrowseData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((entry) => {
            const matched = selectedItems.find(
              (selected) => selected.externalFileId === entry.externalFileId,
            );
            if (!matched) return entry;
            return {
              ...entry,
              selected: matched.selected,
              existingItemId: matched.id,
              syncStatus: matched.syncStatus,
            };
          }),
        };
      });

      await Promise.all([loadStatus(), loadCatalogItems()]);
      setActionSuccess(
        item.kind === 'FOLDER' && includeDirectChildren
          ? `Selected folder "${item.name}" and ${Math.max(0, selectedItems.length - 1)} direct child item(s) as non-code documents.`
          : `Selected "${primary?.name ?? item.name}" as a non-code Drive document. Click "Sync Document" to queue extraction.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to select Google Drive item.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setMutatingExternalId(null);
    }
  }

  async function handleDeselectBrowseItem(item: DriveBrowseItem) {
    if (!item.existingItemId) return;
    setActionError(null);
    setActionSuccess(null);
    setMutatingExternalId(item.externalFileId);

    try {
      const updated = await client.updateDriveItemSelection(workspaceId, item.existingItemId, {
        selected: false,
      });
      setBrowseData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((entry) =>
            entry.externalFileId === item.externalFileId
              ? {
                  ...entry,
                  selected: updated.selected,
                  existingItemId: updated.id,
                  syncStatus: updated.syncStatus,
                }
              : entry,
          ),
        };
      });

      if (inspectedItem?.id === updated.id) {
        setInspectedItem(null);
        setInspectedChunks([]);
        setInspectedTotalChunks(0);
      }

      await Promise.all([loadStatus(), loadCatalogItems()]);
      setActionSuccess(
        `Deselected "${updated.name}". Active Drive sync jobs were cancelled and extracted chunks were deleted.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to deselect Google Drive item.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setMutatingExternalId(null);
    }
  }

  async function handleToggleCatalogSelection(item: DriveItemSummary) {
    setActionError(null);
    setActionSuccess(null);
    setMutatingItemId(item.id);

    try {
      const updated = await client.updateDriveItemSelection(workspaceId, item.id, {
        selected: !item.selected,
      });

      if (!updated.selected && inspectedItem?.id === updated.id) {
        setInspectedItem(null);
        setInspectedChunks([]);
        setInspectedTotalChunks(0);
      }

      await Promise.all([loadStatus(), loadCatalogItems(), loadBrowseFiles()]);
      setActionSuccess(
        updated.selected
          ? `Selected "${updated.name}" for document sync.`
          : `Deselected "${updated.name}". Sync stopped and extracted document chunks deleted.`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to update Drive item selection.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setMutatingItemId(null);
    }
  }

  async function handleSyncDocument(item: DriveItemSummary) {
    setActionError(null);
    setActionSuccess(null);
    setSyncingItemId(item.id);

    try {
      const result = await client.syncDriveItem(workspaceId, item.id);
      setCatalogData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((entry) => (entry.id === result.item.id ? result.item : entry)),
        };
      });
      if (inspectedItem?.id === result.item.id) {
        setInspectedItem(result.item);
      }
      setActionSuccess(
        result.deduplicated
          ? `Document sync already queued for "${result.item.name}" (Job ${result.job.id} — ${result.job.status}).`
          : `Queued Drive document sync (202 Accepted) for "${result.item.name}" (Job ${result.job.id} — ${result.job.status}).`,
      );
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to queue Google Drive document sync.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setActionError(info.message);
    } finally {
      setSyncingItemId(null);
    }
  }

  async function handleInspectChunks(item: DriveItemSummary) {
    const requestId = ++chunksRequestRef.current;
    setIsLoadingChunks(true);
    setChunksError(null);
    setInspectedItem(item);

    try {
      const result = await client.listDriveItemChunks(workspaceId, item.id, { limit: 100 });
      if (chunksRequestRef.current !== requestId) return;
      setInspectedItem(result.item);
      setInspectedChunks(result.items);
      setInspectedTotalChunks(result.total);
    } catch (error) {
      if (chunksRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load extracted document chunks.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setInspectedChunks([]);
      setInspectedTotalChunks(0);
      setChunksError(info.message);
    } finally {
      if (chunksRequestRef.current === requestId) {
        setIsLoadingChunks(false);
      }
    }
  }

  function handleCatalogSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCatalogPage(1);
    setAppliedCatalogSearch(catalogSearchInput);
  }

  function handleClearCatalogFilters() {
    setCatalogSearchInput('');
    setAppliedCatalogSearch('');
    setCatalogSelectedOnly(false);
    setCatalogPage(1);
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Google Drive Document Integration" />
        <StateNotice variant="loading" title="Loading Google Drive">
          Loading workspace Google Drive connection status and selected documents...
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
        <PageHeader title="Google Drive Document Integration" />
        <StateNotice
          variant="error"
          title="Unable to Load Drive Integration"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Google Drive integration.'}
        </StateNotice>
      </AppShell>
    );
  }

  const integration = status.integration;
  const hasCatalogFilters = Boolean(appliedCatalogSearch || catalogSelectedOnly);
  const hasBrowseFilters = Boolean(appliedBrowseSearch);

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={{ id: workspace.id, name: workspace.name, role: workspace.role }}
      activeSection="drive"
      headerActions={
        <div className={uiStyles.row}>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => {
              void loadOverview();
              void loadCatalogItems();
              if (status.connected && hasItemPermission) {
                void loadBrowseFiles();
              }
            }}
            disabled={isInitialLoading || isCatalogLoading || isBrowsing}
          >
            Reload Status
          </Button>
        </div>
      }
    >
      <PageHeader
        title="Google Drive Docs"
        meta={`Workspace: ${workspace.name}`}
        description="Connect read-only Google Drive, explicitly select non-code documents, and inspect redacted extracted chunks."
      />

      <StateNotice
        variant="info"
        title="Strict Document-Only Source Policy"
        actions={<Badge variant="warn">DOCUMENT — non-code (never used as code context)</Badge>}
      >
        <span>
          Google Drive is used strictly for documents, logs, and attachments. Drive files are{' '}
          <strong>never auto-selected when browsing</strong>, are <strong>secret-redacted</strong>{' '}
          before chunk storage, and are{' '}
          <strong>never indexed as code or returned as code citations</strong>. Code sources come
          exclusively from selected GitHub repositories.
        </span>
      </StateNotice>

      {isCompletingOAuth && (
        <StateNotice variant="loading">
          Completing Google Drive OAuth authorization callback...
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

      <SectionCard
        title="Google Drive OAuth Connection"
        actions={
          <Badge
            variant={getIntegrationBadgeVariant(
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
              <span className={uiStyles.mutedText}>Google Account:</span>{' '}
              <strong>{integration.providerLogin}</strong>{' '}
              <span className={uiStyles.metaText}>
                (Account ID: <code>{integration.providerAccountId}</code>)
              </span>
            </div>
            <div className={uiStyles.row}>
              <span className={uiStyles.mutedText}>Scopes:</span>
              {integration.scopes.length > 0 ? (
                integration.scopes.map((scope) => <code key={scope}>{scope}</code>)
              ) : (
                <code>https://www.googleapis.com/auth/drive.readonly</code>
              )}
            </div>
            <div className={uiStyles.mutedText}>
              Selected documents/folders: <strong>{status.selectedItemCount}</strong> /{' '}
              <strong>{status.totalItemCount}</strong> cataloged
            </div>
            {integration.disconnectedAt && (
              <div className={uiStyles.metaText}>
                Disconnected at: {formatDateTime(integration.disconnectedAt)}
              </div>
            )}
          </div>
        ) : (
          <p className={uiStyles.mutedText}>
            No Google Drive account is connected to this workspace yet. Connect with read-only Drive
            OAuth access to browse and explicitly select documents.
          </p>
        )}

        {hasConnectPermission ? (
          <div className={uiStyles.row}>
            <Button
              variant="primary"
              onClick={() => void handleStartOAuth()}
              disabled={isStartingOAuth || isCompletingOAuth || isDisconnecting}
            >
              {isStartingOAuth
                ? 'Redirecting to Google...'
                : status.connected
                  ? 'Reconnect Google Drive'
                  : 'Connect Google Drive'}
            </Button>

            {status.connected && (
              <Button
                variant="danger"
                onClick={() => setShowDisconnectConfirm(true)}
                disabled={isDisconnecting || isStartingOAuth}
              >
                Disconnect Google Drive
              </Button>
            )}
          </div>
        ) : (
          <p className={uiStyles.mutedText}>
            Only workspace Owners and Admins can connect or disconnect Google Drive OAuth.
            {!hasItemPermission && ' Viewers have read-only access.'}
          </p>
        )}

        {showDisconnectConfirm && (
          <div role="alertdialog" aria-label="Confirm Google Drive disconnect">
            <DataListItem>
              <div className={uiStyles.rowBetween}>
                <strong>Confirm Google Drive Disconnect</strong>
                <Badge variant="error">Token Wipe &amp; Chunk Purge</Badge>
              </div>
              <p className={uiStyles.mutedText}>
                Disconnecting wipes stored OAuth access and refresh tokens, stops all Drive sync
                jobs, deselects all workspace Drive items, and permanently deletes extracted
                document chunks.
              </p>
              <div className={uiStyles.row}>
                <Button
                  variant="danger"
                  onClick={() => void handleConfirmDisconnect()}
                  disabled={isDisconnecting}
                >
                  {isDisconnecting ? 'Disconnecting...' : 'Confirm Disconnect & Wipe Tokens'}
                </Button>
                <Button onClick={() => setShowDisconnectConfirm(false)} disabled={isDisconnecting}>
                  Cancel
                </Button>
              </div>
            </DataListItem>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Browse Google Drive"
        description="Paginated live folder and file browser. Browsing never auto-selects or syncs files."
        actions={
          status.connected && hasItemPermission ? (
            <Button onClick={() => void loadBrowseFiles()} disabled={isBrowsing}>
              {isBrowsing ? 'Loading...' : 'Refresh Folder'}
            </Button>
          ) : undefined
        }
      >
        {!hasItemPermission ? (
          <StateNotice variant="empty">
            Read-only mode ({workspace.role}): live Google Drive browsing and item selection require
            Developer, Admin, or Owner permissions. You can inspect selected documents and extracted
            chunks below.
          </StateNotice>
        ) : !status.connected ? (
          <StateNotice variant="empty">
            Connect Google Drive above to browse folders and select documents.
          </StateNotice>
        ) : (
          <div className={uiStyles.stack}>
            <DataListItem>
              <div className={uiStyles.rowBetween}>
                <nav className={uiStyles.row} aria-label="Drive folder breadcrumbs">
                  {folderTrail.map((crumb, index) => {
                    const isCurrent = index === folderTrail.length - 1;
                    return (
                      <span key={`${crumb.id ?? 'root'}-${index}`} className={uiStyles.row}>
                        {index > 0 && <span className={uiStyles.mutedText}>/</span>}
                        {isCurrent ? (
                          <strong>{crumb.name}</strong>
                        ) : (
                          <Button
                            size="sm"
                            onClick={() => handleNavigateBreadcrumb(index)}
                            disabled={isBrowsing}
                          >
                            {crumb.name}
                          </Button>
                        )}
                      </span>
                    );
                  })}
                </nav>
                {folderTrail.length > 1 && (
                  <Button
                    size="sm"
                    onClick={() => handleNavigateBreadcrumb(folderTrail.length - 2)}
                    disabled={isBrowsing}
                  >
                    Up One Level
                  </Button>
                )}
              </div>
            </DataListItem>

            <form
              className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
              onSubmit={handleBrowseSearchSubmit}
            >
              <div className={uiStyles.gridTwo}>
                <FormField id="drive-browse-search" label="Search Current Drive Scope">
                  <input
                    id="drive-browse-search"
                    type="text"
                    className={inputClassName()}
                    value={browseSearchInput}
                    onChange={(event) => setBrowseSearchInput(event.target.value)}
                    placeholder="runbook, postmortem, error.log..."
                    maxLength={200}
                  />
                </FormField>

                <FormField id="drive-browse-page-size" label="Page Size">
                  <select
                    id="drive-browse-page-size"
                    className={selectClassName()}
                    value={browsePageSize}
                    onChange={(event) => {
                      setBrowsePageSize(Number(event.target.value));
                      setCurrentBrowsePageToken(null);
                      setBrowseTokenHistory([]);
                    }}
                  >
                    {BROWSE_PAGE_SIZES.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </FormField>
              </div>

              <div className={uiStyles.row}>
                <Button type="submit" variant="primary" disabled={isBrowsing}>
                  Search
                </Button>
                {hasBrowseFilters && (
                  <Button onClick={handleClearBrowseFilters} disabled={isBrowsing}>
                    Reset
                  </Button>
                )}
              </div>
            </form>

            {browseError && (
              <StateNotice
                variant="error"
                actions={
                  <Button size="sm" onClick={() => void loadBrowseFiles()}>
                    Retry
                  </Button>
                }
              >
                {browseError}
              </StateNotice>
            )}

            {isBrowsing && !browseData ? (
              <StateNotice variant="loading">Browsing Google Drive...</StateNotice>
            ) : !browseData || browseData.items.length === 0 ? (
              <StateNotice variant="empty">
                {hasBrowseFilters
                  ? 'No Google Drive files or folders match your search.'
                  : 'This Drive folder is empty.'}
              </StateNotice>
            ) : (
              <DataList ariaLabel="Google Drive browse results">
                {browseData.items.map((item) => {
                  const isMutating = mutatingExternalId === item.externalFileId;
                  const safeLink = getSafeExternalUrl(item.webViewLink);

                  return (
                    <DataListItem key={item.externalFileId} as="article">
                      <div className={uiStyles.rowBetween}>
                        <div className={uiStyles.stack}>
                          <div className={uiStyles.row}>
                            <strong>{item.name}</strong>
                            <Badge variant="neutral">{item.kind}</Badge>
                            <Badge variant={item.selected ? 'ok' : 'error'}>
                              {item.selected ? 'Selected' : 'Not Selected'}
                            </Badge>
                            {item.syncStatus && (
                              <Badge variant={getSyncStatusBadgeVariant(item.syncStatus)}>
                                {item.syncStatus}
                              </Badge>
                            )}
                          </div>
                          <div className={uiStyles.metaText}>
                            <code>{item.mimeType}</code> · Size: {formatBytes(item.sizeBytes)} ·
                            Modified: {formatDateTime(item.modifiedTime)}
                            {safeLink && (
                              <>
                                {' '}
                                ·{' '}
                                <a href={safeLink} target="_blank" rel="noopener noreferrer">
                                  Open in Drive
                                </a>
                              </>
                            )}
                          </div>
                        </div>

                        <div className={uiStyles.row}>
                          {item.kind === 'FOLDER' && (
                            <Button
                              size="sm"
                              onClick={() => handleOpenFolder(item)}
                              disabled={isBrowsing || isMutating}
                            >
                              Open Folder
                            </Button>
                          )}

                          {item.selected && item.existingItemId ? (
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => void handleDeselectBrowseItem(item)}
                              disabled={isMutating || isDisconnecting}
                            >
                              {isMutating ? 'Deselecting...' : 'Deselect'}
                            </Button>
                          ) : (
                            <>
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void handleSelectBrowseItem(item, false)}
                                disabled={isMutating || isDisconnecting}
                              >
                                {isMutating
                                  ? 'Selecting...'
                                  : item.kind === 'FOLDER'
                                    ? 'Select Folder'
                                    : 'Select File'}
                              </Button>
                              {item.kind === 'FOLDER' && (
                                <Button
                                  size="sm"
                                  onClick={() => void handleSelectBrowseItem(item, true)}
                                  disabled={isMutating || isDisconnecting}
                                  title="Explicitly select this folder and up to 50 direct child files"
                                >
                                  Select + Direct Files
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </DataListItem>
                  );
                })}
              </DataList>
            )}

            {browseData && (browseTokenHistory.length > 0 || browseData.nextPageToken) && (
              <div className={`${uiStyles.rowBetween} ${uiStyles.dividerTop}`}>
                <span className={uiStyles.mutedText}>
                  Browse Page {browseTokenHistory.length + 1}
                </span>
                <div className={uiStyles.row}>
                  <Button
                    size="sm"
                    onClick={handleBrowsePrevPage}
                    disabled={isBrowsing || browseTokenHistory.length === 0}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    onClick={handleBrowseNextPage}
                    disabled={isBrowsing || !browseData.nextPageToken}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Selected & Cataloged Drive Documents"
        description="Explicitly cataloged Google Drive items. Only selected items can be synced and inspected."
        actions={
          <Button onClick={() => void loadCatalogItems()} disabled={isCatalogLoading}>
            {isCatalogLoading ? 'Refreshing...' : 'Refresh Catalog'}
          </Button>
        }
      >
        <form
          className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
          onSubmit={handleCatalogSearchSubmit}
        >
          <div className={uiStyles.gridTwo}>
            <FormField id="drive-catalog-search" label="Search Cataloged Items">
              <input
                id="drive-catalog-search"
                type="text"
                className={inputClassName()}
                value={catalogSearchInput}
                onChange={(event) => setCatalogSearchInput(event.target.value)}
                placeholder="Filter by document name..."
                maxLength={200}
              />
            </FormField>

            <FormField id="drive-catalog-per-page" label="Per Page">
              <select
                id="drive-catalog-per-page"
                className={selectClassName()}
                value={catalogPerPage}
                onChange={(event) => {
                  setCatalogPerPage(Number(event.target.value));
                  setCatalogPage(1);
                }}
              >
                {CATALOG_PER_PAGE_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <div className={uiStyles.rowBetween}>
            <label className={checkboxLabelClassName()}>
              <input
                type="checkbox"
                checked={catalogSelectedOnly}
                onChange={(event) => {
                  setCatalogSelectedOnly(event.target.checked);
                  setCatalogPage(1);
                }}
              />
              <span>Selected only</span>
            </label>

            <div className={uiStyles.row}>
              <Button type="submit" variant="primary" disabled={isCatalogLoading}>
                Filter
              </Button>
              {hasCatalogFilters && (
                <Button onClick={handleClearCatalogFilters} disabled={isCatalogLoading}>
                  Reset
                </Button>
              )}
            </div>
          </div>
        </form>

        {catalogError && (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadCatalogItems()}>
                Retry
              </Button>
            }
          >
            {catalogError}
          </StateNotice>
        )}

        {isCatalogLoading && !catalogData ? (
          <StateNotice variant="loading">Loading cataloged Drive items...</StateNotice>
        ) : !catalogData || catalogData.items.length === 0 ? (
          <StateNotice variant="empty">
            {hasCatalogFilters
              ? 'No cataloged Drive documents match your filter criteria.'
              : 'No Google Drive documents have been explicitly selected in this workspace yet.'}
          </StateNotice>
        ) : (
          <DataList ariaLabel="Cataloged Drive documents">
            {catalogData.items.map((item) => {
              const isMutating = mutatingItemId === item.id;
              const isSyncing = syncingItemId === item.id;
              const safeLink = getSafeExternalUrl(item.webViewLink);
              const canSync =
                hasItemPermission && status.connected && item.selected && item.kind === 'FILE';
              const canViewChunks = status.connected && item.selected;

              return (
                <DataListItem key={item.id} as="article">
                  <div className={uiStyles.rowBetween}>
                    <div className={uiStyles.stack}>
                      <div className={uiStyles.row}>
                        <strong>{item.name}</strong>
                        <Badge variant="neutral">{item.kind}</Badge>
                        <Badge variant="warn">
                          DOCUMENT — non-code (never used as code context)
                        </Badge>
                        <Badge variant={item.selected ? 'ok' : 'error'}>
                          {item.selected ? 'Selected' : 'Deselected'}
                        </Badge>
                        <Badge variant={getSyncStatusBadgeVariant(item.syncStatus)}>
                          {item.syncStatus}
                        </Badge>
                      </div>

                      <div className={uiStyles.metaText}>
                        <code>{item.mimeType}</code> · Source: <code>{item.sourceTag}</code> (
                        <code>{item.sourceType}</code>) · Size: {formatBytes(item.sizeBytes)} ·
                        Synced: {formatDateTime(item.lastSyncedAt)}
                        {safeLink && (
                          <>
                            {' '}
                            ·{' '}
                            <a href={safeLink} target="_blank" rel="noopener noreferrer">
                              Open in Drive
                            </a>
                          </>
                        )}
                      </div>

                      {item.errorMessage && (
                        <div className={uiStyles.fieldError}>Note: {item.errorMessage}</div>
                      )}

                      {item.extractedTextPreview && (
                        <div className={uiStyles.mutedText}>
                          Preview: {item.extractedTextPreview}
                        </div>
                      )}
                    </div>

                    <div className={uiStyles.row}>
                      {canViewChunks && (
                        <Button
                          size="sm"
                          onClick={() => void handleInspectChunks(item)}
                          disabled={isLoadingChunks && inspectedItem?.id === item.id}
                        >
                          {isLoadingChunks && inspectedItem?.id === item.id
                            ? 'Loading Chunks...'
                            : 'View Chunks'}
                        </Button>
                      )}

                      {hasItemPermission && (
                        <>
                          {item.kind === 'FILE' && (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => void handleSyncDocument(item)}
                              disabled={!canSync || isSyncing || isMutating}
                              title={
                                !status.connected
                                  ? 'Connect Google Drive before syncing'
                                  : !item.selected
                                    ? 'Select this item before syncing'
                                    : undefined
                              }
                            >
                              {isSyncing ? 'Queuing Sync...' : 'Sync Document'}
                            </Button>
                          )}

                          <Button
                            size="sm"
                            variant={item.selected ? 'danger' : 'secondary'}
                            onClick={() => void handleToggleCatalogSelection(item)}
                            disabled={
                              isMutating || isSyncing || (!item.selected && !status.connected)
                            }
                          >
                            {isMutating
                              ? item.selected
                                ? 'Deselecting...'
                                : 'Selecting...'
                              : item.selected
                                ? 'Deselect'
                                : 'Select'}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </DataListItem>
              );
            })}
          </DataList>
        )}

        {catalogData && catalogData.totalPages > 0 && (
          <div className={`${uiStyles.rowBetween} ${uiStyles.dividerTop}`}>
            <span className={uiStyles.mutedText}>
              Page {catalogData.page} of {catalogData.totalPages} ({catalogData.total} total)
            </span>
            <div className={uiStyles.row}>
              <Button
                size="sm"
                onClick={() => setCatalogPage((current) => Math.max(1, current - 1))}
                disabled={isCatalogLoading || catalogPage <= 1}
              >
                Previous
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  setCatalogPage((current) => Math.min(catalogData.totalPages, current + 1))
                }
                disabled={isCatalogLoading || catalogPage >= catalogData.totalPages}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Extracted Document Chunks (Redacted)"
        description="Inspect secret-redacted text chunks extracted from a selected Drive document."
        actions={
          inspectedItem ? (
            <Badge variant="warn">DOCUMENT — non-code (never used as code context)</Badge>
          ) : undefined
        }
      >
        {!inspectedItem ? (
          <StateNotice variant="empty">
            Click <strong>View Chunks</strong> on any selected document above to inspect its
            extracted, secret-redacted chunks.
          </StateNotice>
        ) : (
          <div className={uiStyles.stack}>
            <DataListItem>
              <div className={uiStyles.rowBetween}>
                <div className={uiStyles.stack}>
                  <div className={uiStyles.row}>
                    <strong>{inspectedItem.name}</strong>
                    <Badge variant={getSyncStatusBadgeVariant(inspectedItem.syncStatus)}>
                      {inspectedItem.syncStatus}
                    </Badge>
                  </div>
                  <div className={uiStyles.metaText}>
                    <code>{inspectedItem.mimeType}</code> · Source tag:{' '}
                    <code>{inspectedItem.sourceTag}</code> · Source type:{' '}
                    <code>{inspectedItem.sourceType}</code> · {inspectedTotalChunks} chunk(s)
                  </div>
                </div>
                <Button
                  size="sm"
                  onClick={() => void handleInspectChunks(inspectedItem)}
                  disabled={isLoadingChunks}
                >
                  {isLoadingChunks ? 'Refreshing...' : 'Refresh Chunks'}
                </Button>
              </div>
            </DataListItem>

            {chunksError && <StateNotice variant="error">{chunksError}</StateNotice>}

            {isLoadingChunks ? (
              <StateNotice variant="loading">Loading redacted document chunks...</StateNotice>
            ) : inspectedChunks.length === 0 ? (
              <StateNotice variant="empty">
                No extracted chunks stored yet for this item.
                {inspectedItem.kind === 'FILE' &&
                  ' Click "Sync Document" to queue extraction and secret redaction.'}
              </StateNotice>
            ) : (
              <DataList ariaLabel="Extracted document chunks">
                {inspectedChunks.map((chunk) => (
                  <DataListItem key={chunk.id} as="article">
                    <div className={uiStyles.rowBetween}>
                      <div className={uiStyles.row}>
                        <strong>Chunk #{chunk.chunkIndex + 1}</strong>
                        <Badge variant="warn">
                          DOCUMENT — non-code (never used as code context)
                        </Badge>
                      </div>
                      <span className={uiStyles.metaText}>
                        {chunk.byteSize} bytes · hash <code>{chunk.contentHash.slice(0, 12)}</code>
                      </span>
                    </div>
                    <CodeBlock>{chunk.content}</CodeBlock>
                  </DataListItem>
                ))}
              </DataList>
            )}
          </div>
        )}
      </SectionCard>
    </AppShell>
  );
}

export default function WorkspaceDrivePage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Google Drive Document Integration" />
          <StateNotice variant="loading" title="Loading Google Drive">
            Loading Google Drive integration page...
          </StateNotice>
        </AppShell>
      }
    >
      <WorkspaceDriveContent workspaceId={workspaceId} />
    </Suspense>
  );
}
