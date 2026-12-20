import type {
  AddWorkspaceMemberInput,
  AskCodeQuestionInput,
  BrowseDriveFilesQuery,
  CodeSearchQuery,
  CompleteDriveOAuthInput,
  CompleteGithubOAuthInput,
  ConfirmVirtualLabBridgedInput,
  ConversationDetailResponse,
  CreateAllowlistEntryInput,
  CreateBugReportInput,
  CreateCommentInput,
  CreatePairingCodeInput,
  CreateProjectInput,
  CreateVirtualLabActionInput,
  CreateVirtualLabPlanInput,
  CreateVirtualLabSnapshotInput,
  CreateWorkspaceInput,
  DecideLocalActionInput,
  DecideVirtualLabActionInput,
  DisconnectGithubInput,
  ExportHandoffBundleInput,
  HandoffReviewDecisionInput,
  ImportHandoffResultInput,
  LinkGithubInstallationInput,
  ListBugReportsQuery,
  ListBugReportsResponse,
  ListCommentsQuery,
  ListConversationsResponse,
  ListDriveChunksQuery,
  ListDriveItemsQuery,
  ListGithubRepositoriesQuery,
  ListHandoffBundlesQuery,
  ListJobsQuery,
  ListJobsResponse,
  ListLocalActionsQuery,
  ListNotificationsQuery,
  ListVirtualLabActionsQuery,
  ListVirtualLabPlansQuery,
  LoginRequest,
  MarkNotificationsReadInput,
  PatchReviewDecisionInput,
  RegisterRequest,
  RequestLocalActionInput,
  SelectDriveItemsInput,
  StartDriveOAuthInput,
  StartGithubOAuthInput,
  TriggerRepoSyncInput,
  UpdateDriveItemSelectionInput,
  UpdateRepositorySelectionInput,
  UpdateRepositorySyncPolicyInput,
  UpdateWorkspaceInput,
  UpdateWorkspaceMemberRoleInput,
} from '@atlas/contracts';
import type {
  AnalyzeBugReportResponse,
  AuditLogEntry,
  AuthSessionInfo,
  BugReportDetail,
  BugReportSummary,
  CodeAskResponse,
  CodeSearchResponse,
  CollaborationCommentSummary,
  CreatePairingCodeResponse,
  DecideLocalActionResponse,
  DecideVirtualLabActionResponse,
  DriveBrowseResponse,
  DriveIntegrationSummary,
  DriveItemSummary,
  DriveOAuthStartResponse,
  DriveStatusResponse,
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  GithubStatusResponse,
  HandoffBundleDetail,
  HandoffImportReviewSummary,
  IndexingJobSummary,
  KaliOfficialGuidanceResponse,
  ListBugReportTracesResponse,
  ListCommentsResponse,
  ListDriveChunksResponse,
  ListDriveItemsResponse,
  ListHandoffBundlesResponse,
  ListLocalActionsResponse,
  ListLocalAllowlistResponse,
  ListLocalDevicesResponse,
  ListNotificationsResponse,
  ListPresenceResponse,
  ListVirtualLabActionsResponse,
  ListVirtualLabPlansResponse,
  ListVirtualLabSnapshotsResponse,
  LocalAgentActionRequestSummary,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  MarkNotificationsReadResponse,
  PaginatedResponse,
  PatchProposalSummary,
  ProjectSummary,
  QueueMetricsSummary,
  RegeneratePatchResponse,
  RepositorySyncPolicySummary,
  TriggerDriveSyncResponse,
  TriggerRepoSyncResponse,
  VirtualLabActionRequestSummary,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@atlas/shared-types';

export interface AtlasApiClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface ListAuditLogsOptions {
  limit?: number;
}

export type SearchCodeQuery = Pick<CodeSearchQuery, 'q'> & Partial<Omit<CodeSearchQuery, 'q'>>;

export type ListCollaborationCommentsParams = Pick<ListCommentsQuery, 'targetType' | 'targetId'> &
  Partial<Omit<ListCommentsQuery, 'targetType' | 'targetId'>>;

/**
 * Typed HTTP error thrown when the ATLAS API returns a non-2xx response.
 */
export class AtlasApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'AtlasApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  accept?: string;
}

