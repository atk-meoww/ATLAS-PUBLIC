import { describe, expect, it } from 'vitest';
import {
  completeGithubOAuthSchema,
  disconnectGithubSchema,
  githubInstallationSummarySchema,
  githubOAuthStartResponseSchema,
  githubRepositorySummarySchema,
  githubStatusResponseSchema,
  linkGithubInstallationSchema,
  listGithubRepositoriesQuerySchema,
  paginatedGithubRepositoriesResponseSchema,
  repositorySyncPolicySummarySchema,
  startGithubOAuthSchema,
  syncPolicyModeSchema,
  updateRepositorySelectionSchema,
  updateRepositorySyncPolicySchema,
  webhookProcessResultSchema,
} from './index';

describe('github contracts', () => {
  it('validates syncPolicyModeSchema', () => {
    expect(syncPolicyModeSchema.parse('manual')).toBe('manual');
    expect(syncPolicyModeSchema.parse('webhook')).toBe('webhook');
    expect(syncPolicyModeSchema.parse('scheduled')).toBe('scheduled');
    expect(() => syncPolicyModeSchema.parse('auto')).toThrow();
  });

  it('validates OAuth start and callback payloads', () => {
    expect(startGithubOAuthSchema.parse({})).toEqual({});
    expect(
      startGithubOAuthSchema.parse({
        redirectUri: '  http://localhost:3000/workspaces/ws_1/github  ',
      }),
    ).toEqual({
      redirectUri: 'http://localhost:3000/workspaces/ws_1/github',
    });
    expect(() => startGithubOAuthSchema.parse({ redirectUri: 'not-a-url' })).toThrow();

    expect(
      completeGithubOAuthSchema.parse({
        code: '  gh_code_123  ',
        state: '  signed.state  ',
      }),
    ).toEqual({
      code: 'gh_code_123',
      state: 'signed.state',
    });
    expect(() => completeGithubOAuthSchema.parse({ code: '', state: 's' })).toThrow();
    expect(() => completeGithubOAuthSchema.parse({ code: 'c', state: '   ' })).toThrow();
  });

  it('requires numeric installationId when linking a GitHub App installation', () => {
    expect(linkGithubInstallationSchema.parse({ installationId: ' 12345678 ' })).toEqual({
      installationId: '12345678',
    });
    expect(() => linkGithubInstallationSchema.parse({ installationId: 'abc123' })).toThrow();
    expect(() => linkGithubInstallationSchema.parse({ installationId: '' })).toThrow();
  });

  it('validates listGithubRepositoriesQuerySchema defaults, coercion, and bounds', () => {
    expect(listGithubRepositoriesQuerySchema.parse({})).toEqual({
      page: 1,
      perPage: 30,
    });

    expect(
      listGithubRepositoriesQuerySchema.parse({
        page: '2',
        perPage: '50',
        selectedOnly: 'true',
        refresh: 'false',
        search: '  atlas  ',
        installationId: 'inst_1',
      }),
    ).toEqual({
      page: 2,
      perPage: 50,
      selectedOnly: true,
      refresh: false,
      search: 'atlas',
      installationId: 'inst_1',
    });

    expect(() => listGithubRepositoriesQuerySchema.parse({ page: 0 })).toThrow();
    expect(() => listGithubRepositoriesQuerySchema.parse({ perPage: 101 })).toThrow();
    expect(() => listGithubRepositoriesQuerySchema.parse({ search: 'x'.repeat(101) })).toThrow();
    expect(() => listGithubRepositoriesQuerySchema.parse({ selectedOnly: 'maybe' })).toThrow();
  });

  it('validates selection, sync policy, and disconnect schemas', () => {
    expect(updateRepositorySelectionSchema.parse({ selected: true })).toEqual({ selected: true });
    expect(updateRepositorySelectionSchema.parse({ selected: false })).toEqual({ selected: false });
    expect(() => updateRepositorySelectionSchema.parse({ selected: 'true' })).toThrow();

    expect(
      updateRepositorySyncPolicySchema.parse({
        mode: 'scheduled',
        scheduleCron: ' 0 * * * * ',
      }),
    ).toEqual({
      mode: 'scheduled',
      scheduleCron: '0 * * * *',
    });
    expect(updateRepositorySyncPolicySchema.parse({ mode: 'manual', scheduleCron: null })).toEqual({
      mode: 'manual',
      scheduleCron: null,
    });

    expect(disconnectGithubSchema.parse({})).toEqual({});
    expect(disconnectGithubSchema.parse({ installationId: 'inst_123' })).toEqual({
      installationId: 'inst_123',
    });
  });

  it('validates GitHub response schemas', () => {
    const now = '2026-12-18T00:00:00.000Z';

    const installation = githubInstallationSummarySchema.parse({
      id: 'inst_db_1',
      workspaceId: 'ws_1',
      integrationId: 'int_1',
      installationId: '998877',
      accountLogin: 'acme-org',
      accountType: 'Organization',
      targetId: '42',
      permissions: { contents: 'read', metadata: 'read' },
      status: 'ACTIVE',
      suspendedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const repo = githubRepositorySummarySchema.parse({
      id: 'repo_1',
      workspaceId: 'ws_1',
      installationId: installation.id,
      githubRepoId: '555666',
      owner: 'acme-org',
      name: 'atlas',
      fullName: 'acme-org/atlas',
      defaultBranch: 'main',
      isPrivate: true,
      selected: false,
      syncPolicyMode: 'manual',
      scheduleCron: null,
      autoSyncOnWebhook: false,
      selectedByUserId: null,
      selectedAt: null,
      deselectedAt: null,
      retentionDeleteAfter: null,
      lastKnownCommitSha: null,
      lastIndexedCommitSha: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(
      paginatedGithubRepositoriesResponseSchema.parse({
        items: [repo],
        page: 1,
        perPage: 30,
        total: 1,
        totalPages: 1,
      }).items,
    ).toHaveLength(1);

    expect(
      repositorySyncPolicySummarySchema.parse({
        id: 'pol_1',
        workspaceId: 'ws_1',
        repositoryId: repo.id,
        mode: 'webhook',
        scheduleCron: null,
        autoSyncOnWebhook: true,
        updatedByUserId: 'usr_1',
        createdAt: now,
        updatedAt: now,
      }).autoSyncOnWebhook,
    ).toBe(true);

    expect(
      githubOAuthStartResponseSchema.parse({
        authorizeUrl: 'https://github.com/login/oauth/authorize?client_id=abc',
        state: 'signed.state',
        expiresAt: now,
      }).state,
    ).toBe('signed.state');

    expect(
      githubStatusResponseSchema.parse({
        connected: true,
        integration: {
          id: 'int_1',
          workspaceId: 'ws_1',
          provider: 'GITHUB',
          providerAccountId: '1001',
          providerLogin: 'octocat',
          status: 'ACTIVE',
          scopes: ['read:user'],
          connectedByUserId: 'usr_1',
          disconnectedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        installations: [installation],
        selectedRepositoryCount: 0,
        totalRepositoryCount: 1,
      }).connected,
    ).toBe(true);

    expect(
      webhookProcessResultSchema.parse({
        deliveryId: 'deliv_1',
        eventType: 'push',
        status: 'ignored',
        reason: 'No selected workspace repositories with webhook sync policy matched',
        affectedWorkspaces: 0,
      }).status,
    ).toBe('ignored');
  });
});
