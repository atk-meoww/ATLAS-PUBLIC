import {
  AtlasApiError,
  createAtlasApiClient,
  type ListCollaborationCommentsParams,
  type SearchCodeQuery,
} from '@atlas/api-client';
import {
  DEFAULT_LOCAL_AGENT_PORT,
  addWorkspaceMemberSchema,
  analyzeBugReportResponseSchema,
  askCodeQuestionSchema,
  browseDriveFilesQuerySchema,
  bugReportDetailSchema,
  bugReportSummarySchema,
  codeAskResponseSchema,
  codeSearchQuerySchema,
  codeSearchResponseSchema,
  collaborationCommentSummarySchema,
  completeDriveOAuthSchema,
  completeGithubOAuthSchema,
  confirmVirtualLabBridgedSchema,
  conversationDetailResponseSchema,
  createAllowlistEntrySchema,
  createBugReportSchema,
  createCommentSchema,
  createPairingCodeResponseSchema,
  createPairingCodeSchema,
  createProjectSchema,
  createVirtualLabActionSchema,
  createVirtualLabPlanSchema,
  createVirtualLabSnapshotSchema,
  createWorkspaceSchema,
  decideLocalActionResponseSchema,
  decideLocalActionSchema,
  decideVirtualLabActionResponseSchema,
  decideVirtualLabActionSchema,
  disconnectGithubSchema,
  driveBrowseResponseSchema,
  driveIntegrationSummarySchema,
  driveItemSummarySchema,
  driveOAuthStartResponseSchema,
  driveStatusResponseSchema,
  exportHandoffBundleSchema,
  githubInstallationSummarySchema,
  githubIntegrationSummarySchema,
  githubOAuthStartResponseSchema,
  githubRepositorySummarySchema,
  githubStatusResponseSchema,
  handoffBundleDetailSchema,
  handoffImportReviewSummarySchema,
  handoffReviewDecisionSchema,
  importHandoffResultSchema,
  indexingJobSummarySchema,
  kaliOfficialGuidanceResponseSchema,
  linkGithubInstallationSchema,
  listBugReportsQuerySchema,
  listBugReportsResponseSchema,
  listBugReportTracesResponseSchema,
  listCommentsQuerySchema,
  listCommentsResponseSchema,
  listConversationsResponseSchema,
  listDriveChunksQuerySchema,
  listDriveChunksResponseSchema,
  listDriveItemsQuerySchema,
  listDriveItemsResponseSchema,
  listGithubRepositoriesQuerySchema,
  listHandoffBundlesQuerySchema,
  listHandoffBundlesResponseSchema,
  listJobsQuerySchema,
  listJobsResponseSchema,
  listLocalActionsQuerySchema,
  listLocalActionsResponseSchema,
  listLocalAllowlistResponseSchema,
  listLocalDevicesResponseSchema,
  listNotificationsQuerySchema,
  listNotificationsResponseSchema,
  listPresenceResponseSchema,
  listVirtualLabActionsQuerySchema,
  listVirtualLabActionsResponseSchema,
  listVirtualLabPlansQuerySchema,
  listVirtualLabPlansResponseSchema,
  listVirtualLabSnapshotsResponseSchema,
  localAgentActionRequestSummarySchema,
  localDeviceSummarySchema,
  localDirectoryAllowlistSummarySchema,
  loginRequestSchema,
  markNotificationsReadResponseSchema,
  markNotificationsReadSchema,
  paginatedGithubRepositoriesResponseSchema,
  patchProposalSummarySchema,
  patchReviewDecisionSchema,
  queueMetricsSchema,
  regeneratePatchResponseSchema,
  registerRequestSchema,
  repositorySyncPolicySummarySchema,
  requestLocalActionSchema,
  selectDriveItemsSchema,
  startDriveOAuthSchema,
  startGithubOAuthSchema,
  triggerDriveSyncResponseSchema,
  triggerRepoSyncResponseSchema,
  triggerRepoSyncSchema,
  updateDriveItemSelectionSchema,
  updateRepositorySelectionSchema,
  updateRepositorySyncPolicySchema,
  updateWorkspaceMemberRoleSchema,
  virtualLabActionRequestSummarySchema,
  virtualLabHostResourcesRequestSchema,
  virtualLabHostResourcesResponseSchema,
  virtualLabPreviewHashInputSchema,
  virtualLabSha256VerifyResponseSchema,
  virtualLabSnapshotSummarySchema,
  virtualLabVerifySha256RequestSchema,
  virtualLabVmPlanDetailSchema,
  virtualLabVmPlanSummarySchema,
  type AddWorkspaceMemberInput,
  type AskCodeQuestionInput,
  type BrowseDriveFilesQuery,
  type CompleteDriveOAuthInput,
  type CompleteGithubOAuthInput,
  type ConfirmVirtualLabBridgedInput,
  type ConversationDetailResponse,
  type CreateAllowlistEntryInput,
  type CreateBugReportInput,
  type CreateCommentInput,
  type CreatePairingCodeInput,
  type CreateProjectInput,
  type CreateVirtualLabActionInput,
  type CreateVirtualLabPlanInput,
  type CreateVirtualLabSnapshotInput,
  type CreateWorkspaceInput,
  type DecideLocalActionInput,
  type DecideVirtualLabActionInput,
  type DisconnectGithubInput,
  type ExportHandoffBundleInput,
  type HandoffReviewDecisionInput,
  type ImportHandoffResultInput,
  type LinkGithubInstallationInput,
  type ListBugReportsQuery,
  type ListBugReportsResponse,
  type ListConversationsResponse,
  type ListDriveChunksQuery,
  type ListDriveItemsQuery,
  type ListGithubRepositoriesQuery,
  type ListHandoffBundlesQuery,
  type ListJobsQuery,
  type ListJobsResponse,
  type ListLocalActionsQuery,
  type ListNotificationsQuery,
  type ListVirtualLabActionsQuery,
  type ListVirtualLabPlansQuery,
  type LoginRequest,
  type MarkNotificationsReadInput,
  type PatchReviewDecisionInput,
  type RegisterRequest,
  type RequestLocalActionInput,
  type SelectDriveItemsInput,
  type StartDriveOAuthInput,
  type StartGithubOAuthInput,
  type TriggerRepoSyncInput,
  type UpdateDriveItemSelectionInput,
  type UpdateRepositorySelectionInput,
  type UpdateRepositorySyncPolicyInput,
  type UpdateWorkspaceMemberRoleInput,
  type VirtualLabHostResourcesRequestInput,
  type VirtualLabVerifySha256RequestInput,
} from '@atlas/contracts';
import type {
  AnalyzeBugReportResponse,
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
  VirtualLabActionType,
  VirtualLabHostResourcesResponse,
  VirtualLabNetworkMode,
  VirtualLabSha256VerifyResponse,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@atlas/shared-types';

interface ValidationIssueLike {
  path: Array<PropertyKey>;
  message: string;
}

interface SafeParseSchema<T> {
  safeParse: (
    input: unknown,
  ) => { success: true; data: T } | { success: false; error: { issues: ValidationIssueLike[] } };
}

export interface WorkspaceClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface ApiErrorInfo {
  message: string;
  status?: number;
  code?: string;
  isUnauthenticated: boolean;
  isForbidden: boolean;
}

/**
 * Error thrown when client-side contract validation fails before an HTTP request is sent.
 */
export class WorkspaceValidationError extends Error {
  readonly issues: Array<{ path: string; message: string }>;

  constructor(message: string, issues: Array<{ path: string; message: string }> = []) {
    super(message);
    this.name = 'WorkspaceValidationError';
    this.issues = issues;
  }
}

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL ?? 'http://127.0.0.1:4000';
  return configured.replace(/\/+$/, '');
}

