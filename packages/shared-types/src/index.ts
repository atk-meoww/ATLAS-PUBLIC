/**
 * Overall operational state of an ATLAS service.
 */
export type ServiceStatus = 'ok' | 'degraded' | 'error';

/**
 * Operational state of an external infrastructure dependency.
 */
export type DependencyCheckStatus = 'ok' | 'unconfigured' | 'error';

export interface DependencyHealth {
  status: DependencyCheckStatus;
  latencyMs?: number;
  message?: string;
}

export interface HealthCheckResponse {
  status: ServiceStatus;
  service: string;
  timestamp: string;
  uptimeSeconds: number;
}

export interface ReadinessCheckResponse extends HealthCheckResponse {
  dependencies: {
    database: DependencyHealth;
    redis: DependencyHealth;
  };
}

/**
 * Environment-configurable concurrency, rate, size, and retention limits for ATLAS jobs.
 */
export interface QueueLimitsConfig {
  maxConcurrentRepoSyncs: number;
  maxIndexingWorkers: number;
  maxConcurrentAiJobs: number;
  maxJobRetries: number;
  jobTimeoutMs: number;
  maxConcurrentSyncPerWorkspace: number;
  maxConcurrentIndexPerRepo: number;
  maxQueueDepthGlobal: number;
  maxQueueDepthPerWorkspace: number;
  jobBackoffBaseMs: number;
  jobBackoffMaxMs: number;
  maxFileSizeBytes: number;
  maxFilesPerJob: number;
  maxTotalBytesPerJob: number;
  retentionDaysAfterDeselect: number;
}

/**
 * Workspace RBAC roles defined in PROCESS.md.
 */
export type WorkspaceRole = 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'VIEWER';

/**
 * Repository synchronization policies; new repositories default to 'manual'.
 */
export type SyncPolicyMode = 'manual' | 'webhook' | 'scheduled';

/**
 * Public summary of an authenticated or workspace member user (never includes passwordHash).
 */
export interface UserSummary {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
}

/**
 * Active authenticated session details returned by /auth/me, /auth/login, and /auth/register.
 */
export interface AuthSessionInfo {
  sessionId: string;
  user: UserSummary;
  expiresAt: string;
}

/**
 * Workspace summary scoped to the authenticated user's role.
 */
export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  createdAt: string;
  updatedAt: string;
}

/**
 * Membership record linking a user to a workspace with a server-enforced RBAC role.
 */
export interface WorkspaceMemberSummary {
  id: string;
  workspaceId: string;
  userId: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  createdAt: string;
}

/**
 * Workspace-scoped project metadata.
 */
