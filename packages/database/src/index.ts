import type { DependencyHealth } from '@atlas/shared-types';

export {
  BugReportStatus,
  BugSeverity,
  CollaborationCommentTargetType,
  DriveItemKind,
  DriveSyncStatus,
  GithubInstallationStatus,
  HandoffBundleStatus,
  IntegrationProvider,
  IntegrationStatus,
  JobStatus,
  JobType,
  LocalActionStatus,
  LocalActionType,
  LocalDeviceStatus,
  MessageRole,
  MultiAgentStageName,
  MultiAgentStageStatus,
  PatchProposalStatus,
  PatchVerificationStatus,
  PrismaClient,
  SourceType,
  SyncPolicyMode,
  SyncTrigger,
  VirtualLabActionStatus,
  VirtualLabActionType,
  VirtualLabNetworkMode,
  VirtualLabVmStatus,
  WorkspaceNotificationType,
  WorkspaceRole,
} from '@prisma/client';
export type {
  AuditLog,
  BugAnalysisStageTrace,
  BugFinding,
  BugReport,
  CodeChunk,
  CodeFile,
  CollaborationComment,
  Conversation,
  DriveDocumentChunk,
  DriveItem,
  GithubInstallation,
  GithubRepository,
  HandoffBundle,
  HandoffImportReview,
  IndexingJob,
  Integration,
  LocalAgentActionRequest,
  LocalAgentPairing,
  LocalDevice,
  LocalDirectoryAllowlist,
  Message,
  PatchProposal,
  Prisma,
  Project,
  RepositorySyncPolicy,
  Session,
  SyncRun,
  User,
  VirtualLabActionRequest,
  VirtualLabSnapshot,
  VirtualLabVmPlan,
  WebhookDelivery,
  Workspace,
  WorkspaceMember,
  WorkspaceNotification,
} from '@prisma/client';

export {
  DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS,
  DEFAULT_INTERACTIVE_TX_TIMEOUT_MS,
  DEFAULT_SQLITE_CONNECTION_LIMIT,
  DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS,
  applySqlitePoolParams,
  configureSqliteClient,
  createPrismaClient,
  initializeSqliteDatabase,
  isInMemorySqliteUrl,
  isSqliteBusyError,
  resolveSqliteDatabaseUrl,
  withSqliteBusyRetry,
  type SqliteBusyRetryOptions,
  type SqliteClientOptions,
  type SqliteConfigureOptions,
  type SqlitePragmaClient,
} from './sqlite-pragmas';

export {
  ALL_PRISMA_MODELS,
  NON_TENANT_OR_HYBRID_MODELS,
  TENANT_SCOPED_MODELS,
  TenantScopeError,
  assertWorkspaceWhere,
  createTenantScopedPrismaClient,
  normalizeStringArray,
  type NonTenantOrHybridModelName,
  type PrismaModelName,
  type TenantScopedModelName,
} from './tenant-guard';

export { computeCosineSimilarity, decodeFloat32Vector, encodeFloat32Vector } from './vector';

export interface DatabaseHealthClient {
  $queryRawUnsafe: (query: string) => Promise<unknown>;
}

/**
 * Performs a lightweight SQLite readiness check without leaking connection paths or secrets.
 */
export async function checkDatabaseHealth(
  client: DatabaseHealthClient,
  timeoutMs = 1500,
): Promise<DependencyHealth> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      client.$queryRawUnsafe('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Database health check timed out'));
        }, timeoutMs);
      }),
    ]);

    return {
      status: 'ok',
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      status: 'error',
      latencyMs: Date.now() - startedAt,
      message:
        error instanceof Error && error.message.includes('timed out')
          ? 'Database health check timed out'
          : 'Database connection failed',
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
