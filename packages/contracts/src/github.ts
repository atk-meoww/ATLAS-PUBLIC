import { z } from 'zod';
import type {
  GithubInstallationStatus,
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  GithubStatusResponse,
  IntegrationProvider,
  IntegrationStatus,
  PaginatedResponse,
  RepositorySyncPolicySummary,
  SyncPolicyMode,
  WebhookProcessResult,
} from '@atlas/shared-types';

const optionalQueryBooleanSchema = z.preprocess((value) => {
  if (value === '' || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
  }
  return value;
}, z.boolean().optional());

const queryIntWithDefault = (min: number, max: number | undefined, defaultValue: number) => {
  const base =
    max !== undefined
      ? z.coerce.number().int().min(min).max(max)
      : z.coerce.number().int().min(min);
  return z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    base.default(defaultValue),
  );
};

export const integrationProviderSchema: z.ZodType<IntegrationProvider> = z.enum([
  'GITHUB',
  'GOOGLE_DRIVE',
]);

export const integrationStatusSchema: z.ZodType<IntegrationStatus> = z.enum([
  'ACTIVE',
  'DISCONNECTED',
  'REVOKED',
  'ERROR',
]);

export const githubInstallationStatusSchema: z.ZodType<GithubInstallationStatus> = z.enum([
  'ACTIVE',
  'SUSPENDED',
  'REVOKED',
  'DISCONNECTED',
]);

/**
 * Repository synchronization policies; new repositories default to 'manual'.
 */
export const syncPolicyModeSchema: z.ZodType<SyncPolicyMode> = z.enum([
  'manual',
  'webhook',
  'scheduled',
]);

/**
 * Request schema for starting GitHub OAuth authorization inside a workspace.
 */
export const startGithubOAuthSchema = z.object({
  redirectUri: z.string().trim().url().max(2048).optional(),
});

/**
 * Request schema for completing the GitHub OAuth callback exchange.
 */
export const completeGithubOAuthSchema = z.object({
  code: z.string().trim().min(1).max(512),
  state: z.string().trim().min(1).max(2048),
  redirectUri: z.string().trim().url().max(2048).optional(),
});

/**
 * Request schema for linking an authorized GitHub App installation to a workspace.
 */
export const linkGithubInstallationSchema = z.object({
  installationId: z
    .string()
    .trim()
    .regex(/^\d+$/, { message: 'installationId must be a numeric GitHub installation ID' }),
});

/**
 * Query parameter schema for listing cataloged GitHub repositories in a workspace.
 */
export const listGithubRepositoriesQuerySchema = z.object({
  page: queryIntWithDefault(1, undefined, 1),
  perPage: queryIntWithDefault(1, 100, 30),
  selectedOnly: optionalQueryBooleanSchema,
  refresh: optionalQueryBooleanSchema,
  search: z.string().trim().max(100).optional(),
  installationId: z.string().trim().min(1).max(128).optional(),
});

/**
 * Request schema for explicitly opting a repository in or out of ATLAS indexing.
 */
export const updateRepositorySelectionSchema = z.object({
  selected: z.boolean(),
});

/**
 * Request schema for updating a repository's synchronization policy.
 */
export const updateRepositorySyncPolicySchema = z.object({
  mode: syncPolicyModeSchema,
  scheduleCron: z.string().trim().max(100).nullable().optional(),
});

/**
 * Request schema for disconnecting a workspace's GitHub integration or a single installation.
 */
export const disconnectGithubSchema = z.object({
  installationId: z.string().trim().min(1).max(128).optional(),
});

export const githubIntegrationSummarySchema: z.ZodType<GithubIntegrationSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: z.literal('GITHUB'),
  providerAccountId: z.string().min(1),
  providerLogin: z.string().min(1),
  status: integrationStatusSchema,
  scopes: z.array(z.string()),
  connectedByUserId: z.string().nullable(),
  disconnectedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const githubInstallationSummarySchema: z.ZodType<GithubInstallationSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  integrationId: z.string().min(1),
  installationId: z.string().min(1),
  accountLogin: z.string().min(1),
  accountType: z.string().min(1),
  targetId: z.string().min(1),
  permissions: z.record(z.unknown()),
  status: githubInstallationStatusSchema,
  suspendedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const githubRepositorySummarySchema: z.ZodType<GithubRepositorySummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  installationId: z.string().min(1),
  githubRepoId: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  fullName: z.string().min(1),
  defaultBranch: z.string().min(1),
  isPrivate: z.boolean(),
  selected: z.boolean(),
  syncPolicyMode: syncPolicyModeSchema,
  scheduleCron: z.string().nullable(),
  autoSyncOnWebhook: z.boolean(),
  selectedByUserId: z.string().nullable(),
  selectedAt: z.string().nullable(),
  deselectedAt: z.string().nullable(),
  retentionDeleteAfter: z.string().nullable(),
  lastKnownCommitSha: z.string().nullable(),
  lastIndexedCommitSha: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const repositorySyncPolicySummarySchema: z.ZodType<RepositorySyncPolicySummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  repositoryId: z.string().min(1),
  mode: syncPolicyModeSchema,
  scheduleCron: z.string().nullable(),
  autoSyncOnWebhook: z.boolean(),
  updatedByUserId: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export function createPaginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    page: z.number().int().min(1),
    perPage: z.number().int().min(1),
    total: z.number().int().min(0),
    totalPages: z.number().int().min(0),
  });
}

export const paginatedGithubRepositoriesResponseSchema: z.ZodType<
  PaginatedResponse<GithubRepositorySummary>
> = createPaginatedResponseSchema(githubRepositorySummarySchema);

export const githubOAuthStartResponseSchema: z.ZodType<GithubOAuthStartResponse> = z.object({
  authorizeUrl: z.string().url(),
  state: z.string().min(1),
  expiresAt: z.string().min(1),
});

export const githubStatusResponseSchema: z.ZodType<GithubStatusResponse> = z.object({
  connected: z.boolean(),
  integration: githubIntegrationSummarySchema.nullable(),
  installations: z.array(githubInstallationSummarySchema),
  selectedRepositoryCount: z.number().int().min(0),
  totalRepositoryCount: z.number().int().min(0),
});

export const webhookProcessResultSchema: z.ZodType<WebhookProcessResult> = z.object({
  deliveryId: z.string().min(1),
  eventType: z.string().min(1),
  status: z.enum(['processed', 'ignored']),
  reason: z.string().optional(),
  affectedWorkspaces: z.number().int().min(0),
});

export type StartGithubOAuthInput = z.input<typeof startGithubOAuthSchema>;
export type CompleteGithubOAuthInput = z.input<typeof completeGithubOAuthSchema>;
export type LinkGithubInstallationInput = z.input<typeof linkGithubInstallationSchema>;
export type ListGithubRepositoriesQuery = z.infer<typeof listGithubRepositoriesQuerySchema>;
export type UpdateRepositorySelectionInput = z.input<typeof updateRepositorySelectionSchema>;
export type UpdateRepositorySyncPolicyInput = z.input<typeof updateRepositorySyncPolicySchema>;
export type DisconnectGithubInput = z.input<typeof disconnectGithubSchema>;