function extractErrorDetails(
  payload: unknown,
  fallbackStatus: number,
  fallbackStatusText: string,
): { message: string; code?: string } {
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    const code = typeof record.error === 'string' ? record.error : undefined;

    if (typeof record.message === 'string' && record.message.length > 0) {
      return { message: record.message, code };
    }
    if (Array.isArray(record.message) && record.message.length > 0) {
      return { message: record.message.map(String).join(', '), code };
    }
  }

  return {
    message: fallbackStatusText || `Request failed with status ${fallbackStatus}`,
  };
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204) {
    return undefined;
  }

  const rawText = await response.text();
  if (!rawText) {
    return undefined;
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return { message: rawText };
  }
}

/**
 * Creates a cookie-authenticated HTTP client for the ATLAS API.
 */
export function createAtlasApiClient({ baseUrl, fetchImpl }: AtlasApiClientOptions) {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const fetcher: typeof fetch =
    fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const response = await fetcher(`${normalizedBaseUrl}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      body,
    });

    const payload = await parseResponseBody(response);

    if (!response.ok) {
      const { message, code } = extractErrorDetails(payload, response.status, response.statusText);
      throw new AtlasApiError(message, response.status, code, payload);
    }

    return payload as T;
  }

  async function requestText(path: string, options: RequestOptions = {}): Promise<string> {
    const headers: Record<string, string> = {
      Accept: options.accept ?? 'text/markdown',
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const response = await fetcher(`${normalizedBaseUrl}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      body,
    });

    if (!response.ok) {
      const payload = await parseResponseBody(response);
      const { message, code } = extractErrorDetails(payload, response.status, response.statusText);
      throw new AtlasApiError(message, response.status, code, payload);
    }

    if (response.status === 204) {
      return '';
    }

    return response.text();
  }

  return {
    register(input: RegisterRequest): Promise<AuthSessionInfo> {
      return request<AuthSessionInfo>('/auth/register', {
        method: 'POST',
        body: input,
      });
    },

    login(input: LoginRequest): Promise<AuthSessionInfo> {
      return request<AuthSessionInfo>('/auth/login', {
        method: 'POST',
        body: input,
      });
    },

    logout(): Promise<void> {
      return request<void>('/auth/logout', {
        method: 'POST',
      });
    },

    me(): Promise<AuthSessionInfo> {
      return request<AuthSessionInfo>('/auth/me');
    },

    listWorkspaces(): Promise<WorkspaceSummary[]> {
      return request<WorkspaceSummary[]>('/workspaces');
    },

    createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceSummary> {
      return request<WorkspaceSummary>('/workspaces', {
        method: 'POST',
        body: input,
      });
    },

    getWorkspace(workspaceId: string): Promise<WorkspaceSummary> {
      return request<WorkspaceSummary>(`/workspaces/${encodeURIComponent(workspaceId)}`);
    },

    updateWorkspace(workspaceId: string, input: UpdateWorkspaceInput): Promise<WorkspaceSummary> {
      return request<WorkspaceSummary>(`/workspaces/${encodeURIComponent(workspaceId)}`, {
        method: 'PATCH',
        body: input,
      });
    },

    listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
      return request<WorkspaceMemberSummary[]>(
        `/workspaces/${encodeURIComponent(workspaceId)}/members`,
      );
    },

    addMember(
      workspaceId: string,
      input: AddWorkspaceMemberInput,
    ): Promise<WorkspaceMemberSummary> {
      return request<WorkspaceMemberSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/members`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    updateMemberRole(
      workspaceId: string,
      memberId: string,
      input: UpdateWorkspaceMemberRoleInput,
    ): Promise<WorkspaceMemberSummary> {
      return request<WorkspaceMemberSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`,
        {
          method: 'PATCH',
          body: input,
        },
      );
    },

    removeMember(workspaceId: string, memberId: string): Promise<void> {
      return request<void>(
        `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`,
        {
          method: 'DELETE',
        },
      );
    },

    listProjects(workspaceId: string): Promise<ProjectSummary[]> {
      return request<ProjectSummary[]>(`/workspaces/${encodeURIComponent(workspaceId)}/projects`);
    },

    createProject(workspaceId: string, input: CreateProjectInput): Promise<ProjectSummary> {
      return request<ProjectSummary>(`/workspaces/${encodeURIComponent(workspaceId)}/projects`, {
        method: 'POST',
        body: input,
      });
    },

    getProject(workspaceId: string, projectId: string): Promise<ProjectSummary> {
      return request<ProjectSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`,
      );
    },

    deleteProject(workspaceId: string, projectId: string): Promise<void> {
      return request<void>(
        `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`,
        {
          method: 'DELETE',
        },
      );
    },

    listAuditLogs(workspaceId: string, options?: ListAuditLogsOptions): Promise<AuditLogEntry[]> {
      const search = new URLSearchParams();
      if (options?.limit !== undefined) {
        search.set('limit', String(options.limit));
      }
      const query = search.toString();
      const suffix = query ? `?${query}` : '';
      return request<AuditLogEntry[]>(
        `/workspaces/${encodeURIComponent(workspaceId)}/audit-logs${suffix}`,
      );
    },

    getGithubStatus(workspaceId: string): Promise<GithubStatusResponse> {
      return request<GithubStatusResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/status`,
      );
    },

    startGithubOAuth(
      workspaceId: string,
      input: StartGithubOAuthInput = {},
    ): Promise<GithubOAuthStartResponse> {
      return request<GithubOAuthStartResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/oauth/start`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    completeGithubOAuth(
      workspaceId: string,
      input: CompleteGithubOAuthInput,
    ): Promise<GithubIntegrationSummary> {
      return request<GithubIntegrationSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/oauth/callback`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    linkGithubInstallation(
      workspaceId: string,
      input: LinkGithubInstallationInput,
    ): Promise<GithubInstallationSummary> {
      return request<GithubInstallationSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/installations`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listGithubRepositories(
      workspaceId: string,
      query?: Partial<ListGithubRepositoriesQuery>,
    ): Promise<PaginatedResponse<GithubRepositorySummary>> {
      const search = new URLSearchParams();
      if (query?.page !== undefined) {
        search.set('page', String(query.page));
      }
      if (query?.perPage !== undefined) {
        search.set('perPage', String(query.perPage));
      }
      if (query?.selectedOnly !== undefined) {
        search.set('selectedOnly', String(query.selectedOnly));
      }
      if (query?.refresh !== undefined) {
        search.set('refresh', String(query.refresh));
      }
      if (query?.search !== undefined && query.search.length > 0) {
        search.set('search', query.search);
      }
      if (query?.installationId !== undefined) {
        search.set('installationId', query.installationId);
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<PaginatedResponse<GithubRepositorySummary>>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/repositories${suffix}`,
      );
    },

    updateGithubRepositorySelection(
      workspaceId: string,
      repositoryId: string,
      input: UpdateRepositorySelectionInput,
    ): Promise<GithubRepositorySummary> {
      return request<GithubRepositorySummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/repositories/${encodeURIComponent(repositoryId)}/selection`,
        {
          method: 'PATCH',
          body: input,
        },
      );
    },

    updateGithubRepositorySyncPolicy(
      workspaceId: string,
      repositoryId: string,
      input: UpdateRepositorySyncPolicyInput,
    ): Promise<RepositorySyncPolicySummary> {
      return request<RepositorySyncPolicySummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/repositories/${encodeURIComponent(repositoryId)}/sync-policy`,
        {
          method: 'PATCH',
          body: input,
        },
      );
    },

    disconnectGithub(
      workspaceId: string,
      input: DisconnectGithubInput = {},
    ): Promise<GithubStatusResponse> {
      return request<GithubStatusResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/github/disconnect`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    triggerRepositorySync(
      workspaceId: string,
      repositoryId: string,
      input: TriggerRepoSyncInput = {},
    ): Promise<TriggerRepoSyncResponse> {
      return request<TriggerRepoSyncResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/repositories/${encodeURIComponent(repositoryId)}/sync`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listJobs(workspaceId: string, query?: Partial<ListJobsQuery>): Promise<ListJobsResponse> {
      const search = new URLSearchParams();
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.repositoryId !== undefined && query.repositoryId.length > 0) {
        search.set('repositoryId', query.repositoryId);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListJobsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs${suffix}`,
      );
    },

    getQueueMetrics(workspaceId: string): Promise<QueueMetricsSummary> {
      return request<QueueMetricsSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs/metrics`,
      );
    },

    getJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      return request<IndexingJobSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}`,
      );
    },

    pauseJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      return request<IndexingJobSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}/pause`,
        {
          method: 'POST',
        },
      );
    },

    resumeJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      return request<IndexingJobSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}/resume`,
        {
          method: 'POST',
        },
      );
    },

    cancelJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      return request<IndexingJobSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
        {
          method: 'POST',
        },
      );
    },

    askCodeQuestion(workspaceId: string, input: AskCodeQuestionInput): Promise<CodeAskResponse> {
      return request<CodeAskResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/code-intelligence/ask`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    searchCode(workspaceId: string, query: SearchCodeQuery): Promise<CodeSearchResponse> {
      const search = new URLSearchParams();
      search.set('q', query.q);
      if (query.repositoryId !== undefined && query.repositoryId.length > 0) {
        search.set('repositoryId', query.repositoryId);
      }
      if (query.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      return request<CodeSearchResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/code-intelligence/search?${search.toString()}`,
      );
    },

    listConversations(workspaceId: string): Promise<ListConversationsResponse> {
      return request<ListConversationsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/code-intelligence/conversations`,
      );
    },

    getConversation(
      workspaceId: string,
      conversationId: string,
    ): Promise<ConversationDetailResponse> {
      return request<ConversationDetailResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/code-intelligence/conversations/${encodeURIComponent(conversationId)}`,
      );
    },

    createBugReport(workspaceId: string, input: CreateBugReportInput): Promise<BugReportSummary> {
      return request<BugReportSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/reports`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listBugReports(
      workspaceId: string,
      query?: Partial<ListBugReportsQuery>,
    ): Promise<ListBugReportsResponse> {
      const search = new URLSearchParams();
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.severity !== undefined) {
        search.set('severity', query.severity);
      }
      if (query?.repositoryId !== undefined && query.repositoryId.length > 0) {
        search.set('repositoryId', query.repositoryId);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListBugReportsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/reports${suffix}`,
      );
    },

    getBugReport(workspaceId: string, reportId: string): Promise<BugReportDetail> {
      return request<BugReportDetail>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/reports/${encodeURIComponent(reportId)}`,
      );
    },

    listBugReportTraces(
      workspaceId: string,
      reportId: string,
    ): Promise<ListBugReportTracesResponse> {
      return request<ListBugReportTracesResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/reports/${encodeURIComponent(reportId)}/traces`,
      );
    },

    analyzeBugReport(workspaceId: string, reportId: string): Promise<AnalyzeBugReportResponse> {
      return request<AnalyzeBugReportResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/reports/${encodeURIComponent(reportId)}/analyze`,
        {
          method: 'POST',
        },
      );
    },

    approvePatchProposal(
      workspaceId: string,
      patchId: string,
      input: PatchReviewDecisionInput = {},
    ): Promise<PatchProposalSummary> {
      return request<PatchProposalSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/patches/${encodeURIComponent(patchId)}/approve`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    rejectPatchProposal(
      workspaceId: string,
      patchId: string,
      input: PatchReviewDecisionInput = {},
    ): Promise<PatchProposalSummary> {
      return request<PatchProposalSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/patches/${encodeURIComponent(patchId)}/reject`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    regeneratePatchProposal(
      workspaceId: string,
      patchId: string,
    ): Promise<RegeneratePatchResponse> {
      return request<RegeneratePatchResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/bug-intelligence/patches/${encodeURIComponent(patchId)}/regenerate`,
        {
          method: 'POST',
        },
      );
    },

    getDriveStatus(workspaceId: string): Promise<DriveStatusResponse> {
      return request<DriveStatusResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/status`,
      );
    },

    startDriveOAuth(
      workspaceId: string,
      input: StartDriveOAuthInput = {},
    ): Promise<DriveOAuthStartResponse> {
      return request<DriveOAuthStartResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/oauth/start`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    completeDriveOAuth(
      workspaceId: string,
      input: CompleteDriveOAuthInput,
    ): Promise<DriveIntegrationSummary> {
      return request<DriveIntegrationSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/oauth/callback`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    browseDriveFiles(
      workspaceId: string,
      query?: Partial<BrowseDriveFilesQuery>,
    ): Promise<DriveBrowseResponse> {
      const search = new URLSearchParams();
      if (query?.folderId !== undefined && query.folderId.length > 0) {
        search.set('folderId', query.folderId);
      }
      if (query?.pageToken !== undefined && query.pageToken.length > 0) {
        search.set('pageToken', query.pageToken);
      }
      if (query?.pageSize !== undefined) {
        search.set('pageSize', String(query.pageSize));
      }
      if (query?.search !== undefined && query.search.length > 0) {
        search.set('search', query.search);
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<DriveBrowseResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/browse${suffix}`,
      );
    },

    listDriveItems(
      workspaceId: string,
      query?: Partial<ListDriveItemsQuery>,
    ): Promise<ListDriveItemsResponse> {
      const search = new URLSearchParams();
      if (query?.page !== undefined) {
        search.set('page', String(query.page));
      }
      if (query?.perPage !== undefined) {
        search.set('perPage', String(query.perPage));
      }
      if (query?.selectedOnly !== undefined) {
        search.set('selectedOnly', String(query.selectedOnly));
      }
      if (query?.search !== undefined && query.search.length > 0) {
        search.set('search', query.search);
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListDriveItemsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/items${suffix}`,
      );
    },

    selectDriveItems(
      workspaceId: string,
      input: SelectDriveItemsInput,
    ): Promise<DriveItemSummary[]> {
      return request<DriveItemSummary[]>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/items/select`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    updateDriveItemSelection(
      workspaceId: string,
      itemId: string,
      input: UpdateDriveItemSelectionInput,
    ): Promise<DriveItemSummary> {
      return request<DriveItemSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/items/${encodeURIComponent(itemId)}/selection`,
        {
          method: 'PATCH',
          body: input,
        },
      );
    },

    syncDriveItem(workspaceId: string, itemId: string): Promise<TriggerDriveSyncResponse> {
      return request<TriggerDriveSyncResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/items/${encodeURIComponent(itemId)}/sync`,
        {
          method: 'POST',
        },
      );
    },

    listDriveItemChunks(
      workspaceId: string,
      itemId: string,
      query?: Partial<ListDriveChunksQuery>,
    ): Promise<ListDriveChunksResponse> {
      const search = new URLSearchParams();
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListDriveChunksResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/items/${encodeURIComponent(itemId)}/chunks${suffix}`,
      );
    },

    disconnectDrive(workspaceId: string): Promise<DriveStatusResponse> {
      return request<DriveStatusResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/drive/disconnect`,
        {
          method: 'POST',
        },
      );
    },

    exportHandoffBundle(
      workspaceId: string,
      input: ExportHandoffBundleInput,
    ): Promise<HandoffBundleDetail> {
      return request<HandoffBundleDetail>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/bundles`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listHandoffBundles(
      workspaceId: string,
      query?: Partial<ListHandoffBundlesQuery>,
    ): Promise<ListHandoffBundlesResponse> {
      const search = new URLSearchParams();
      if (query?.repositoryId !== undefined && query.repositoryId.length > 0) {
        search.set('repositoryId', query.repositoryId);
      }
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListHandoffBundlesResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/bundles${suffix}`,
      );
    },

    getHandoffBundle(workspaceId: string, bundleId: string): Promise<HandoffBundleDetail> {
      return request<HandoffBundleDetail>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/bundles/${encodeURIComponent(bundleId)}`,
      );
    },

    downloadHandoffBundleMarkdown(workspaceId: string, bundleId: string): Promise<string> {
      return requestText(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/bundles/${encodeURIComponent(bundleId)}/export?format=markdown`,
        {
          accept: 'text/markdown',
        },
      );
    },

    importHandoffResult(
      workspaceId: string,
      bundleId: string,
      input: ImportHandoffResultInput,
    ): Promise<HandoffImportReviewSummary> {
      return request<HandoffImportReviewSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/bundles/${encodeURIComponent(bundleId)}/import`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    approveHandoffImport(
      workspaceId: string,
      importId: string,
      input: HandoffReviewDecisionInput = {},
    ): Promise<HandoffImportReviewSummary> {
      return request<HandoffImportReviewSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/imports/${encodeURIComponent(importId)}/approve`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    rejectHandoffImport(
      workspaceId: string,
      importId: string,
      input: HandoffReviewDecisionInput = {},
    ): Promise<HandoffImportReviewSummary> {
      return request<HandoffImportReviewSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/handoff/imports/${encodeURIComponent(importId)}/reject`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    createLocalAgentPairing(
      workspaceId: string,
      input: CreatePairingCodeInput,
    ): Promise<CreatePairingCodeResponse> {
      return request<CreatePairingCodeResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/pairings`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listLocalDevices(workspaceId: string): Promise<ListLocalDevicesResponse> {
      return request<ListLocalDevicesResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/devices`,
      );
    },

    revokeLocalDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary> {
      return request<LocalDeviceSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/devices/${encodeURIComponent(deviceId)}/revoke`,
        {
          method: 'POST',
        },
      );
    },

    listLocalAllowlist(workspaceId: string, deviceId: string): Promise<ListLocalAllowlistResponse> {
      return request<ListLocalAllowlistResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/devices/${encodeURIComponent(deviceId)}/allowlist`,
      );
    },

    addLocalAllowlistEntry(
      workspaceId: string,
      deviceId: string,
      input: CreateAllowlistEntryInput,
    ): Promise<LocalDirectoryAllowlistSummary> {
      return request<LocalDirectoryAllowlistSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/devices/${encodeURIComponent(deviceId)}/allowlist`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    removeLocalAllowlistEntry(
      workspaceId: string,
      deviceId: string,
      entryId: string,
    ): Promise<void> {
      return request<void>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/devices/${encodeURIComponent(deviceId)}/allowlist/${encodeURIComponent(entryId)}`,
        {
          method: 'DELETE',
        },
      );
    },

    listLocalActions(
      workspaceId: string,
      query?: Partial<ListLocalActionsQuery>,
    ): Promise<ListLocalActionsResponse> {
      const search = new URLSearchParams();
      if (query?.deviceId !== undefined && query.deviceId.length > 0) {
        search.set('deviceId', query.deviceId);
      }
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListLocalActionsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/actions${suffix}`,
      );
    },

    requestLocalAction(
      workspaceId: string,
      input: RequestLocalActionInput,
    ): Promise<LocalAgentActionRequestSummary> {
      return request<LocalAgentActionRequestSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/actions`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    decideLocalAction(
      workspaceId: string,
      actionId: string,
      input: DecideLocalActionInput,
    ): Promise<DecideLocalActionResponse> {
      return request<DecideLocalActionResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/local-agent/actions/${encodeURIComponent(actionId)}/decide`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    getVirtualLabKaliGuidance(workspaceId: string): Promise<KaliOfficialGuidanceResponse> {
      return request<KaliOfficialGuidanceResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/kali-guidance`,
      );
    },

    listVirtualLabPlans(
      workspaceId: string,
      query?: Partial<ListVirtualLabPlansQuery>,
    ): Promise<ListVirtualLabPlansResponse> {
      const search = new URLSearchParams();
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListVirtualLabPlansResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans${suffix}`,
      );
    },

    createVirtualLabPlan(
      workspaceId: string,
      input: CreateVirtualLabPlanInput,
    ): Promise<VirtualLabVmPlanSummary> {
      return request<VirtualLabVmPlanSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    getVirtualLabPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail> {
      return request<VirtualLabVmPlanDetail>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans/${encodeURIComponent(planId)}`,
      );
    },

    confirmVirtualLabBridged(
      workspaceId: string,
      planId: string,
      input: ConfirmVirtualLabBridgedInput,
    ): Promise<VirtualLabVmPlanSummary> {
      return request<VirtualLabVmPlanSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans/${encodeURIComponent(planId)}/network/confirm-bridged`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listVirtualLabSnapshots(
      workspaceId: string,
      planId: string,
    ): Promise<ListVirtualLabSnapshotsResponse> {
      return request<ListVirtualLabSnapshotsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans/${encodeURIComponent(planId)}/snapshots`,
      );
    },

    createVirtualLabSnapshot(
      workspaceId: string,
      planId: string,
      input: CreateVirtualLabSnapshotInput,
    ): Promise<VirtualLabSnapshotSummary> {
      return request<VirtualLabSnapshotSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/plans/${encodeURIComponent(planId)}/snapshots`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listVirtualLabActions(
      workspaceId: string,
      query?: Partial<ListVirtualLabActionsQuery>,
    ): Promise<ListVirtualLabActionsResponse> {
      const search = new URLSearchParams();
      if (query?.planId !== undefined && query.planId.length > 0) {
        search.set('planId', query.planId);
      }
      if (query?.deviceId !== undefined && query.deviceId.length > 0) {
        search.set('deviceId', query.deviceId);
      }
      if (query?.status !== undefined) {
        search.set('status', query.status);
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListVirtualLabActionsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/actions${suffix}`,
      );
    },

    createVirtualLabAction(
      workspaceId: string,
      input: CreateVirtualLabActionInput,
    ): Promise<VirtualLabActionRequestSummary> {
      return request<VirtualLabActionRequestSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/actions`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    decideVirtualLabAction(
      workspaceId: string,
      actionId: string,
      input: DecideVirtualLabActionInput,
    ): Promise<DecideVirtualLabActionResponse> {
      return request<DecideVirtualLabActionResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab/actions/${encodeURIComponent(actionId)}/decide`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    getWorkspacePresence(workspaceId: string): Promise<ListPresenceResponse> {
      return request<ListPresenceResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/collaboration/presence`,
      );
    },

    listCollaborationComments(
      workspaceId: string,
      query: ListCollaborationCommentsParams,
    ): Promise<ListCommentsResponse> {
      const search = new URLSearchParams();
      search.set('targetType', query.targetType);
      search.set('targetId', query.targetId);
      if (query.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      return request<ListCommentsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/collaboration/comments?${search.toString()}`,
      );
    },

    createCollaborationComment(
      workspaceId: string,
      input: CreateCommentInput,
    ): Promise<CollaborationCommentSummary> {
      return request<CollaborationCommentSummary>(
        `/workspaces/${encodeURIComponent(workspaceId)}/collaboration/comments`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    listNotifications(
      workspaceId: string,
      query?: Partial<ListNotificationsQuery>,
    ): Promise<ListNotificationsResponse> {
      const search = new URLSearchParams();
      if (query?.unreadOnly !== undefined) {
        search.set('unreadOnly', String(query.unreadOnly));
      }
      if (query?.limit !== undefined) {
        search.set('limit', String(query.limit));
      }
      const queryString = search.toString();
      const suffix = queryString ? `?${queryString}` : '';
      return request<ListNotificationsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/collaboration/notifications${suffix}`,
      );
    },

    markNotificationsRead(
      workspaceId: string,
      input: MarkNotificationsReadInput,
    ): Promise<MarkNotificationsReadResponse> {
      return request<MarkNotificationsReadResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/collaboration/notifications/read`,
        {
          method: 'POST',
          body: input,
        },
      );
    },
  };
}

export type AtlasApiClient = ReturnType<typeof createAtlasApiClient>;