function formatZodIssues(issues: ValidationIssueLike[]): Array<{ path: string; message: string }> {
  return issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseOrThrow<T>(schema: SafeParseSchema<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error.issues);
    const first = issues[0];
    const message = first
      ? first.path
        ? `${first.path}: ${first.message}`
        : first.message
      : 'Validation failed';
    throw new WorkspaceValidationError(message, issues);
  }
  return parsed.data;
}

function parseArrayOrThrow<T>(itemSchema: SafeParseSchema<T>, input: unknown): T[] {
  if (!Array.isArray(input)) {
    throw new WorkspaceValidationError('Expected array response', [
      { path: '', message: 'Expected array' },
    ]);
  }
  return input.map((item, index) => {
    const parsed = itemSchema.safeParse(item);
    if (!parsed.success) {
      const issues = formatZodIssues(parsed.error.issues).map((issue) => ({
        path: issue.path ? `${index}.${issue.path}` : String(index),
        message: issue.message,
      }));
      const first = issues[0];
      throw new WorkspaceValidationError(
        first ? `${first.path}: ${first.message}` : 'Validation failed',
        issues,
      );
    }
    return parsed.data;
  });
}

function requireNonEmptyId(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new WorkspaceValidationError(`${fieldName}: Required`, [
      { path: fieldName, message: 'Required' },
    ]);
  }
  return trimmed;
}

/**
 * Normalizes API, validation, and network errors into safe user-facing feedback.
 */
export function getApiErrorInfo(
  error: unknown,
  fallbackMessage = 'An unexpected error occurred.',
): ApiErrorInfo {
  if (error instanceof WorkspaceValidationError) {
    return {
      message: error.message,
      isUnauthenticated: false,
      isForbidden: false,
    };
  }

  if (error instanceof AtlasApiError) {
    return {
      message: error.message || fallbackMessage,
      status: error.status,
      code: error.code,
      isUnauthenticated: error.status === 401,
      isForbidden: error.status === 403,
    };
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (lower.includes('fetch') || lower.includes('network') || lower.includes('econnrefused')) {
      return {
        message: 'Unable to reach ATLAS API. Verify the API server is running and try again.',
        isUnauthenticated: false,
        isForbidden: false,
      };
    }

    return {
      message: error.message || fallbackMessage,
      isUnauthenticated: false,
      isForbidden: false,
    };
  }

  return {
    message: fallbackMessage,
    isUnauthenticated: false,
    isForbidden: false,
  };
}

/**
 * Creates a web-facing client wrapping @atlas/api-client with Zod input validation.
 */
