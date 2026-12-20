import type { PrismaClient } from '@prisma/client';

/**
 * Authoritative list of all 29 Prisma models strictly scoped by required `workspaceId`.
 * Shared single source of truth with API/Worker static AST query guard tests.
 */
export const TENANT_SCOPED_MODELS = [
  'WorkspaceMember',
  'Project',
  'Integration',
  'GithubInstallation',
  'GithubRepository',
  'RepositorySyncPolicy',
  'SyncRun',
  'IndexingJob',
  'CodeFile',
  'CodeChunk',
  'Conversation',
  'Message',
  'BugReport',
  'BugFinding',
  'PatchProposal',
  'DriveItem',
  'DriveDocumentChunk',
  'HandoffBundle',
  'HandoffImportReview',
  'LocalDevice',
  'LocalAgentPairing',
  'LocalDirectoryAllowlist',
  'LocalAgentActionRequest',
  'VirtualLabVmPlan',
  'VirtualLabSnapshot',
  'VirtualLabActionRequest',
  'CollaborationComment',
  'WorkspaceNotification',
  'BugAnalysisStageTrace',
] as const;

/**
 * Global or hybrid models (`AuditLog` has nullable `workspaceId` for pre-auth/global events).
 */
export const NON_TENANT_OR_HYBRID_MODELS = [
  'User',
  'Session',
  'Workspace',
  'WebhookDelivery',
  'AuditLog',
] as const;

export const ALL_PRISMA_MODELS = [...TENANT_SCOPED_MODELS, ...NON_TENANT_OR_HYBRID_MODELS] as const;

export type TenantScopedModelName = (typeof TENANT_SCOPED_MODELS)[number];
export type NonTenantOrHybridModelName = (typeof NON_TENANT_OR_HYBRID_MODELS)[number];
export type PrismaModelName = (typeof ALL_PRISMA_MODELS)[number];

const TENANT_SCOPED_MODEL_SET = new Set<string>(TENANT_SCOPED_MODELS);

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantScopeError';
  }
}

/**
 * Normalizes Prisma `Json` string-array columns (`@default("[]")`) into `string[]`.
 */
export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasWorkspaceIdFilterValue(value: unknown): boolean {
  if (isNonEmptyString(value)) {
    return true;
  }
  if (!isRecord(value)) {
    return false;
  }
  if (isNonEmptyString(value.equals)) {
    return true;
  }
  if (Array.isArray(value.in) && value.in.length > 0 && value.in.every(isNonEmptyString)) {
    return true;
  }
  return false;
}

function hasWorkspaceScopeInWhere(where: unknown): boolean {
  if (!isRecord(where)) {
    return false;
  }

  if (hasWorkspaceIdFilterValue(where.workspaceId)) {
    return true;
  }

  for (const [key, val] of Object.entries(where)) {
    if (key.startsWith('workspaceId_') && isRecord(val) && isNonEmptyString(val.workspaceId)) {
      return true;
    }
  }

  if (Array.isArray(where.AND)) {
    if (where.AND.some((clause) => hasWorkspaceScopeInWhere(clause))) {
      return true;
    }
  } else if (isRecord(where.AND) && hasWorkspaceScopeInWhere(where.AND)) {
    return true;
  }

  return false;
}

function hasWorkspaceScopeInCreateData(data: unknown): boolean {
  if (Array.isArray(data)) {
    return data.length > 0 && data.every((item) => hasWorkspaceScopeInCreateData(item));
  }
  if (!isRecord(data)) {
    return false;
  }
  if (isNonEmptyString(data.workspaceId)) {
    return true;
  }
  if (
    isRecord(data.workspace) &&
    isRecord(data.workspace.connect) &&
    isNonEmptyString(data.workspace.connect.id)
  ) {
    return true;
  }
  return false;
}

const CREATE_OPERATIONS = new Set(['create', 'createMany', 'createManyAndReturn']);
const WHERE_SCOPED_OPERATIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
  'count',
  'aggregate',
  'groupBy',
]);

export function assertWorkspaceWhere(model: string, operation: string, args: unknown): void {
  if (!TENANT_SCOPED_MODEL_SET.has(model)) {
    return;
  }

  const recordArgs = isRecord(args) ? args : {};

  if (CREATE_OPERATIONS.has(operation)) {
    if (!hasWorkspaceScopeInCreateData(recordArgs.data)) {
      throw new TenantScopeError(
        `Refusing un-scoped ${model}.${operation} mutation without workspaceId`,
      );
    }
    return;
  }

  if (operation === 'upsert') {
    if (
      !hasWorkspaceScopeInWhere(recordArgs.where) ||
      !hasWorkspaceScopeInCreateData(recordArgs.create)
    ) {
      throw new TenantScopeError(
        `Refusing un-scoped ${model}.${operation} query without workspaceId`,
      );
    }
    return;
  }

  if (WHERE_SCOPED_OPERATIONS.has(operation)) {
    if (!hasWorkspaceScopeInWhere(recordArgs.where)) {
      throw new TenantScopeError(
        `Refusing un-scoped ${model}.${operation} query without workspaceId`,
      );
    }
    return;
  }

  if (!hasWorkspaceScopeInWhere(recordArgs.where)) {
    throw new TenantScopeError(
      `Refusing un-scoped ${model}.${operation} operation without workspaceId`,
    );
  }
}

export function createTenantScopedPrismaClient<T extends PrismaClient>(client: T): T {
  const extended = client.$extends({
    name: 'atlas-tenant-scope-guard',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (model && TENANT_SCOPED_MODEL_SET.has(model)) {
            assertWorkspaceWhere(model, operation, args);
          }
          return query(args);
        },
      },
    },
  });

  return extended as unknown as T;
}