export interface ProjectSummary {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Structured security and workspace audit log entry (never contains secrets or tokens).
 */
export interface AuditLogEntry {
  id: string;
  workspaceId: string | null;
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * Supported external integration providers (GitHub for code, Google Drive for documents only).
 */
export type IntegrationProvider = 'GITHUB' | 'GOOGLE_DRIVE';

/**
 * Lifecycle state of a workspace-level integration connection.
 */
export type IntegrationStatus = 'ACTIVE' | 'DISCONNECTED' | 'REVOKED' | 'ERROR';

/**
 * Lifecycle state of a linked GitHub App installation.
 */
export type GithubInstallationStatus = 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'DISCONNECTED';

/**
 * Public summary of a workspace GitHub OAuth/App integration (never exposes encrypted tokens).
 */
export interface GithubIntegrationSummary {
  id: string;
  workspaceId: string;
  provider: 'GITHUB';
  providerAccountId: string;
  providerLogin: string;
  status: IntegrationStatus;
  scopes: string[];
  connectedByUserId: string | null;
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a linked GitHub App installation (never exposes cached installation tokens).
 */
export interface GithubInstallationSummary {
  id: string;
  workspaceId: string;
  integrationId: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  targetId: string;
  permissions: Record<string, unknown>;
  status: GithubInstallationStatus;
  suspendedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a GitHub repository cataloged under an authorized installation.
 */
export interface GithubRepositorySummary {
  id: string;
  workspaceId: string;
  installationId: string;
  githubRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  selected: boolean;
  syncPolicyMode: SyncPolicyMode;
  scheduleCron: string | null;
  autoSyncOnWebhook: boolean;
  selectedByUserId: string | null;
  selectedAt: string | null;
  deselectedAt: string | null;
  retentionDeleteAfter: string | null;
  lastKnownCommitSha: string | null;
  lastIndexedCommitSha: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a repository's synchronization policy.
 */
export interface RepositorySyncPolicySummary {
  id: string;
  workspaceId: string;
  repositoryId: string;
  mode: SyncPolicyMode;
  scheduleCron: string | null;
  autoSyncOnWebhook: boolean;
  updatedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Generic paginated API response envelope.
 */
export interface PaginatedResponse<T> {
  items: T[];
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

/**
 * Response returned when starting GitHub OAuth authorization for a workspace.
 */
export interface GithubOAuthStartResponse {
  authorizeUrl: string;
  state: string;
  expiresAt: string;
}

/**
 * Consolidated GitHub integration status for a workspace.
 */
export interface GithubStatusResponse {
  connected: boolean;
  integration: GithubIntegrationSummary | null;
  installations: GithubInstallationSummary[];
  selectedRepositoryCount: number;
  totalRepositoryCount: number;
}

/**
 * Outcome returned after verifying and processing an incoming webhook delivery.
 */
export interface WebhookProcessResult {
  deliveryId: string;
  eventType: string;
  status: 'processed' | 'ignored';
  reason?: string;
  affectedWorkspaces: number;
}

/**
 * Execution lifecycle states for background sync runs and indexing jobs.
 */
export type JobStatus = 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'PAUSED';

/**
 * BullMQ background job categories in ATLAS.
 */
export type JobType = 'REPO_SYNC' | 'CODE_INDEX' | 'AI_ANALYSIS' | 'DRIVE_SYNC';

/**
 * Origin that triggered a repository synchronization run.
 */
export type SyncTrigger = 'MANUAL' | 'WEBHOOK' | 'SCHEDULED';

/**
 * Provenance classification for indexed code records (excludes non-code sources such as Drive).
 */
export type SourceType = 'GITHUB_CODE';

/**
 * Redacted structured log entry attached to an indexing job.
 */
export interface IndexingJobLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  message: string;
}

/**
 * Public summary of a repository synchronization run.
 */
export interface SyncRunSummary {
  id: string;
  workspaceId: string;
  repositoryId: string;
  installationId: string;
  trigger: SyncTrigger;
  targetBranch: string;
  baseCommitSha: string | null;
  targetCommitSha: string;
  status: JobStatus;
  isFullFallback: boolean;
  filesProcessed: number;
  filesSkipped: number;
  bytesProcessed: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of an asynchronous indexing or analysis job.
 */
export interface IndexingJobSummary {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  syncRunId: string | null;
  driveItemId?: string | null;
  jobType: JobType;
  status: JobStatus;
  commitSha: string | null;
  branch: string | null;
  idempotencyKey: string;
  dispatchGeneration: number;
  bullmqJobId: string | null;
  attempts: number;
  maxAttempts: number;
  pauseRequested: boolean;
  cancelRequested: boolean;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastHeartbeatAt: string | null;
  nextRetryAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  isPermanentFailure: boolean;
  logs: IndexingJobLogEntry[];
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

/**
 * Response returned when triggering or deduplicating a repository sync job.
 */
export interface TriggerRepoSyncResponse {
  job: IndexingJobSummary;
  syncRun: SyncRunSummary;
  deduplicated: boolean;
}

/**
 * Workspace-scoped queue depth, execution, and limit telemetry.
 */
export interface QueueMetricsSummary {
  workspaceId: string;
  queued: number;
  processing: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
  retried: number;
  oldestQueuedJobAgeMs: number | null;
  limits: QueueLimitsConfig;
}

/**
 * Public metadata summary of an indexed GitHub code file.
 */
export interface CodeFileSummary {
  id: string;
  workspaceId: string;
  repositoryId: string;
  sourceType: SourceType;
  branch: string;
  commitSha: string;
  filePath: string;
  contentHash: string;
  language: string | null;
  byteSize: number;
  lineCount: number;
  isDeleted: boolean;
  indexedAt: string;
  updatedAt: string;
}

/**
 * Public summary of an indexed, secret-redacted code chunk.
 */
export interface CodeChunkSummary {
  id: string;
  workspaceId: string;
  repositoryId: string;
  codeFileId: string;
  sourceType: SourceType;
  branch: string;
  commitSha: string;
  filePath: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  content: string;
  contentHash: string;
  symbols: string[];
  imports: string[];
  references: string[];
  indexVersion: string;
  embeddingModel: string | null;
  embeddingDimension: number | null;
  createdAt: string;
}

/**
 * Author role of a persisted Code Intelligence conversation message.
 */
export type MessageRole = 'user' | 'assistant' | 'system';

/**
 * Structured provenance citation pointing to a retrieved GitHub code chunk.
 */
export interface CodeCitation {
  repository: string;
  branch: string;
  commitSha: string;
  filePath: string;
  startLine: number;
  endLine: number;
  excerpt?: string;
}

/**
 * Ranked code retrieval hit returned by hybrid lexical, vector, and structural search.
 */
export interface CodeSearchHit {
  chunkId: string;
  repositoryId: string;
  repository: string;
  branch: string;
  commitSha: string;
  filePath: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  score: number;
  symbols: string[];
  matchSources: Array<'lexical' | 'semantic' | 'structural'>;
}

/**
 * Public summary of a workspace-scoped Code Intelligence conversation.
 */
export interface ConversationSummary {
  id: string;
  workspaceId: string;
  userId: string;
  repositoryId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a persisted conversation message with validated citations.
 */
export interface MessageSummary {
  id: string;
  conversationId: string;
  workspaceId: string;
  role: MessageRole;
  content: string;
  citations: CodeCitation[];
  insufficientContext: boolean;
  staleContextWarning: string | null;
  model: string | null;
  indexVersion: string | null;
  createdAt: string;
}

/**
 * Grounded Q&A response returned by the Code Intelligence ask endpoint.
 */
export interface CodeAskResponse {
  conversation: ConversationSummary;
  message: MessageSummary;
  answer: string;
  citations: CodeCitation[];
  insufficientContext: boolean;
  staleContextWarning: string | null;
  retrievedChunkCount: number;
}

/**
 * Hybrid code search response scoped to selected workspace repositories.
 */
export interface CodeSearchResponse {
  query: string;
  repositoryId: string | null;
  hits: CodeSearchHit[];
  total: number;
  staleContextWarning: string | null;
}

/**
 * Severity classification for a reported bug or failure.
 */
export type BugSeverity = 'critical' | 'high' | 'medium' | 'low';

/**
 * Lifecycle status of a workspace-scoped Bug Intelligence report.
 */
export type BugReportStatus =
  'open' | 'analyzing' | 'analyzed' | 'needs_more_context' | 'failed' | 'resolved';

/**
 * Approval lifecycle state of an AI-generated patch preview (never auto-applied).
 */
export type PatchProposalStatus = 'preview' | 'approved' | 'rejected' | 'stale';

/**
 * Verification status explicitly tracking whether tests or checks were run for a patch proposal.
 */
export type PatchVerificationStatus = 'not_run' | 'passed' | 'failed';

/**
 * Category of grounded observed evidence extracted during bug diagnosis.
 */
export type BugObservedEvidenceKind = 'log' | 'stack_frame' | 'test_output' | 'code_excerpt';

/**
 * Single piece of directly observed diagnostic evidence, optionally cited to indexed GitHub code.
 */
export interface BugObservedEvidence {
  kind: BugObservedEvidenceKind;
  summary: string;
  excerpt: string;
  citation?: CodeCitation;
}

/**
 * Ranked diagnostic hypothesis kept strictly distinct from confirmed facts and observed evidence.
 */
export interface BugFindingSummary {
  id: string;
  bugReportId: string;
  workspaceId: string;
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  verificationStep: string;
  citations: CodeCitation[];
  createdAt: string;
}

/**
 * Unified diff patch preview anchored to a specific repository commit SHA (never auto-applied).
 */
export interface PatchProposalSummary {
  id: string;
  bugReportId: string;
  workspaceId: string;
  repositoryId: string;
  baseCommitSha: string;
  targetBranch: string;
  title: string;
  summary: string;
  unifiedDiff: string;
  affectedFiles: string[];
  status: PatchProposalStatus;
  verificationStatus: PatchVerificationStatus;
  verificationNotes: string | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  reviewComment: string | null;
  supersededById: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a redacted, workspace-scoped Bug Intelligence report.
 */
export interface BugReportSummary {
  id: string;
  workspaceId: string;
  repositoryId: string | null;
  createdByUserId: string;
  title: string;
  description: string | null;
  stackTrace: string | null;
  logs: string | null;
  testFailureOutput: string | null;
  metadata: Record<string, unknown> | null;
  severity: BugSeverity;
  status: BugReportStatus;
  baseCommitSha: string | null;
  observedEvidence: BugObservedEvidence[];
  suggestedNextStep: string | null;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Detailed Bug Intelligence view combining the report, ranked findings, patch previews, and latest job.
 */
export interface BugReportDetail {
  report: BugReportSummary;
  findings: BugFindingSummary[];
  patchProposals: PatchProposalSummary[];
  latestJob: IndexingJobSummary | null;
  stageTraces?: BugAnalysisStageTraceSummary[];
}

/**
 * Async 202 Accepted response returned when dispatching a bug report AI_ANALYSIS job.
 */
export interface AnalyzeBugReportResponse {
  report: BugReportSummary;
  job: IndexingJobSummary;
  deduplicated: boolean;
}

/**
 * Async 202 Accepted response returned when dispatching patch regeneration via AI_ANALYSIS.
 */
export interface RegeneratePatchResponse {
  patch: PatchProposalSummary;
  job: IndexingJobSummary;
  deduplicated: boolean;
}

/**
 * Strict non-code provenance tag applied to all Google Drive items and chunks.
 */
export type DocumentSourceTag = 'document';

/**
 * Provenance classification for Google Drive document records (strictly distinct from GITHUB_CODE).
 */
export type DriveSourceType = 'GOOGLE_DRIVE_DOCUMENT';

/**
 * Kind of Google Drive catalog entry.
 */
export type DriveItemKind = 'FILE' | 'FOLDER';

/**
 * Synchronization lifecycle state of an explicitly selected Google Drive item.
 */
export type DriveSyncStatus = 'PENDING' | 'INDEXED' | 'SKIPPED' | 'FAILED' | 'DISCONNECTED';

/**
 * Response returned when starting Google Drive OAuth authorization for a workspace.
 */
export interface DriveOAuthStartResponse {
  authorizeUrl: string;
  state: string;
  expiresAt: string;
}

/**
 * Public summary of a workspace Google Drive OAuth integration (never exposes encrypted tokens).
 */
export interface DriveIntegrationSummary {
  id: string;
  workspaceId: string;
  provider: 'GOOGLE_DRIVE';
  providerAccountId: string;
  providerLogin: string;
  status: IntegrationStatus;
  scopes: string[];
  connectedByUserId: string | null;
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Consolidated Google Drive integration status for a workspace.
 */
export interface DriveStatusResponse {
  connected: boolean;
  integration: DriveIntegrationSummary | null;
  selectedItemCount: number;
  totalItemCount: number;
}

/**
 * Live Google Drive file/folder entry returned from paginated Drive browsing.
 */
export interface DriveBrowseItem {
  externalFileId: string;
  parentExternalId: string | null;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  webViewLink: string | null;
  modifiedTime: string | null;
  md5Checksum: string | null;
  sizeBytes: number | null;
  selected: boolean;
  existingItemId: string | null;
  syncStatus: DriveSyncStatus | null;
}

/**
 * Paginated live Google Drive browse response.
 */
export interface DriveBrowseResponse {
  items: DriveBrowseItem[];
  nextPageToken: string | null;
}

/**
 * Public summary of an explicitly cataloged/selected Google Drive document or folder.
 */
export interface DriveItemSummary {
  id: string;
  workspaceId: string;
  integrationId: string;
  externalFileId: string;
  parentExternalId: string | null;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  sourceTag: DocumentSourceTag;
  sourceType: DriveSourceType;
  webViewLink: string | null;
  modifiedTime: string | null;
  md5Checksum: string | null;
  sizeBytes: number | null;
  selected: boolean;
  selectedByUserId: string | null;
  selectedAt: string | null;
  deselectedAt: string | null;
  syncStatus: DriveSyncStatus;
  contentHash: string | null;
  extractedTextPreview: string | null;
  errorMessage: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of an extracted, secret-redacted Google Drive document chunk (never code).
 */
export interface DriveDocumentChunkSummary {
  id: string;
  workspaceId: string;
  driveItemId: string;
  sourceTag: DocumentSourceTag;
  sourceType: DriveSourceType;
  chunkIndex: number;
  content: string;
  contentHash: string;
  byteSize: number;
  createdAt: string;
}

/**
 * Async 202 Accepted response returned when triggering or deduplicating a DRIVE_SYNC job.
 */
export interface TriggerDriveSyncResponse {
  item: DriveItemSummary;
  job: IndexingJobSummary;
  deduplicated: boolean;
}

/**
 * Paginated list of workspace-cataloged Google Drive items.
 */
export type ListDriveItemsResponse = PaginatedResponse<DriveItemSummary>;

/**
 * Response listing redacted document chunks for a selected Google Drive item.
 */
export interface ListDriveChunksResponse {
  item: DriveItemSummary;
  items: DriveDocumentChunkSummary[];
  total: number;
}

/**
 * Lifecycle status of an exported Antigravity handoff context bundle.
 */
export type HandoffBundleStatus = 'exported' | 'imported' | 'approved' | 'rejected' | 'stale';

/**
 * Secret-redacted file slice sourced exclusively from an authorized GitHub repository (GITHUB_CODE).
 */
export interface AntigravityHandoffFileSlice {
  filePath: string;
  startLine: number;
  endLine: number;
  contentHash?: string;
  excerpt: string;
}

/**
 * Secret-redacted non-code Google Drive document reference strictly tagged 'document'.
 */
export interface AntigravityHandoffDocumentRef {
  driveItemId: string;
  title: string;
  mimeType: string;
  sourceTag: DocumentSourceTag;
  excerpt: string;
}

/**
 * Ranked diagnostic hypothesis carried in an Antigravity handoff bundle (never presented as confirmed).
 */
export interface AntigravityHandoffHypothesis {
  rank: number;
  title: string;
  hypothesis: string;
  confidence: number;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  verificationStep: string;
  citations: CodeCitation[];
}

/**
 * Bug Intelligence context included in a handoff bundle, preserving the evidence vs. hypothesis split.
 */
export interface AntigravityHandoffBugContext {
  bugReportId: string;
  title: string;
  severity: BugSeverity;
  status: BugReportStatus;
  baseCommitSha: string | null;
  insufficientContext: boolean;
  staleContextWarning: string | null;
  observedEvidence: BugObservedEvidence[];
  hypotheses: AntigravityHandoffHypothesis[];
  suggestedNextStep: string | null;
}

/**
 * Portable Antigravity Context Handoff Bundle (JSON format v1.0).
 */
export interface AntigravityHandoffBundle {
  bundleVersion: '1.0';
  taskId: string;
  workspaceId: string;
  project: {
    id: string;
    name: string;
    slug: string;
  } | null;
  repository: {
    id: string;
    fullName: string;
    owner: string;
    name: string;
  };
  branch: string;
  commitSha: string;
  objective: string;
  bugReport: AntigravityHandoffBugContext | null;
  relevantFileSlices: AntigravityHandoffFileSlice[];
  documentReferences: AntigravityHandoffDocumentRef[];
  constraints: string[];
  exportedAt: string;
}

/**
 * Public summary of a persisted Antigravity handoff bundle.
 */
export interface HandoffBundleSummary {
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
  constraints: string[];
  status: HandoffBundleStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of an imported Antigravity diff/report review (never auto-applied).
 */
export interface HandoffImportReviewSummary {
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
  affectedFiles: string[];
  status: PatchProposalStatus;
  verificationStatus: PatchVerificationStatus;
  importerReportedVerification: PatchVerificationStatus;
  verificationNotes: string | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  reviewComment: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Detailed Antigravity handoff bundle view with JSON/Markdown payloads and import review history.
 */
export interface HandoffBundleDetail {
  bundle: HandoffBundleSummary;
  bundleJson: AntigravityHandoffBundle;
  bundleMarkdown: string;
  importReviews: HandoffImportReviewSummary[];
}

/**
 * Paginated/listed Antigravity handoff bundles for a workspace.
 */
export interface ListHandoffBundlesResponse {
  items: HandoffBundleSummary[];
  total: number;
}

/**
 * Lifecycle status of a paired Python Local Agent device.
 */
export type LocalDeviceStatus = 'PENDING_PAIRING' | 'ACTIVE' | 'REVOKED' | 'EXPIRED';

/**
 * Supported Local Agent action categories (read/list/git status vs. consented mutations/commands).
 */
export type LocalActionType =
  | 'READ_FILE'
  | 'LIST_DIRECTORY'
  | 'GIT_STATUS'
  | 'FILE_WRITE'
  | 'RUN_TESTS'
  | 'INSTALL_PACKAGE'
  | 'SHELL_COMMAND';

/**
 * Explicit consent and execution lifecycle status of a Local Agent action request.
 */
export type LocalActionStatus =
  'PENDING_CONSENT' | 'APPROVED' | 'DENIED' | 'EXECUTED' | 'FAILED' | 'EXPIRED';

/**
 * Scoped capabilities granted to a paired Local Agent device (write/exec/VM actions still require per-action consent).
 */
export type LocalCapability =
  'read' | 'file_write' | 'run_tests' | 'install_package' | 'shell_command' | 'vm_manage';

/**
 * Public summary of a paired Local Agent device (never exposes tokenHash).
 */
export interface LocalDeviceSummary {
  id: string;
  workspaceId: string;
  pairedByUserId: string;
  deviceName: string;
  platform: string;
  agentVersion: string;
  loopbackPort: number;
  status: LocalDeviceStatus;
  tokenPrefix: string | null;
  tokenExpiresAt: string | null;
  capabilities: LocalCapability[];
  lastSeenAt: string | null;
  revokedAt: string | null;
  revokedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Response returned once when creating a short-lived Local Agent pairing code (never exposes codeHash).
 */
export interface CreatePairingCodeResponse {
  pairingId: string;
  workspaceId: string;
  deviceName: string;
  capabilities: LocalCapability[];
  pairingCode: string;
  expiresAt: string;
  createdAt: string;
}

/**
 * Response returned once when exchanging a pairing code for a scoped expiring device token.
 */
export interface ExchangePairingCodeResponse {
  device: LocalDeviceSummary;
  deviceToken: string;
  expiresAt: string;
}

/**
 * Public summary of a user-approved local directory allowlist entry tied to a selected GitHub repository.
 */
export interface LocalDirectoryAllowlistSummary {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  localPath: string;
  approvedByUserId: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a Local Agent action request and consent preview (never exposes consentTokenHash).
 */
export interface LocalAgentActionRequestSummary {
  id: string;
  workspaceId: string;
  deviceId: string;
  repositoryId: string;
  allowlistId: string | null;
  approvedRoot: string | null;
  requestedByUserId: string;
  actionType: LocalActionType;
  targetPath: string;
  previewTitle: string;
  previewDetail: string;
  previewSha256: string;
  commandArgs: string[];
  writeContent: string | null;
  status: LocalActionStatus;
  consentedByUserId: string | null;
  consentedAt: string | null;
  expiresAt: string;
  executedAt: string | null;
  executionExitCode: number | null;
  executionSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Response returned after explicitly approving or denying a Local Agent action request.
 */
export interface DecideLocalActionResponse {
  action: LocalAgentActionRequestSummary;
  consentToken: string | null;
}

/**
 * Device-authenticated session snapshot returned to the Python Local Agent (401 when revoked/expired).
 */
export interface LocalDeviceSessionResponse {
  device: LocalDeviceSummary;
  allowlists: LocalDirectoryAllowlistSummary[];
  capabilities: LocalCapability[];
}

/**
 * Response returned to the Python Local Agent after verifying and consuming single-use consent.
 */
export interface VerifyLocalConsentResponse {
  approved: boolean;
  action: LocalAgentActionRequestSummary;
}

/**
 * Listed Local Agent devices for a workspace.
 */
export interface ListLocalDevicesResponse {
  items: LocalDeviceSummary[];
  total: number;
}

/**
 * Listed directory allowlist entries for a Local Agent device.
 */
export interface ListLocalAllowlistResponse {
  items: LocalDirectoryAllowlistSummary[];
  total: number;
}

/**
 * Listed Local Agent action requests for a workspace.
 */
export interface ListLocalActionsResponse {
  items: LocalAgentActionRequestSummary[];
  total: number;
}

/**
 * Isolated-by-default VM networking modes for P2 Virtual Lab (BRIDGED requires separate explicit confirmation).
 */
export type VirtualLabNetworkMode = 'NAT' | 'HOST_ONLY' | 'INTERNAL' | 'BRIDGED';

/**
 * Safe default networking modes allowed during VM plan creation (excludes BRIDGED).
 */
export type VirtualLabSafeNetworkMode = 'NAT' | 'HOST_ONLY' | 'INTERNAL';

/**
 * Lifecycle status of a Virtual Lab VM plan.
 */
export type VirtualLabVmStatus =
  'DRAFT' | 'PROVISIONING' | 'READY' | 'RUNNING' | 'STOPPED' | 'ERROR' | 'DELETED';

/**
 * Supported Virtual Lab VM management actions executed via Python Local Agent after explicit human consent.
 */
export type VirtualLabActionType =
  'CREATE_VM' | 'CREATE_SNAPSHOT' | 'MODIFY_VM' | 'START_VM' | 'STOP_VM' | 'DELETE_VM';

/**
 * Consent and execution lifecycle status of a Virtual Lab VM action request.
 */
export type VirtualLabActionStatus =
  'PENDING_CONSENT' | 'APPROVED' | 'DENIED' | 'EXECUTED' | 'FAILED' | 'EXPIRED';

/**
 * Public summary of a workspace-scoped Virtual Lab VM plan.
 */
export interface VirtualLabVmPlanSummary {
  id: string;
  workspaceId: string;
  createdByUserId: string;
  name: string;
  vmName: string;
  guestOs: string;
  cpuCount: number;
  memoryMb: number;
  diskGb: number;
  networkMode: VirtualLabNetworkMode;
  status: VirtualLabVmStatus;
  bridgedWarningAccepted: boolean;
  bridgedConfirmedByUserId: string | null;
  bridgedConfirmedAt: string | null;
  lastHypervisorCheckAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Public summary of a recorded Virtual Lab VM snapshot.
 */
export interface VirtualLabSnapshotSummary {
  id: string;
  workspaceId: string;
  planId: string;
  snapshotName: string;
  description: string | null;
  createdByUserId: string;
  actionRequestId: string | null;
  createdAt: string;
}

/**
 * Public summary of a Virtual Lab VM action consent request (never exposes consentTokenHash).
 */
export interface VirtualLabActionRequestSummary {
  id: string;
  workspaceId: string;
  planId: string;
  deviceId: string;
  requestedByUserId: string;
  actionType: VirtualLabActionType;
  status: VirtualLabActionStatus;
  commandArgs: string[];
  previewText: string;
  previewSha256: string;
  consentExpiresAt: string | null;
  decidedByUserId: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  executedAt: string | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  errorMessage: string | null;
  snapshotId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Detailed Virtual Lab VM plan view combining plan metadata, snapshots, and action history.
 */
export interface VirtualLabVmPlanDetail {
  plan: VirtualLabVmPlanSummary;
  snapshots: VirtualLabSnapshotSummary[];
  actions: VirtualLabActionRequestSummary[];
}

/**
 * Listed Virtual Lab VM plans for a workspace.
 */
export interface ListVirtualLabPlansResponse {
  items: VirtualLabVmPlanSummary[];
  total: number;
}

/**
 * Listed snapshots for a Virtual Lab VM plan.
 */
export interface ListVirtualLabSnapshotsResponse {
  items: VirtualLabSnapshotSummary[];
  total: number;
}

/**
 * Listed Virtual Lab VM action requests for a workspace.
 */
export interface ListVirtualLabActionsResponse {
  items: VirtualLabActionRequestSummary[];
  total: number;
}

/**
 * Response returned after explicitly approving or denying a Virtual Lab VM action request.
 */
export interface DecideVirtualLabActionResponse {
  action: VirtualLabActionRequestSummary;
  consentToken: string | null;
}

/**
 * Response returned to the Python Local Agent after verifying and consuming single-use Virtual Lab consent.
 */
export interface VerifyVirtualLabConsentResponse {
  approved: boolean;
  action: VirtualLabActionRequestSummary;
  plan: VirtualLabVmPlanSummary;
  snapshotCount: number;
}

/**
 * Canonical payload serialized to compute previewSha256 across NestJS API and Python Local Agent.
 */
export interface VirtualLabPreviewHashInput {
  actionType: VirtualLabActionType;
  planId: string;
  vmName: string;
  networkMode: VirtualLabNetworkMode;
  commandArgs: string[];
}

/**
 * Official Kali Linux reference link returned by Virtual Lab guidance (never hardcodes ISO checksums).
 */
export interface KaliOfficialLink {
  label: string;
  url: string;
  purpose: string;
}

/**
 * Official Kali Linux download and checksum/GPG verification guidance.
 */
export interface KaliOfficialGuidanceResponse {
  officialLinks: KaliOfficialLink[];
  checksumVerificationSteps: string[];
  gpgSignatureVerificationSteps: string[];
  securityNotice: string;
}

/**
 * Read-only hypervisor presence details reported by the Python Local Agent.
 */
export interface VirtualLabHypervisorInfo {
  virtualBoxAvailable: boolean;
  vboxManagePath: string | null;
  vboxManageVersion: string | null;
  hyperVAvailable: boolean | null;
  hyperVStatus: string | null;
}

/**
 * Read-only host resource inspection payload returned by the Python Local Agent.
 */
export interface VirtualLabHostResourcesResponse {
  platform: string;
  cpuCores: number;
  totalMemoryMb: number;
  availableMemoryMb: number;
  freeDiskGb: number;
  totalDiskGb: number;
  hypervisor: VirtualLabHypervisorInfo;
  warnings: string[];
  checkedAt: string;
}

/**
 * Read-only SHA-256 checksum comparison result returned by the Python Local Agent.
 */
export interface VirtualLabSha256VerifyResponse {
  filePath: string;
  sizeBytes: number;
  actualSha256: string;
  expectedSha256: string;
  matches: boolean;
}

/**
 * Resource target kind for threaded workspace collaboration comments (P2-M11).
 */
export type CollaborationCommentTargetType = 'bug_report' | 'patch_proposal';

/**
 * Notification categories persisted and broadcast inside a workspace (P2-M11).
 */
export type WorkspaceNotificationType =
  'comment_mention' | 'comment_reply' | 'bug_status_changed' | 'patch_status_changed';

/**
 * Online member presence entry scoped to a single workspace.
 */
export interface PresenceEntry {
  userId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  status: 'online';
  activeTargetType?: CollaborationCommentTargetType | null;
  activeTargetId?: string | null;
  lastSeenAt: string;
}

/**
 * Secret-redacted threaded collaboration comment attached to a bug report or patch proposal.
 */
export interface CollaborationCommentSummary {
  id: string;
  workspaceId: string;
  targetType: CollaborationCommentTargetType;
  bugReportId: string | null;
  patchProposalId: string | null;
  parentCommentId: string | null;
  author: {
    userId: string;
    displayName: string;
    email: string;
  };
  body: string;
  mentionedUserIds: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Workspace-scoped user notification summary for mentions, replies, and bug/patch status updates.
 */
export interface WorkspaceNotificationSummary {
  id: string;
  workspaceId: string;
  recipientUserId: string;
  actorUserId: string | null;
  type: WorkspaceNotificationType;
  title: string;
  body: string;
  resourceType: CollaborationCommentTargetType;
  resourceId: string;
  commentId: string | null;
  readAt: string | null;
  createdAt: string;
}

/**
 * Listed workspace presence entries.
 */
export interface ListPresenceResponse {
  items: PresenceEntry[];
  total: number;
}

/**
 * Listed collaboration comments for a bug report or patch proposal.
 */
export interface ListCommentsResponse {
  items: CollaborationCommentSummary[];
  total: number;
}

/**
 * Listed workspace notifications for the authenticated member.
 */
export interface ListNotificationsResponse {
  items: WorkspaceNotificationSummary[];
  total: number;
  unreadCount: number;
}

/**
 * Outcome returned when marking workspace notifications as read.
 */
export interface MarkNotificationsReadResponse {
  updatedCount: number;
  unreadCount: number;
}

/**
 * Redacted realtime job status update emitted to workspace Socket.IO rooms.
 */
export interface RealtimeJobStatusEvent {
  workspaceId: string;
  jobId: string;
  jobType: JobType;
  status: JobStatus;
  repositoryId: string | null;
  bugReportId: string | null;
  attempts: number;
  maxAttempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

/**
 * Redacted realtime bug report status update emitted to workspace and bug rooms.
 */
export interface RealtimeBugStatusEvent {
  workspaceId: string;
  bugReportId: string;
  status: BugReportStatus;
  severity: BugSeverity;
  insufficientContext: boolean;
  updatedAt: string;
}

/**
 * Redacted realtime patch proposal status update emitted to workspace, bug, and patch rooms.
 */
export interface RealtimePatchStatusEvent {
  workspaceId: string;
  bugReportId: string;
  patchId: string;
  status: PatchProposalStatus;
  updatedAt: string;
}

/**
 * Sequential stage identifiers for the P2-M12 multi-agent bug analysis pipeline.
 */
export type MultiAgentStageName = 'planner' | 'retriever' | 'analyst' | 'reviewer';

/**
 * Outcome status recorded for each multi-agent stage trace.
 */
export type MultiAgentStageStatus = 'completed' | 'skipped' | 'failed' | 'downgraded';

/**
 * Environment-configurable budget and timeout bounds for multi-agent bug analysis.
 */
export interface AiMultiAgentBudgetConfig {
  maxStages: number;
  maxTokens: number;
  stageTimeoutMs: number;
}

/**
 * Structured output produced by Stage 1 (planner).
 */
export interface PlannerOutput {
  focusAreas: string[];
  searchQueries: string[];
  candidateFilePaths: string[];
  targetSymbols: string[];
  rationale: string;
}

/**
 * Structured output summary produced by Stage 2 (retriever; GITHUB_CODE only).
 */
export interface RetrieverOutput {
  authorizedRepoCount: number;
  retrievedChunkCount: number;
  sources: Array<'lexical' | 'semantic' | 'structural'>;
  staleContextWarning: string | null;
  chunkCitationsPreview: CodeCitation[];
}

/**
 * Structured output produced by Stage 4 (reviewer).
 */
export interface ReviewerOutput {
  approvedForPresentation: boolean;
  downgradedToInsufficientContext: boolean;
  validCitationCount: number;
  rejectedCitationCount: number;
  downgradedHypothesisRanks: number[];
  patchRejectedReason: string | null;
  reviewNotes: string[];
}

/**
 * Persisted redacted stage trace summary for a single multi-agent pipeline stage.
 */
export interface BugAnalysisStageTraceSummary {
  id: string;
  workspaceId: string;
  bugReportId: string;
  indexingJobId: string | null;
  runId: string;
  stageOrder: number;
  stageName: MultiAgentStageName;
  status: MultiAgentStageStatus;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  inputSummary: Record<string, unknown>;
  outputSummary: Record<string, unknown>;
  validationWarnings: string[];
  createdAt: string;
}

/**
 * Response listing ordered multi-agent stage traces for a bug report.
 */
export interface ListBugReportTracesResponse {
  items: BugAnalysisStageTraceSummary[];
  total: number;
}