export function createWorkspaceClient(options: WorkspaceClientOptions = {}) {
  const client = createAtlasApiClient({
    baseUrl: (options.baseUrl ?? getApiBaseUrl()).replace(/\/+$/, ''),
    fetchImpl: options.fetchImpl,
  });

  return {
    async register(input: RegisterRequest): Promise<AuthSessionInfo> {
      const validated = parseOrThrow(registerRequestSchema, input);
      return client.register(validated);
    },

    async login(input: LoginRequest): Promise<AuthSessionInfo> {
      const validated = parseOrThrow(loginRequestSchema, input);
      return client.login(validated);
    },

    async logout(): Promise<void> {
      return client.logout();
    },

    async me(): Promise<AuthSessionInfo> {
      return client.me();
    },

    async listWorkspaces(): Promise<WorkspaceSummary[]> {
      return client.listWorkspaces();
    },

    async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceSummary> {
      const validated = parseOrThrow(createWorkspaceSchema, input);
      return client.createWorkspace(validated);
    },

    async listProjects(workspaceId: string): Promise<ProjectSummary[]> {
      return client.listProjects(workspaceId);
    },

    async createProject(workspaceId: string, input: CreateProjectInput): Promise<ProjectSummary> {
      const validated = parseOrThrow(createProjectSchema, input);
      return client.createProject(workspaceId, validated);
    },

    async deleteProject(workspaceId: string, projectId: string): Promise<void> {
      return client.deleteProject(workspaceId, projectId);
    },

    async listMembers(workspaceId: string): Promise<WorkspaceMemberSummary[]> {
      return client.listMembers(workspaceId);
    },

    async addMember(
      workspaceId: string,
      input: AddWorkspaceMemberInput,
    ): Promise<WorkspaceMemberSummary> {
      const validated = parseOrThrow(addWorkspaceMemberSchema, input);
      return client.addMember(workspaceId, validated);
    },

    async updateMemberRole(
      workspaceId: string,
      memberId: string,
      input: UpdateWorkspaceMemberRoleInput,
    ): Promise<WorkspaceMemberSummary> {
      const validated = parseOrThrow(updateWorkspaceMemberRoleSchema, input);
      return client.updateMemberRole(workspaceId, memberId, validated);
    },

    async removeMember(workspaceId: string, memberId: string): Promise<void> {
      return client.removeMember(workspaceId, memberId);
    },

    async getGithubStatus(workspaceId: string): Promise<GithubStatusResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.getGithubStatus(validWorkspaceId);
      return parseOrThrow(githubStatusResponseSchema, response);
    },

    async startGithubOAuth(
      workspaceId: string,
      input: StartGithubOAuthInput = {},
    ): Promise<GithubOAuthStartResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(startGithubOAuthSchema, input);
      const response = await client.startGithubOAuth(validWorkspaceId, validated);
      return parseOrThrow(githubOAuthStartResponseSchema, response);
    },

    async completeGithubOAuth(
      workspaceId: string,
      input: CompleteGithubOAuthInput,
    ): Promise<GithubIntegrationSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(completeGithubOAuthSchema, input);
      const response = await client.completeGithubOAuth(validWorkspaceId, validated);
      return parseOrThrow(githubIntegrationSummarySchema, response);
    },

    async linkGithubInstallation(
      workspaceId: string,
      input: LinkGithubInstallationInput,
    ): Promise<GithubInstallationSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(linkGithubInstallationSchema, input);
      const response = await client.linkGithubInstallation(validWorkspaceId, validated);
      return parseOrThrow(githubInstallationSummarySchema, response);
    },

    async listGithubRepositories(
      workspaceId: string,
      query: Partial<ListGithubRepositoriesQuery> = {},
    ): Promise<PaginatedResponse<GithubRepositorySummary>> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listGithubRepositoriesQuerySchema, query);
      const response = await client.listGithubRepositories(validWorkspaceId, validated);
      return parseOrThrow(paginatedGithubRepositoriesResponseSchema, response);
    },

    async updateGithubRepositorySelection(
      workspaceId: string,
      repositoryId: string,
      input: UpdateRepositorySelectionInput,
    ): Promise<GithubRepositorySummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validRepositoryId = requireNonEmptyId(repositoryId, 'repositoryId');
      const validated = parseOrThrow(updateRepositorySelectionSchema, input);
      const response = await client.updateGithubRepositorySelection(
        validWorkspaceId,
        validRepositoryId,
        validated,
      );
      return parseOrThrow(githubRepositorySummarySchema, response);
    },

    async updateGithubRepositorySyncPolicy(
      workspaceId: string,
      repositoryId: string,
      input: UpdateRepositorySyncPolicyInput,
    ): Promise<RepositorySyncPolicySummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validRepositoryId = requireNonEmptyId(repositoryId, 'repositoryId');
      const validated = parseOrThrow(updateRepositorySyncPolicySchema, input);
      const response = await client.updateGithubRepositorySyncPolicy(
        validWorkspaceId,
        validRepositoryId,
        validated,
      );
      return parseOrThrow(repositorySyncPolicySummarySchema, response);
    },

    async disconnectGithub(
      workspaceId: string,
      input: DisconnectGithubInput = {},
    ): Promise<GithubStatusResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(disconnectGithubSchema, input);
      const response = await client.disconnectGithub(validWorkspaceId, validated);
      return parseOrThrow(githubStatusResponseSchema, response);
    },

    async triggerRepositorySync(
      workspaceId: string,
      repositoryId: string,
      input: TriggerRepoSyncInput = {},
    ): Promise<TriggerRepoSyncResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validRepositoryId = requireNonEmptyId(repositoryId, 'repositoryId');
      const validated = parseOrThrow(triggerRepoSyncSchema, input);
      const response = await client.triggerRepositorySync(
        validWorkspaceId,
        validRepositoryId,
        validated,
      );
      return parseOrThrow(triggerRepoSyncResponseSchema, response);
    },

    async listJobs(
      workspaceId: string,
      query: Partial<ListJobsQuery> = {},
    ): Promise<ListJobsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listJobsQuerySchema, query);
      const response = await client.listJobs(validWorkspaceId, validated);
      return parseOrThrow(listJobsResponseSchema, response);
    },

    async getQueueMetrics(workspaceId: string): Promise<QueueMetricsSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.getQueueMetrics(validWorkspaceId);
      return parseOrThrow(queueMetricsSchema, response);
    },

    async getJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validJobId = requireNonEmptyId(jobId, 'jobId');
      const response = await client.getJob(validWorkspaceId, validJobId);
      return parseOrThrow(indexingJobSummarySchema, response);
    },

    async pauseJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validJobId = requireNonEmptyId(jobId, 'jobId');
      const response = await client.pauseJob(validWorkspaceId, validJobId);
      return parseOrThrow(indexingJobSummarySchema, response);
    },

    async resumeJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validJobId = requireNonEmptyId(jobId, 'jobId');
      const response = await client.resumeJob(validWorkspaceId, validJobId);
      return parseOrThrow(indexingJobSummarySchema, response);
    },

    async cancelJob(workspaceId: string, jobId: string): Promise<IndexingJobSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validJobId = requireNonEmptyId(jobId, 'jobId');
      const response = await client.cancelJob(validWorkspaceId, validJobId);
      return parseOrThrow(indexingJobSummarySchema, response);
    },

    async askCodeQuestion(
      workspaceId: string,
      input: AskCodeQuestionInput,
    ): Promise<CodeAskResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(askCodeQuestionSchema, input);
      const response = await client.askCodeQuestion(validWorkspaceId, validated);
      return parseOrThrow(codeAskResponseSchema, response);
    },

    async searchCode(workspaceId: string, query: SearchCodeQuery): Promise<CodeSearchResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(codeSearchQuerySchema, query);
      const response = await client.searchCode(validWorkspaceId, validated);
      return parseOrThrow(codeSearchResponseSchema, response);
    },

    async listConversations(workspaceId: string): Promise<ListConversationsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.listConversations(validWorkspaceId);
      return parseOrThrow(listConversationsResponseSchema, response);
    },

    async getConversation(
      workspaceId: string,
      conversationId: string,
    ): Promise<ConversationDetailResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validConversationId = requireNonEmptyId(conversationId, 'conversationId');
      const response = await client.getConversation(validWorkspaceId, validConversationId);
      return parseOrThrow(conversationDetailResponseSchema, response);
    },

    async createBugReport(
      workspaceId: string,
      input: CreateBugReportInput,
    ): Promise<BugReportSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(createBugReportSchema, input);
      const response = await client.createBugReport(validWorkspaceId, validated);
      return parseOrThrow(bugReportSummarySchema, response);
    },

    async listBugReports(
      workspaceId: string,
      query: Partial<ListBugReportsQuery> = {},
    ): Promise<ListBugReportsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listBugReportsQuerySchema, query);
      const response = await client.listBugReports(validWorkspaceId, validated);
      return parseOrThrow(listBugReportsResponseSchema, response);
    },

    async getBugReport(workspaceId: string, reportId: string): Promise<BugReportDetail> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validReportId = requireNonEmptyId(reportId, 'reportId');
      const response = await client.getBugReport(validWorkspaceId, validReportId);
      return parseOrThrow(bugReportDetailSchema, response);
    },

    async listBugReportTraces(
      workspaceId: string,
      reportId: string,
    ): Promise<ListBugReportTracesResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validReportId = requireNonEmptyId(reportId, 'reportId');
      const response = await client.listBugReportTraces(validWorkspaceId, validReportId);
      return parseOrThrow(listBugReportTracesResponseSchema, response);
    },

    async analyzeBugReport(
      workspaceId: string,
      reportId: string,
    ): Promise<AnalyzeBugReportResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validReportId = requireNonEmptyId(reportId, 'reportId');
      const response = await client.analyzeBugReport(validWorkspaceId, validReportId);
      return parseOrThrow(analyzeBugReportResponseSchema, response);
    },

    async approvePatchProposal(
      workspaceId: string,
      patchId: string,
      input: PatchReviewDecisionInput = {},
    ): Promise<PatchProposalSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPatchId = requireNonEmptyId(patchId, 'patchId');
      const validated = parseOrThrow(patchReviewDecisionSchema, input);
      const response = await client.approvePatchProposal(validWorkspaceId, validPatchId, validated);
      return parseOrThrow(patchProposalSummarySchema, response);
    },

    async rejectPatchProposal(
      workspaceId: string,
      patchId: string,
      input: PatchReviewDecisionInput = {},
    ): Promise<PatchProposalSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPatchId = requireNonEmptyId(patchId, 'patchId');
      const validated = parseOrThrow(patchReviewDecisionSchema, input);
      const response = await client.rejectPatchProposal(validWorkspaceId, validPatchId, validated);
      return parseOrThrow(patchProposalSummarySchema, response);
    },

    async regeneratePatchProposal(
      workspaceId: string,
      patchId: string,
    ): Promise<RegeneratePatchResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPatchId = requireNonEmptyId(patchId, 'patchId');
      const response = await client.regeneratePatchProposal(validWorkspaceId, validPatchId);
      return parseOrThrow(regeneratePatchResponseSchema, response);
    },

    async getDriveStatus(workspaceId: string): Promise<DriveStatusResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.getDriveStatus(validWorkspaceId);
      return parseOrThrow(driveStatusResponseSchema, response);
    },

    async startDriveOAuth(
      workspaceId: string,
      input: StartDriveOAuthInput = {},
    ): Promise<DriveOAuthStartResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(startDriveOAuthSchema, input);
      const response = await client.startDriveOAuth(validWorkspaceId, validated);
      return parseOrThrow(driveOAuthStartResponseSchema, response);
    },

    async completeDriveOAuth(
      workspaceId: string,
      input: CompleteDriveOAuthInput,
    ): Promise<DriveIntegrationSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(completeDriveOAuthSchema, input);
      const response = await client.completeDriveOAuth(validWorkspaceId, validated);
      return parseOrThrow(driveIntegrationSummarySchema, response);
    },

    async browseDriveFiles(
      workspaceId: string,
      query: Partial<BrowseDriveFilesQuery> = {},
    ): Promise<DriveBrowseResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(browseDriveFilesQuerySchema, query);
      const response = await client.browseDriveFiles(validWorkspaceId, validated);
      return parseOrThrow(driveBrowseResponseSchema, response);
    },

    async listDriveItems(
      workspaceId: string,
      query: Partial<ListDriveItemsQuery> = {},
    ): Promise<ListDriveItemsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listDriveItemsQuerySchema, query);
      const response = await client.listDriveItems(validWorkspaceId, validated);
      return parseOrThrow(listDriveItemsResponseSchema, response);
    },

    async selectDriveItems(
      workspaceId: string,
      input: SelectDriveItemsInput,
    ): Promise<DriveItemSummary[]> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(selectDriveItemsSchema, input);
      const response = await client.selectDriveItems(validWorkspaceId, validated);
      return parseArrayOrThrow(driveItemSummarySchema, response);
    },

    async updateDriveItemSelection(
      workspaceId: string,
      itemId: string,
      input: UpdateDriveItemSelectionInput,
    ): Promise<DriveItemSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validItemId = requireNonEmptyId(itemId, 'itemId');
      const validated = parseOrThrow(updateDriveItemSelectionSchema, input);
      const response = await client.updateDriveItemSelection(
        validWorkspaceId,
        validItemId,
        validated,
      );
      return parseOrThrow(driveItemSummarySchema, response);
    },

    async syncDriveItem(workspaceId: string, itemId: string): Promise<TriggerDriveSyncResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validItemId = requireNonEmptyId(itemId, 'itemId');
      const response = await client.syncDriveItem(validWorkspaceId, validItemId);
      return parseOrThrow(triggerDriveSyncResponseSchema, response);
    },

    async listDriveItemChunks(
      workspaceId: string,
      itemId: string,
      query: Partial<ListDriveChunksQuery> = {},
    ): Promise<ListDriveChunksResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validItemId = requireNonEmptyId(itemId, 'itemId');
      const validated = parseOrThrow(listDriveChunksQuerySchema, query);
      const response = await client.listDriveItemChunks(validWorkspaceId, validItemId, validated);
      return parseOrThrow(listDriveChunksResponseSchema, response);
    },

    async disconnectDrive(workspaceId: string): Promise<DriveStatusResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.disconnectDrive(validWorkspaceId);
      return parseOrThrow(driveStatusResponseSchema, response);
    },

    async exportHandoffBundle(
      workspaceId: string,
      input: ExportHandoffBundleInput,
    ): Promise<HandoffBundleDetail> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(exportHandoffBundleSchema, input);
      const response = await client.exportHandoffBundle(validWorkspaceId, validated);
      return parseOrThrow(handoffBundleDetailSchema, response);
    },

    async listHandoffBundles(
      workspaceId: string,
      query: Partial<ListHandoffBundlesQuery> = {},
    ): Promise<ListHandoffBundlesResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listHandoffBundlesQuerySchema, query);
      const response = await client.listHandoffBundles(validWorkspaceId, validated);
      return parseOrThrow(listHandoffBundlesResponseSchema, response);
    },

    async getHandoffBundle(workspaceId: string, bundleId: string): Promise<HandoffBundleDetail> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validBundleId = requireNonEmptyId(bundleId, 'bundleId');
      const response = await client.getHandoffBundle(validWorkspaceId, validBundleId);
      return parseOrThrow(handoffBundleDetailSchema, response);
    },

    async downloadHandoffBundleMarkdown(workspaceId: string, bundleId: string): Promise<string> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validBundleId = requireNonEmptyId(bundleId, 'bundleId');
      const markdown = await client.downloadHandoffBundleMarkdown(validWorkspaceId, validBundleId);
      if (typeof markdown !== 'string' || markdown.trim().length === 0) {
        throw new WorkspaceValidationError(
          'markdown: Expected non-empty Markdown bundle response',
          [{ path: 'markdown', message: 'Expected non-empty Markdown string' }],
        );
      }
      return markdown;
    },

    async importHandoffResult(
      workspaceId: string,
      bundleId: string,
      input: ImportHandoffResultInput,
    ): Promise<HandoffImportReviewSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validBundleId = requireNonEmptyId(bundleId, 'bundleId');
      const validated = parseOrThrow(importHandoffResultSchema, input);
      const response = await client.importHandoffResult(validWorkspaceId, validBundleId, validated);
      return parseOrThrow(handoffImportReviewSummarySchema, response);
    },

    async approveHandoffImport(
      workspaceId: string,
      importId: string,
      input: HandoffReviewDecisionInput = {},
    ): Promise<HandoffImportReviewSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validImportId = requireNonEmptyId(importId, 'importId');
      const validated = parseOrThrow(handoffReviewDecisionSchema, input);
      const response = await client.approveHandoffImport(
        validWorkspaceId,
        validImportId,
        validated,
      );
      return parseOrThrow(handoffImportReviewSummarySchema, response);
    },

    async rejectHandoffImport(
      workspaceId: string,
      importId: string,
      input: HandoffReviewDecisionInput = {},
    ): Promise<HandoffImportReviewSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validImportId = requireNonEmptyId(importId, 'importId');
      const validated = parseOrThrow(handoffReviewDecisionSchema, input);
      const response = await client.rejectHandoffImport(validWorkspaceId, validImportId, validated);
      return parseOrThrow(handoffImportReviewSummarySchema, response);
    },

    async createLocalAgentPairing(
      workspaceId: string,
      input: CreatePairingCodeInput,
    ): Promise<CreatePairingCodeResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(createPairingCodeSchema, input);
      const response = await client.createLocalAgentPairing(validWorkspaceId, validated);
      return parseOrThrow(createPairingCodeResponseSchema, response);
    },

    async listLocalDevices(workspaceId: string): Promise<ListLocalDevicesResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.listLocalDevices(validWorkspaceId);
      return parseOrThrow(listLocalDevicesResponseSchema, response);
    },

    async revokeLocalDevice(workspaceId: string, deviceId: string): Promise<LocalDeviceSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validDeviceId = requireNonEmptyId(deviceId, 'deviceId');
      const response = await client.revokeLocalDevice(validWorkspaceId, validDeviceId);
      return parseOrThrow(localDeviceSummarySchema, response);
    },

    async listLocalAllowlist(
      workspaceId: string,
      deviceId: string,
    ): Promise<ListLocalAllowlistResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validDeviceId = requireNonEmptyId(deviceId, 'deviceId');
      const response = await client.listLocalAllowlist(validWorkspaceId, validDeviceId);
      return parseOrThrow(listLocalAllowlistResponseSchema, response);
    },

    async addLocalAllowlistEntry(
      workspaceId: string,
      deviceId: string,
      input: CreateAllowlistEntryInput,
    ): Promise<LocalDirectoryAllowlistSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validDeviceId = requireNonEmptyId(deviceId, 'deviceId');
      const validated = parseOrThrow(createAllowlistEntrySchema, input);
      const response = await client.addLocalAllowlistEntry(
        validWorkspaceId,
        validDeviceId,
        validated,
      );
      return parseOrThrow(localDirectoryAllowlistSummarySchema, response);
    },

    async removeLocalAllowlistEntry(
      workspaceId: string,
      deviceId: string,
      entryId: string,
    ): Promise<void> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validDeviceId = requireNonEmptyId(deviceId, 'deviceId');
      const validEntryId = requireNonEmptyId(entryId, 'entryId');
      return client.removeLocalAllowlistEntry(validWorkspaceId, validDeviceId, validEntryId);
    },

    async listLocalActions(
      workspaceId: string,
      query: Partial<ListLocalActionsQuery> = {},
    ): Promise<ListLocalActionsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listLocalActionsQuerySchema, query);
      const response = await client.listLocalActions(validWorkspaceId, validated);
      return parseOrThrow(listLocalActionsResponseSchema, response);
    },

    async requestLocalAction(
      workspaceId: string,
      input: RequestLocalActionInput,
    ): Promise<LocalAgentActionRequestSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(requestLocalActionSchema, input);
      const response = await client.requestLocalAction(validWorkspaceId, validated);
      return parseOrThrow(localAgentActionRequestSummarySchema, response);
    },

    async decideLocalAction(
      workspaceId: string,
      actionId: string,
      input: DecideLocalActionInput,
    ): Promise<DecideLocalActionResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validActionId = requireNonEmptyId(actionId, 'actionId');
      const validated = parseOrThrow(decideLocalActionSchema, input);
      const response = await client.decideLocalAction(validWorkspaceId, validActionId, validated);
      return parseOrThrow(decideLocalActionResponseSchema, response);
    },

    async getVirtualLabKaliGuidance(workspaceId: string): Promise<KaliOfficialGuidanceResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.getVirtualLabKaliGuidance(validWorkspaceId);
      return parseOrThrow(kaliOfficialGuidanceResponseSchema, response);
    },

    async listVirtualLabPlans(
      workspaceId: string,
      query: Partial<ListVirtualLabPlansQuery> = {},
    ): Promise<ListVirtualLabPlansResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listVirtualLabPlansQuerySchema, query);
      const response = await client.listVirtualLabPlans(validWorkspaceId, validated);
      return parseOrThrow(listVirtualLabPlansResponseSchema, response);
    },

    async createVirtualLabPlan(
      workspaceId: string,
      input: CreateVirtualLabPlanInput,
    ): Promise<VirtualLabVmPlanSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(createVirtualLabPlanSchema, input);
      const response = await client.createVirtualLabPlan(validWorkspaceId, validated);
      return parseOrThrow(virtualLabVmPlanSummarySchema, response);
    },

    async getVirtualLabPlan(workspaceId: string, planId: string): Promise<VirtualLabVmPlanDetail> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPlanId = requireNonEmptyId(planId, 'planId');
      const response = await client.getVirtualLabPlan(validWorkspaceId, validPlanId);
      return parseOrThrow(virtualLabVmPlanDetailSchema, response);
    },

    async confirmVirtualLabBridged(
      workspaceId: string,
      planId: string,
      input: ConfirmVirtualLabBridgedInput,
    ): Promise<VirtualLabVmPlanSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPlanId = requireNonEmptyId(planId, 'planId');
      const validated = parseOrThrow(confirmVirtualLabBridgedSchema, input);
      const response = await client.confirmVirtualLabBridged(
        validWorkspaceId,
        validPlanId,
        validated,
      );
      return parseOrThrow(virtualLabVmPlanSummarySchema, response);
    },

    async listVirtualLabSnapshots(
      workspaceId: string,
      planId: string,
    ): Promise<ListVirtualLabSnapshotsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPlanId = requireNonEmptyId(planId, 'planId');
      const response = await client.listVirtualLabSnapshots(validWorkspaceId, validPlanId);
      return parseOrThrow(listVirtualLabSnapshotsResponseSchema, response);
    },

    async createVirtualLabSnapshot(
      workspaceId: string,
      planId: string,
      input: CreateVirtualLabSnapshotInput,
    ): Promise<VirtualLabSnapshotSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validPlanId = requireNonEmptyId(planId, 'planId');
      const validated = parseOrThrow(createVirtualLabSnapshotSchema, input);
      const response = await client.createVirtualLabSnapshot(
        validWorkspaceId,
        validPlanId,
        validated,
      );
      return parseOrThrow(virtualLabSnapshotSummarySchema, response);
    },

    async listVirtualLabActions(
      workspaceId: string,
      query: Partial<ListVirtualLabActionsQuery> = {},
    ): Promise<ListVirtualLabActionsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listVirtualLabActionsQuerySchema, query);
      const response = await client.listVirtualLabActions(validWorkspaceId, validated);
      return parseOrThrow(listVirtualLabActionsResponseSchema, response);
    },

    async createVirtualLabAction(
      workspaceId: string,
      input: CreateVirtualLabActionInput,
    ): Promise<VirtualLabActionRequestSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(createVirtualLabActionSchema, input);
      const response = await client.createVirtualLabAction(validWorkspaceId, validated);
      return parseOrThrow(virtualLabActionRequestSummarySchema, response);
    },

    async decideVirtualLabAction(
      workspaceId: string,
      actionId: string,
      input: DecideVirtualLabActionInput,
    ): Promise<DecideVirtualLabActionResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validActionId = requireNonEmptyId(actionId, 'actionId');
      const validated = parseOrThrow(decideVirtualLabActionSchema, input);
      const response = await client.decideVirtualLabAction(
        validWorkspaceId,
        validActionId,
        validated,
      );
      return parseOrThrow(decideVirtualLabActionResponseSchema, response);
    },

    async getWorkspacePresence(workspaceId: string): Promise<ListPresenceResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const response = await client.getWorkspacePresence(validWorkspaceId);
      return parseOrThrow(listPresenceResponseSchema, response);
    },

    async listCollaborationComments(
      workspaceId: string,
      query: ListCollaborationCommentsParams,
    ): Promise<ListCommentsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listCommentsQuerySchema, query);
      const response = await client.listCollaborationComments(validWorkspaceId, validated);
      return parseOrThrow(listCommentsResponseSchema, response);
    },

    async createCollaborationComment(
      workspaceId: string,
      input: CreateCommentInput,
    ): Promise<CollaborationCommentSummary> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(createCommentSchema, input);
      const response = await client.createCollaborationComment(validWorkspaceId, validated);
      return parseOrThrow(collaborationCommentSummarySchema, response);
    },

    async listNotifications(
      workspaceId: string,
      query: Partial<ListNotificationsQuery> = {},
    ): Promise<ListNotificationsResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(listNotificationsQuerySchema, query);
      const response = await client.listNotifications(validWorkspaceId, validated);
      return parseOrThrow(listNotificationsResponseSchema, response);
    },

    async markNotificationsRead(
      workspaceId: string,
      input: MarkNotificationsReadInput,
    ): Promise<MarkNotificationsReadResponse> {
      const validWorkspaceId = requireNonEmptyId(workspaceId, 'workspaceId');
      const validated = parseOrThrow(markNotificationsReadSchema, input);
      const response = await client.markNotificationsRead(validWorkspaceId, validated);
      return parseOrThrow(markNotificationsReadResponseSchema, response);
    },
  };
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

function normalizeLoopbackHostname(rawHostname: string): string {
  const lower = rawHostname.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

/**
 * Error thrown when a loopback Python Local Agent URL is invalid or a loopback Virtual Lab request fails.
 */
export class LocalAgentVirtualLabError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'LocalAgentVirtualLabError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Validates that a Local Agent URL targets loopback (`127.0.0.1`, `localhost`, or `[::1]`) over plain HTTP
 * with no credentials, path prefix, query string, or fragment.
 */
export function assertLoopbackAgentUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LocalAgentVirtualLabError(
      'Local Agent URL must be a non-empty loopback URL (e.g. http://127.0.0.1:4765)',
      400,
      'INVALID_URL',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LocalAgentVirtualLabError(`Invalid Local Agent URL: ${rawUrl}`, 400, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:') {
    throw new LocalAgentVirtualLabError(
      `Local Agent URL must use http:// on loopback (received ${parsed.protocol})`,
      400,
      'INVALID_SCHEME',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LocalAgentVirtualLabError(
      'Local Agent URL must not contain embedded credentials',
      400,
      'EMBEDDED_CREDENTIALS',
    );
  }

  if (!LOOPBACK_HOSTNAMES.has(normalizeLoopbackHostname(parsed.hostname))) {
    throw new LocalAgentVirtualLabError(
      `Local Agent URL must target loopback only (127.0.0.1, localhost, or [::1]); rejected host "${parsed.hostname}"`,
      400,
      'NON_LOOPBACK_HOST',
    );
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new LocalAgentVirtualLabError(
      'Local Agent base URL must not include a path prefix',
      400,
      'INVALID_BASE_PATH',
    );
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new LocalAgentVirtualLabError(
      'Local Agent base URL must not include query parameters or fragments',
      400,
      'INVALID_URL',
    );
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new LocalAgentVirtualLabError(
        `Local Agent URL port must be between 1 and 65535 (received ${parsed.port})`,
        400,
        'INVALID_PORT',
      );
    }
  }

  return parsed.origin;
}

export interface VirtualLabAgentClientOptions {
  agentBaseUrl?: string;
  deviceToken: string;
  fetchImpl?: typeof fetch;
}

export interface VirtualLabAgentExecuteInput {
  actionId: string;
  consentToken: string;
  planId: string;
  vmName: string;
  networkMode: VirtualLabNetworkMode;
  actionType: VirtualLabActionType;
  commandArgs: string[];
  previewSha256: string;
}

export interface VirtualLabAgentExecuteResponse {
  actionId: string;
  planId: string;
  vmName: string;
  actionType: VirtualLabActionType;
  networkMode: VirtualLabNetworkMode;
  exitCode: number;
  stdout: string;
  stderr: string;
  previewSha256: string;
  reportSynced: boolean;
}

function parseJsonBodySafe(rawText: string): unknown {
  if (!rawText) {
    return undefined;
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return { message: rawText };
  }
}

function extractAgentError(
  payload: unknown,
  status: number,
  statusText: string,
): { message: string; code?: string } {
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    const code =
      typeof record.code === 'string'
        ? record.code
        : typeof record.error === 'string'
          ? record.error
          : undefined;
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      return { message: record.message, code };
    }
  }
  return { message: statusText || `Local Agent request failed with status ${status}` };
}

function validateAgentExecuteResponse(payload: unknown): VirtualLabAgentExecuteResponse {
  if (typeof payload !== 'object' || payload === null) {
    throw new WorkspaceValidationError('Expected Virtual Lab execution response object', [
      { path: '', message: 'Expected object' },
    ]);
  }

  const record = payload as Record<string, unknown>;
  const previewInput = parseOrThrow(virtualLabPreviewHashInputSchema, {
    actionType: record.actionType,
    planId: record.planId,
    vmName: record.vmName,
    networkMode: record.networkMode,
    commandArgs: ['VBoxManage'],
  });

  if (typeof record.actionId !== 'string' || record.actionId.trim().length === 0) {
    throw new WorkspaceValidationError('actionId: Required', [
      { path: 'actionId', message: 'Required' },
    ]);
  }
  if (typeof record.exitCode !== 'number' || !Number.isInteger(record.exitCode)) {
    throw new WorkspaceValidationError('exitCode: Expected integer', [
      { path: 'exitCode', message: 'Expected integer' },
    ]);
  }
  if (typeof record.stdout !== 'string' || typeof record.stderr !== 'string') {
    throw new WorkspaceValidationError('stdout/stderr: Expected string output', [
      { path: 'stdout', message: 'Expected string' },
    ]);
  }
  if (typeof record.previewSha256 !== 'string' || !SHA256_HEX_PATTERN.test(record.previewSha256)) {
    throw new WorkspaceValidationError('previewSha256: Expected 64-char SHA-256 hex', [
      { path: 'previewSha256', message: 'Expected 64-char SHA-256 hex' },
    ]);
  }
  if (typeof record.reportSynced !== 'boolean') {
    throw new WorkspaceValidationError('reportSynced: Expected boolean', [
      { path: 'reportSynced', message: 'Expected boolean' },
    ]);
  }

  return {
    actionId: record.actionId,
    planId: previewInput.planId,
    vmName: previewInput.vmName,
    actionType: previewInput.actionType,
    networkMode: previewInput.networkMode,
    exitCode: record.exitCode,
    stdout: record.stdout,
    stderr: record.stderr,
    previewSha256: record.previewSha256,
    reportSynced: record.reportSynced,
  };
}

/**
 * Creates a loopback-only Python Local Agent client for Virtual Lab host checks,
 * read-only SHA-256 verification, and single-use consent-gated VBoxManage execution.
 */
export function createVirtualLabAgentClient(options: VirtualLabAgentClientOptions) {
  const agentBaseUrl = assertLoopbackAgentUrl(
    options.agentBaseUrl ?? `http://127.0.0.1:${DEFAULT_LOCAL_AGENT_PORT}`,
  );
  const deviceToken = requireNonEmptyId(options.deviceToken, 'deviceToken');
  const fetcher: typeof fetch =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  async function postAgent(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(`${agentBaseUrl}${path}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Network error';
      throw new LocalAgentVirtualLabError(
        `Unable to reach loopback Python Local Agent at ${agentBaseUrl}: ${detail}`,
        0,
        'AGENT_UNREACHABLE',
      );
    }

    const rawText = await response.text();
    const payload = parseJsonBodySafe(rawText);

    if (!response.ok) {
      const { message, code } = extractAgentError(payload, response.status, response.statusText);
      throw new LocalAgentVirtualLabError(message, response.status, code);
    }

    return payload;
  }

  return {
    agentBaseUrl,

    async checkHostResources(
      input: VirtualLabHostResourcesRequestInput = {},
    ): Promise<VirtualLabHostResourcesResponse> {
      const validated = parseOrThrow(virtualLabHostResourcesRequestSchema, input);
      const response = await postAgent('/v1/virtual-lab/host-resources', validated);
      return parseOrThrow(virtualLabHostResourcesResponseSchema, response);
    },

    async verifySha256(
      input: VirtualLabVerifySha256RequestInput,
    ): Promise<VirtualLabSha256VerifyResponse> {
      const validated = parseOrThrow(virtualLabVerifySha256RequestSchema, input);
      const response = await postAgent('/v1/virtual-lab/verify-sha256', validated);
      return parseOrThrow(virtualLabSha256VerifyResponseSchema, response);
    },

    async executeVirtualLabAction(
      input: VirtualLabAgentExecuteInput,
    ): Promise<VirtualLabAgentExecuteResponse> {
      const actionId = requireNonEmptyId(input.actionId, 'actionId');
      const consentToken = requireNonEmptyId(input.consentToken, 'consentToken');
      const previewSha256 = requireNonEmptyId(input.previewSha256, 'previewSha256').toLowerCase();
      if (!SHA256_HEX_PATTERN.test(previewSha256)) {
        throw new WorkspaceValidationError(
          'previewSha256: Must be a 64-character SHA-256 hex digest',
          [{ path: 'previewSha256', message: 'Invalid SHA-256 hex digest' }],
        );
      }

      const previewValidated = parseOrThrow(virtualLabPreviewHashInputSchema, {
        actionType: input.actionType,
        planId: input.planId,
        vmName: input.vmName,
        networkMode: input.networkMode,
        commandArgs: input.commandArgs,
      });

      const response = await postAgent('/v1/virtual-lab/actions/execute', {
        actionId,
        consentToken,
        planId: previewValidated.planId,
        vmName: previewValidated.vmName,
        networkMode: previewValidated.networkMode,
        actionType: previewValidated.actionType,
        commandArgs: previewValidated.commandArgs,
        previewSha256,
      });

      return validateAgentExecuteResponse(response);
    },
  };
}

export { AtlasApiError };
