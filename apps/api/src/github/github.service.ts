import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  CompleteGithubOAuthInput,
  DisconnectGithubInput,
  LinkGithubInstallationInput,
  ListGithubRepositoriesQuery,
  StartGithubOAuthInput,
  UpdateRepositorySelectionInput,
  UpdateRepositorySyncPolicyInput,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  GithubInstallationSummary,
  GithubIntegrationSummary,
  GithubOAuthStartResponse,
  GithubRepositorySummary,
  GithubStatusResponse,
  PaginatedResponse,
  RepositorySyncPolicySummary,
  WebhookProcessResult,
  WorkspaceRole,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { TokenEncryptionService } from '../common/crypto/token-encryption.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import {
  GITHUB_CLIENT_PORT,
  type GithubClientPort,
  type GithubRemoteRepository,
} from './github-client.service';
import {
  GITHUB_REPOSITORY_PORT,
  toInstallationSummary,
  toIntegrationSummary,
  type GithubRepositoryPort,
} from './github.repository';

export const GITHUB_SYNC_LIFECYCLE_HOOK = Symbol('GITHUB_SYNC_LIFECYCLE_HOOK');

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_OAUTH_STATE_PURPOSE = 'github_oauth_state';
const GITHUB_NULL_SHA = '0000000000000000000000000000000000000000';
const GITHUB_SHA_REGEX = /^[0-9a-f]{40}$/i;

export interface WebhookPushEligibleEvent {
  workspaceId: string;
  repositoryId: string;
  installationRecordId: string;
  installationExternalId: string;
  githubRepoId: string;
  fullName: string;
  branch: string;
  commitSha: string;
}

/**
 * Phase 3 stub interface implemented by Phase 4 JobsService to halt/enqueue repository sync jobs.
 */
export interface GithubSyncLifecycleHook {
  onRepositoryDeselected(workspaceId: string, repositoryId: string): Promise<void>;
  onIntegrationDisconnected(workspaceId: string, installationId?: string): Promise<void>;
  onWebhookPushEligible(event: WebhookPushEligibleEvent): Promise<void>;
}

/**
 * Phase 3 default no-op lifecycle hook before Phase 4 queue workers are wired.
 */
export class NoopGithubSyncLifecycleHook implements GithubSyncLifecycleHook {
  async onRepositoryDeselected(): Promise<void> {}
  async onIntegrationDisconnected(): Promise<void> {}
  async onWebhookPushEligible(): Promise<void> {}
}

export interface HandleWebhookInput {
  rawBody: Buffer | undefined;
  signature256: string | undefined;
  deliveryId: string | undefined;
  eventType: string | undefined;
}

interface SignedOAuthStatePayload {
  purpose: typeof GITHUB_OAUTH_STATE_PURPOSE;
  workspaceId: string;
  userId: string;
  nonce: string;
  exp: number;
}

function normalizeCorsOrigins(corsOrigin: string): URL[] {
  const origins: URL[] = [];
  for (const part of corsOrigin.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.push(parsed);
      }
    } catch {
    }
  }
  return origins;
}

function extractWebhookNumericId(rawId: unknown): string | null {
  if (typeof rawId === 'number') {
    return Number.isSafeInteger(rawId) && rawId >= 0 ? String(rawId) : null;
  }
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    return /^\d+$/.test(trimmed) ? trimmed : null;
  }
  return null;
}

function parseWebhookRepoItem(raw: Record<string, unknown>): GithubRemoteRepository | null {
  const numericId = extractWebhookNumericId(raw.id);
  if (!numericId) {
    return null;
  }
  const fullName = typeof raw.full_name === 'string' ? raw.full_name : '';
  const parts = fullName.split('/');
  const ownerObj = (raw.owner ?? {}) as Record<string, unknown>;
  const owner =
    typeof ownerObj.login === 'string' && ownerObj.login.length > 0
      ? ownerObj.login
      : (parts[0] ?? 'unknown');
  const name =
    typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : (parts[1] ?? 'unknown');

  return {
    id: numericId,
    owner,
    name,
    fullName: fullName || `${owner}/${name}`,
    defaultBranch:
      typeof raw.default_branch === 'string' && raw.default_branch.length > 0
        ? raw.default_branch
        : 'main',
    isPrivate: Boolean(raw.private),
  };
}

/**
 * Enforces GitHub App + OAuth authentication, workspace tenant isolation,
 * explicit repository selection defaults, disconnect cleanup, and webhook verification.
 */
@Injectable()
export class GithubService {
  constructor(
    @Inject(GITHUB_REPOSITORY_PORT) private readonly repository: GithubRepositoryPort,
    @Inject(GITHUB_CLIENT_PORT) private readonly githubClient: GithubClientPort,
    @Inject(TokenEncryptionService) private readonly tokenEncryption: TokenEncryptionService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Inject(GITHUB_SYNC_LIFECYCLE_HOOK)
    private readonly syncLifecycleHook: GithubSyncLifecycleHook,
    @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  private getOAuthStateSecret(): string {
    if (this.env.nodeEnv === 'production') {
      const prodSecret = this.env.githubStateSecret?.trim();
      if (!prodSecret) {
        throw new ServiceUnavailableException(
          'GitHub OAuth state signing secret is not configured for production',
        );
      }
      return prodSecret;
    }

    const secret =
      this.env.githubStateSecret ?? this.env.tokenEncryptionKey ?? this.env.sessionSecret;
    if (!secret) {
      throw new ServiceUnavailableException('GitHub OAuth state signing secret is not configured');
    }
    return secret;
  }

  private deriveOAuthStateKey(rawSecret: string, purpose: string): Buffer {
    return createHmac('sha256', rawSecret).update(`atlas:oauth-state:v1:${purpose}`).digest();
  }

  private computeRetentionDeleteAfter(now: Date): Date {
    const retentionMs = this.env.queueLimits.retentionDaysAfterDeselect * 24 * 60 * 60 * 1000;
    return new Date(now.getTime() + retentionMs);
  }

  private resolveAndValidateRedirectUri(
    workspaceId: string,
    requestedUri?: string,
  ): string | undefined {
    if (!requestedUri) {
      if (this.env.githubOauthCallbackUrl) {
        return this.env.githubOauthCallbackUrl;
      }
      const origins = normalizeCorsOrigins(this.env.corsOrigin);
      const primaryOrigin = origins[0];
      if (!primaryOrigin) {
        return undefined;
      }
      return `${primaryOrigin.origin}/workspaces/${encodeURIComponent(workspaceId)}/github`;
    }

    let parsed: URL;
    try {
      parsed = new URL(requestedUri);
    } catch {
      throw new BadRequestException('Invalid OAuth redirectUri');
    }

    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      throw new BadRequestException('Untrusted OAuth redirectUri');
    }

    if (this.env.githubOauthCallbackUrl) {
      const configured = new URL(this.env.githubOauthCallbackUrl);
      if (
        parsed.origin !== configured.origin ||
        parsed.pathname !== configured.pathname ||
        parsed.search !== '' ||
        parsed.hash !== '' ||
        parsed.href !== `${parsed.origin}${parsed.pathname}`
      ) {
        throw new BadRequestException('Untrusted OAuth redirectUri');
      }
      return parsed.toString();
    }

    const allowedOrigins = normalizeCorsOrigins(this.env.corsOrigin);
    const originMatched = allowedOrigins.some((allowed) => allowed.origin === parsed.origin);
    const expectedPathname = `/workspaces/${encodeURIComponent(workspaceId)}/github`;
    if (
      !originMatched ||
      parsed.pathname !== expectedPathname ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.href !== `${parsed.origin}${parsed.pathname}`
    ) {
      throw new BadRequestException('Untrusted OAuth redirectUri');
    }

    return parsed.toString();
  }

  private signOAuthState(workspaceId: string, userId: string): { state: string; expiresAt: Date } {
    const secret = this.getOAuthStateSecret();
    const domainKey = this.deriveOAuthStateKey(secret, GITHUB_OAUTH_STATE_PURPOSE);
    const exp = Date.now() + OAUTH_STATE_TTL_MS;
    const payload: SignedOAuthStatePayload = {
      purpose: GITHUB_OAUTH_STATE_PURPOSE,
      workspaceId,
      userId,
      nonce: randomBytes(16).toString('base64url'),
      exp,
    };
    const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signaturePart = createHmac('sha256', domainKey).update(payloadPart).digest('base64url');

    return {
      state: `${payloadPart}.${signaturePart}`,
      expiresAt: new Date(exp),
    };
  }

  private verifyOAuthState(state: string, workspaceId: string, userId: string): void {
    const secret = this.getOAuthStateSecret();
    const domainKey = this.deriveOAuthStateKey(secret, GITHUB_OAUTH_STATE_PURPOSE);
    const parts = state.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new BadRequestException('Invalid or expired GitHub OAuth state');
    }

    const [payloadPart, signaturePart] = parts;
    const expectedSig = createHmac('sha256', domainKey).update(payloadPart).digest();
    const actualSig = Buffer.from(signaturePart, 'base64url');

    if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
      throw new BadRequestException('Invalid or expired GitHub OAuth state');
    }

    let parsed: SignedOAuthStatePayload;
    try {
      parsed = JSON.parse(
        Buffer.from(payloadPart, 'base64url').toString('utf8'),
      ) as SignedOAuthStatePayload;
    } catch {
      throw new BadRequestException('Invalid or expired GitHub OAuth state');
    }

    if (
      parsed.purpose !== GITHUB_OAUTH_STATE_PURPOSE ||
      typeof parsed.workspaceId !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.workspaceId !== workspaceId ||
      parsed.userId !== userId ||
      parsed.exp <= Date.now()
    ) {
      throw new BadRequestException('Invalid or expired GitHub OAuth state');
    }
  }

  private async syncInstallationCatalog(
    workspaceId: string,
    installationRecordId: string,
    externalInstallationId: string,
  ): Promise<number> {
    const tokenRes = await this.githubClient.createInstallationAccessToken(externalInstallationId);
    const allRepos: GithubRemoteRepository[] = [];

    for (let page = 1; page <= 100; page += 1) {
      const result = await this.githubClient.listInstallationRepositories(
        tokenRes.token,
        page,
        100,
      );
      allRepos.push(...result.repositories);
      if (result.repositories.length < 100 || allRepos.length >= result.totalCount) {
        break;
      }
    }

    await this.repository.upsertCatalogRepositories({
      workspaceId,
      installationRecordId,
      repositories: allRepos,
    });

    return allRepos.length;
  }

  async getStatus(workspaceId: string): Promise<GithubStatusResponse> {
    const [latestIntegration, installations, repoCounts] = await Promise.all([
      this.repository.findLatestIntegration(workspaceId),
      this.repository.listInstallations(workspaceId),
      this.repository.countRepositories(workspaceId),
    ]);

    return {
      connected: latestIntegration?.status === 'ACTIVE',
      integration: latestIntegration ? toIntegrationSummary(latestIntegration) : null,
      installations: installations.map(toInstallationSummary),
      selectedRepositoryCount: repoCounts.selected,
      totalRepositoryCount: repoCounts.total,
    };
  }

  async startOAuth(
    workspaceId: string,
    actorUserId: string,
    input: StartGithubOAuthInput,
  ): Promise<GithubOAuthStartResponse> {
    const redirectUri = this.resolveAndValidateRedirectUri(workspaceId, input.redirectUri);
    if (!redirectUri) {
      throw new BadRequestException('OAuth redirectUri is required');
    }

    const { state, expiresAt } = this.signOAuthState(workspaceId, actorUserId);
    const authorizeUrl = this.githubClient.buildOAuthAuthorizeUrl(state, redirectUri);

    return {
      authorizeUrl,
      state,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async completeOAuthCallback(
    workspaceId: string,
    actorUserId: string,
    input: CompleteGithubOAuthInput,
  ): Promise<GithubIntegrationSummary> {
    const redirectUri = this.resolveAndValidateRedirectUri(workspaceId, input.redirectUri);

    this.verifyOAuthState(input.state, workspaceId, actorUserId);

    const tokenResponse = await this.githubClient.exchangeOAuthCode(input.code, redirectUri);
    const githubUser = await this.githubClient.getAuthenticatedUser(tokenResponse.accessToken);

    const encryptedAccess = this.tokenEncryption.encrypt(tokenResponse.accessToken, workspaceId);
    const encryptedRefresh = tokenResponse.refreshToken
      ? this.tokenEncryption.encrypt(tokenResponse.refreshToken, workspaceId)
      : null;

    const nowMs = Date.now();
    const tokenExpiresAt = tokenResponse.expiresIn
      ? new Date(nowMs + tokenResponse.expiresIn * 1000)
      : null;
    const refreshTokenExpiresAt = tokenResponse.refreshTokenExpiresIn
      ? new Date(nowMs + tokenResponse.refreshTokenExpiresIn * 1000)
      : null;

    const retentionDeleteAfter = this.computeRetentionDeleteAfter(new Date());
    const { integration, supersededIntegrations, supersededInstallationIds } =
      await this.repository.upsertGithubIntegration({
        workspaceId,
        providerAccountId: githubUser.id,
        providerLogin: githubUser.login,
        scopes: tokenResponse.scopes,
        encryptedAccessToken: encryptedAccess.ciphertext,
        encryptedRefreshToken: encryptedRefresh ? encryptedRefresh.ciphertext : null,
        keyVersion: encryptedAccess.keyVersion,
        tokenExpiresAt,
        refreshTokenExpiresAt,
        connectedByUserId: actorUserId,
        retentionDeleteAfter,
      });

    for (const oldInstId of supersededInstallationIds) {
      await this.syncLifecycleHook?.onIntegrationDisconnected(workspaceId, oldInstId);
    }
    for (const oldIntegration of supersededIntegrations) {
      await this.bestEffortRevokeOAuthToken(workspaceId, oldIntegration.encryptedAccessToken);
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'github.connected',
      resourceType: 'integration',
      resourceId: integration.id,
      metadata: {
        providerAccountId: integration.providerAccountId,
        providerLogin: integration.providerLogin,
        scopes: integration.scopes,
      },
    });

    return toIntegrationSummary(integration);
  }

  async linkInstallation(
    workspaceId: string,
    actorUserId: string,
    input: LinkGithubInstallationInput,
  ): Promise<GithubInstallationSummary> {
    const integration = await this.repository.findActiveIntegration(workspaceId);
    if (!integration || !integration.encryptedAccessToken) {
      throw new ConflictException(
        'An active GitHub connection is required before linking an installation',
      );
    }

    const userAccessToken = this.tokenEncryption.decrypt(
      integration.encryptedAccessToken,
      workspaceId,
    );

    const userInstallations = await this.githubClient.listUserInstallations(userAccessToken);
    const authorized = userInstallations.some(
      (item) => item.installationId === input.installationId,
    );
    if (!authorized) {
      throw new ForbiddenException(
        'Authenticated GitHub user does not have access to this GitHub App installation',
      );
    }

    const installationInfo = await this.githubClient.getInstallation(input.installationId);
    if (installationInfo.suspendedAt) {
      const installation = await this.repository.upsertInstallation({
        workspaceId,
        integrationId: integration.id,
        installationId: installationInfo.installationId,
        accountLogin: installationInfo.accountLogin,
        accountType: installationInfo.accountType,
        targetId: installationInfo.targetId,
        permissions: installationInfo.permissions,
        status: 'SUSPENDED',
        suspendedAt: new Date(installationInfo.suspendedAt),
        encryptedToken: null,
        tokenExpiresAt: null,
        keyVersion: null,
      });

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'github.installation.linked',
        resourceType: 'github_installation',
        resourceId: installation.id,
        metadata: {
          installationId: installation.installationId,
          accountLogin: installation.accountLogin,
          status: installation.status,
          catalogedRepositories: 0,
        },
      });

      return toInstallationSummary(installation);
    }

    const installToken = await this.githubClient.createInstallationAccessToken(
      input.installationId,
    );
    const encryptedInstallToken = this.tokenEncryption.encrypt(installToken.token, workspaceId);

    const installation = await this.repository.upsertInstallation({
      workspaceId,
      integrationId: integration.id,
      installationId: installationInfo.installationId,
      accountLogin: installationInfo.accountLogin,
      accountType: installationInfo.accountType,
      targetId: installationInfo.targetId,
      permissions: installationInfo.permissions,
      status: 'ACTIVE',
      suspendedAt: null,
      encryptedToken: encryptedInstallToken.ciphertext,
      tokenExpiresAt: new Date(installToken.expiresAt),
      keyVersion: encryptedInstallToken.keyVersion,
    });

    const allRepos: GithubRemoteRepository[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const repoPage = await this.githubClient.listInstallationRepositories(
        installToken.token,
        page,
        100,
      );
      allRepos.push(...repoPage.repositories);
      if (repoPage.repositories.length < 100 || allRepos.length >= repoPage.totalCount) {
        break;
      }
    }

    await this.repository.upsertCatalogRepositories({
      workspaceId,
      installationRecordId: installation.id,
      repositories: allRepos,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'github.installation.linked',
      resourceType: 'github_installation',
      resourceId: installation.id,
      metadata: {
        installationId: installation.installationId,
        accountLogin: installation.accountLogin,
        catalogedRepositories: allRepos.length,
      },
    });

    return toInstallationSummary(installation);
  }

  async listRepositories(
    workspaceId: string,
    callerRole: WorkspaceRole,
    query: ListGithubRepositoriesQuery,
  ): Promise<PaginatedResponse<GithubRepositorySummary>> {
    if (query.refresh) {
      if (callerRole === 'VIEWER') {
        throw new ForbiddenException('Viewers cannot refresh GitHub repository catalogs');
      }

      const [activeIntegration, installations] = await Promise.all([
        this.repository.findActiveIntegration(workspaceId),
        this.repository.listInstallations(workspaceId),
      ]);

      const activeInstallations = activeIntegration
        ? installations.filter((inst) => {
            if (inst.status !== 'ACTIVE' || inst.integrationId !== activeIntegration.id) {
              return false;
            }
            if (query.installationId) {
              return (
                inst.id === query.installationId || inst.installationId === query.installationId
              );
            }
            return true;
          })
        : [];

      for (const inst of activeInstallations) {
        await this.syncInstallationCatalog(workspaceId, inst.id, inst.installationId);
      }
    }

    return this.repository.listRepositories(workspaceId, query);
  }

  async updateRepositorySelection(
    workspaceId: string,
    repositoryId: string,
    actorUserId: string,
    input: UpdateRepositorySelectionInput,
  ): Promise<GithubRepositorySummary> {
    const context = await this.repository.findRepositoryWithContext(workspaceId, repositoryId);
    if (!context) {
      throw new NotFoundException('GitHub repository not found');
    }

    const now = new Date();

    if (input.selected) {
      if (context.integrationStatus !== 'ACTIVE' || context.installationStatus !== 'ACTIVE') {
        throw new ConflictException(
          'Cannot select repository because its GitHub installation or integration is not active',
        );
      }

      const updated = await this.repository.updateRepositorySelection({
        workspaceId,
        repositoryId,
        selected: true,
        actorUserId,
        now,
        retentionDeleteAfter: null,
      });

      if (!updated) {
        throw new NotFoundException('GitHub repository not found');
      }

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'github.repository.selected',
        resourceType: 'github_repository',
        resourceId: repositoryId,
        metadata: {
          fullName: updated.fullName,
          githubRepoId: updated.githubRepoId,
        },
      });

      return updated;
    }

    const retentionDeleteAfter = this.computeRetentionDeleteAfter(now);

    const updated = await this.repository.updateRepositorySelection({
      workspaceId,
      repositoryId,
      selected: false,
      actorUserId,
      now,
      retentionDeleteAfter,
    });

    if (!updated) {
      throw new NotFoundException('GitHub repository not found');
    }

    await this.syncLifecycleHook.onRepositoryDeselected(workspaceId, repositoryId);

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'github.repository.deselected',
      resourceType: 'github_repository',
      resourceId: repositoryId,
      metadata: {
        fullName: updated.fullName,
        githubRepoId: updated.githubRepoId,
        retentionDeleteAfter: retentionDeleteAfter.toISOString(),
      },
    });

    return updated;
  }

  async updateRepositorySyncPolicy(
    workspaceId: string,
    repositoryId: string,
    actorUserId: string,
    input: UpdateRepositorySyncPolicyInput,
  ): Promise<RepositorySyncPolicySummary> {
    const context = await this.repository.findRepositoryWithContext(workspaceId, repositoryId);
    if (!context) {
      throw new NotFoundException('GitHub repository not found');
    }

    const autoSyncOnWebhook = input.mode === 'webhook';
    const scheduleCron =
      input.mode === 'scheduled' ? (input.scheduleCron ?? context.repository.scheduleCron) : null;

    const updated = await this.repository.updateRepositorySyncPolicy({
      workspaceId,
      repositoryId,
      mode: input.mode,
      scheduleCron: scheduleCron ?? null,
      autoSyncOnWebhook,
      updatedByUserId: actorUserId,
    });

    if (!updated) {
      throw new NotFoundException('GitHub repository not found');
    }

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'github.repository.sync_policy_updated',
      resourceType: 'github_repository',
      resourceId: repositoryId,
      metadata: {
        mode: updated.mode,
        autoSyncOnWebhook: updated.autoSyncOnWebhook,
      },
    });

    return updated;
  }

  private async bestEffortRevokeOAuthToken(
    workspaceId: string,
    encryptedAccessToken: string | null,
  ): Promise<void> {
    if (!encryptedAccessToken) {
      return;
    }

    try {
      const plaintextToken = this.tokenEncryption.decrypt(encryptedAccessToken, workspaceId);
      await this.githubClient.revokeOAuthToken(plaintextToken);
    } catch (error) {
      this.logger?.warn(
        {
          workspaceId,
          errorMessage: error instanceof Error ? error.message : 'unknown error',
        },
        'Best-effort GitHub OAuth token revocation failed during disconnect',
      );
    }
  }

  async disconnect(
    workspaceId: string,
    actorUserId: string,
    input: DisconnectGithubInput,
  ): Promise<GithubStatusResponse> {
    const now = new Date();
    const retentionDeleteAfter = this.computeRetentionDeleteAfter(now);
    const activeIntegrations = await this.repository.findActiveIntegrations(workspaceId);

    if (input.installationId) {
      const installations = await this.repository.listInstallations(workspaceId);
      const target = installations.find(
        (inst) => inst.id === input.installationId || inst.installationId === input.installationId,
      );

      if (!target) {
        throw new NotFoundException('GitHub installation not found');
      }

      if (target.status !== 'REVOKED') {
        await this.repository.disconnectInstallation(workspaceId, target.id, retentionDeleteAfter);
      }
      await this.syncLifecycleHook?.onIntegrationDisconnected(workspaceId, target.id);

      const remaining = await this.repository.countRemainingActiveOrSuspendedInstallations(
        workspaceId,
        target.integrationId,
      );

      let integrationDisconnected = false;
      if (remaining === 0) {
        const matchingActiveIntegration = activeIntegrations.find(
          (integration) => integration.id === target.integrationId,
        );
        const tokenToRevoke = matchingActiveIntegration?.encryptedAccessToken ?? null;
        await this.repository.disconnectIntegration(
          workspaceId,
          target.integrationId,
          now,
          retentionDeleteAfter,
        );
        await this.bestEffortRevokeOAuthToken(workspaceId, tokenToRevoke);
        integrationDisconnected = true;
      }

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'github.disconnected',
        resourceType: 'github_installation',
        resourceId: target.id,
        metadata: {
          scope: 'installation',
          installationId: target.installationId,
          integrationDisconnected,
        },
      });

      return this.getStatus(workspaceId);
    }

    const tokensToRevoke = activeIntegrations.map(
      (integration) => integration.encryptedAccessToken,
    );
    const disconnectedInstallationIds =
      await this.repository.disconnectAllInstallationsForWorkspace(
        workspaceId,
        retentionDeleteAfter,
      );
    for (const integration of activeIntegrations) {
      await this.repository.disconnectIntegration(
        workspaceId,
        integration.id,
        now,
        retentionDeleteAfter,
      );
    }
    await this.syncLifecycleHook?.onIntegrationDisconnected(workspaceId);
    for (const encryptedAccessToken of tokensToRevoke) {
      await this.bestEffortRevokeOAuthToken(workspaceId, encryptedAccessToken);
    }

    const primaryIntegration = activeIntegrations[0];
    if (primaryIntegration || disconnectedInstallationIds.length > 0) {
      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'github.disconnected',
        resourceType: 'integration',
        resourceId: primaryIntegration?.id,
        metadata: {
          scope: 'full',
          ...(primaryIntegration
            ? { providerAccountId: primaryIntegration.providerAccountId }
            : {}),
          disconnectedIntegrationCount: activeIntegrations.length,
          disconnectedInstallationCount: disconnectedInstallationIds.length,
        },
      });
    }

    return this.getStatus(workspaceId);
  }

  private verifyWebhookSignature(rawBody: Buffer, signature256: string | undefined): void {
    const secret = this.env.githubWebhookSecret;
    if (!secret) {
      throw new ServiceUnavailableException('GITHUB_WEBHOOK_SECRET is not configured');
    }

    if (!signature256 || !signature256.startsWith('sha256=')) {
      throw new UnauthorizedException('Invalid GitHub webhook signature');
    }

    const providedHex = signature256.slice('sha256='.length);
    if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) {
      throw new UnauthorizedException('Invalid GitHub webhook signature');
    }

    const expectedDigest = createHmac('sha256', secret).update(rawBody).digest();
    const providedDigest = Buffer.from(providedHex, 'hex');

    if (
      providedDigest.length !== expectedDigest.length ||
      !timingSafeEqual(providedDigest, expectedDigest)
    ) {
      throw new UnauthorizedException('Invalid GitHub webhook signature');
    }
  }

  async handleWebhook(input: HandleWebhookInput): Promise<WebhookProcessResult> {
    if (!this.env.githubWebhookSecret) {
      throw new ServiceUnavailableException('GITHUB_WEBHOOK_SECRET is not configured');
    }

    this.verifyWebhookSignature(input.rawBody ?? Buffer.alloc(0), input.signature256);

    if (!input.rawBody || input.rawBody.length === 0) {
      throw new BadRequestException('Raw request body is required for webhook verification');
    }

    const deliveryId = input.deliveryId?.trim();
    const eventType = input.eventType?.trim();
    if (!deliveryId || !eventType) {
      throw new BadRequestException('Missing required GitHub webhook delivery headers');
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(input.rawBody.toString('utf8')) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Expected JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid JSON webhook payload');
    }

    const installationObj =
      typeof payload.installation === 'object' && payload.installation !== null
        ? (payload.installation as Record<string, unknown>)
        : null;
    const repositoryObj =
      typeof payload.repository === 'object' && payload.repository !== null
        ? (payload.repository as Record<string, unknown>)
        : null;

    const installationExternalId = extractWebhookNumericId(installationObj?.id);
    const repositoryExternalId = extractWebhookNumericId(repositoryObj?.id);

    await this.repository.createWebhookDelivery({
      deliveryId,
      eventType,
      installationExternalId,
      repositoryExternalId,
      signatureValid: true,
      status: 'RECEIVED',
    });

    const now = new Date();

    try {
      if (eventType === 'installation') {
        const action = typeof payload.action === 'string' ? payload.action : '';
        if (!installationExternalId) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'missing_installation_id',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'missing_installation_id',
            affectedWorkspaces: 0,
          };
        }

        const installations =
          await this.repository.findInstallationsByExternalId(installationExternalId);
        if (installations.length === 0) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'no_matching_installation',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'no_matching_installation',
            affectedWorkspaces: 0,
          };
        }

        const affectedWorkspaceIds = new Set<string>();
        for (const inst of installations) {
          if (action === 'deleted') {
            if (inst.status === 'REVOKED') {
              continue;
            }
            const retentionDeleteAfter = this.computeRetentionDeleteAfter(now);
            const updated = await this.repository.updateInstallationStatusFromWebhook(
              inst.workspaceId,
              inst.id,
              'REVOKED',
              { revokedAt: now },
              true,
              {
                allowedCurrentStatuses: ['ACTIVE', 'SUSPENDED', 'DISCONNECTED'],
                retentionDeleteAfter,
              },
            );
            if (!updated) {
              continue;
            }
            await this.syncLifecycleHook?.onIntegrationDisconnected(inst.workspaceId, inst.id);
            await this.auditService.record({
              workspaceId: inst.workspaceId,
              action: 'github.webhook.installation_revoked',
              resourceType: 'github_installation',
              resourceId: inst.id,
              metadata: { installationId: inst.installationId, deliveryId },
            });
            affectedWorkspaceIds.add(inst.workspaceId);
          } else if (action === 'suspend') {
            if (inst.status !== 'ACTIVE') {
              continue;
            }
            const updated = await this.repository.updateInstallationStatusFromWebhook(
              inst.workspaceId,
              inst.id,
              'SUSPENDED',
              { suspendedAt: now },
              true,
              { allowedCurrentStatuses: ['ACTIVE'] },
            );
            if (!updated) {
              continue;
            }
            await this.syncLifecycleHook.onIntegrationDisconnected(inst.workspaceId, inst.id);
            await this.auditService.record({
              workspaceId: inst.workspaceId,
              action: 'github.webhook.installation_suspended',
              resourceType: 'github_installation',
              resourceId: inst.id,
              metadata: { installationId: inst.installationId, deliveryId },
            });
            affectedWorkspaceIds.add(inst.workspaceId);
          } else if (action === 'unsuspend') {
            if (inst.status !== 'SUSPENDED' || inst.integrationStatus !== 'ACTIVE') {
              continue;
            }
            const updated = await this.repository.updateInstallationStatusFromWebhook(
              inst.workspaceId,
              inst.id,
              'ACTIVE',
              { suspendedAt: null },
              false,
              { allowedCurrentStatuses: ['SUSPENDED'], requireActiveIntegration: true },
            );
            if (!updated) {
              continue;
            }
            await this.auditService.record({
              workspaceId: inst.workspaceId,
              action: 'github.webhook.installation_unsuspended',
              resourceType: 'github_installation',
              resourceId: inst.id,
              metadata: { installationId: inst.installationId, deliveryId },
            });
            affectedWorkspaceIds.add(inst.workspaceId);
          }
        }

        if (affectedWorkspaceIds.size === 0) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'unhandled_installation_action',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'unhandled_installation_action',
            affectedWorkspaces: 0,
          };
        }

        await this.repository.updateWebhookDeliveryStatus(deliveryId, 'PROCESSED');
        return {
          deliveryId,
          eventType,
          status: 'processed',
          affectedWorkspaces: affectedWorkspaceIds.size,
        };
      }

      if (eventType === 'installation_repositories') {
        const action = typeof payload.action === 'string' ? payload.action : '';
        if (!installationExternalId) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'missing_installation_id',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'missing_installation_id',
            affectedWorkspaces: 0,
          };
        }

        const installations =
          await this.repository.findInstallationsByExternalId(installationExternalId);
        if (installations.length === 0) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'no_matching_installation',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'no_matching_installation',
            affectedWorkspaces: 0,
          };
        }

        const retentionMs = this.env.queueLimits.retentionDaysAfterDeselect * 24 * 60 * 60 * 1000;
        const retentionDeleteAfter = new Date(now.getTime() + retentionMs);
        const affectedWorkspaceIds = new Set<string>();

        for (const inst of installations) {
          if (action === 'added' && Array.isArray(payload.repositories_added)) {
            if (
              inst.integrationStatus !== 'ACTIVE' ||
              (inst.status !== 'ACTIVE' && inst.status !== 'SUSPENDED')
            ) {
              continue;
            }
            const parsedRepos: GithubRemoteRepository[] = [];
            for (const rawItem of payload.repositories_added) {
              if (typeof rawItem === 'object' && rawItem !== null) {
                const parsed = parseWebhookRepoItem(rawItem as Record<string, unknown>);
                if (parsed) {
                  parsedRepos.push(parsed);
                }
              }
            }
            if (parsedRepos.length > 0) {
              await this.repository.upsertCatalogRepositories({
                workspaceId: inst.workspaceId,
                installationRecordId: inst.id,
                repositories: parsedRepos,
              });
            }
            affectedWorkspaceIds.add(inst.workspaceId);
          } else if (action === 'removed' && Array.isArray(payload.repositories_removed)) {
            const removedIds: string[] = [];
            for (const rawItem of payload.repositories_removed) {
              if (typeof rawItem === 'object' && rawItem !== null && 'id' in rawItem) {
                const numericId = extractWebhookNumericId((rawItem as { id?: unknown }).id);
                if (numericId) {
                  removedIds.push(numericId);
                }
              }
            }
            const deselectedRepoIds =
              await this.repository.deselectRepositoriesRemovedFromInstallation(
                inst.workspaceId,
                inst.id,
                removedIds,
                now,
                retentionDeleteAfter,
              );
            for (const repoId of deselectedRepoIds) {
              await this.syncLifecycleHook.onRepositoryDeselected(inst.workspaceId, repoId);
            }
            if (
              deselectedRepoIds.length > 0 ||
              inst.status === 'ACTIVE' ||
              inst.status === 'SUSPENDED'
            ) {
              affectedWorkspaceIds.add(inst.workspaceId);
            }
          }
        }

        if (affectedWorkspaceIds.size === 0) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'unhandled_installation_repositories_action',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'unhandled_installation_repositories_action',
            affectedWorkspaces: 0,
          };
        }

        await this.repository.updateWebhookDeliveryStatus(deliveryId, 'PROCESSED');
        return {
          deliveryId,
          eventType,
          status: 'processed',
          affectedWorkspaces: affectedWorkspaceIds.size,
        };
      }

      if (eventType === 'push') {
        const commitSha = typeof payload.after === 'string' ? payload.after : '';
        const ref = typeof payload.ref === 'string' ? payload.ref : '';

        if (
          !repositoryExternalId ||
          !ref.startsWith('refs/heads/') ||
          ref.length <= 'refs/heads/'.length
        ) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'non_branch_or_missing_commit',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'non_branch_or_missing_commit',
            affectedWorkspaces: 0,
          };
        }

        if (commitSha === GITHUB_NULL_SHA) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'branch_deleted_all_zero_sha',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'branch_deleted_all_zero_sha',
            affectedWorkspaces: 0,
          };
        }

        if (!commitSha || !GITHUB_SHA_REGEX.test(commitSha)) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'invalid_push_after_sha',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'invalid_push_after_sha',
            affectedWorkspaces: 0,
          };
        }

        const eligibleRepos =
          await this.repository.findEligibleRepositoriesForWebhookPush(repositoryExternalId);
        if (eligibleRepos.length === 0) {
          await this.repository.updateWebhookDeliveryStatus(
            deliveryId,
            'IGNORED',
            'no_eligible_selected_repositories',
          );
          return {
            deliveryId,
            eventType,
            status: 'ignored',
            reason: 'no_eligible_selected_repositories',
            affectedWorkspaces: 0,
          };
        }

        const branch = ref.slice('refs/heads/'.length);
        const affectedWorkspaceIds = new Set<string>();
        for (const repo of eligibleRepos) {
          await this.repository.updateRepositoryLastKnownCommit(
            repo.workspaceId,
            repo.id,
            commitSha,
          );
          try {
            await this.syncLifecycleHook.onWebhookPushEligible({
              workspaceId: repo.workspaceId,
              repositoryId: repo.id,
              installationRecordId: repo.installationRecordId,
              installationExternalId: repo.installationExternalId,
              githubRepoId: repo.githubRepoId,
              fullName: repo.fullName,
              branch,
              commitSha,
            });
          } catch (error) {
            if (
              error instanceof HttpException &&
              error.getStatus() === HttpStatus.TOO_MANY_REQUESTS
            ) {
              this.logger?.warn(
                {
                  workspaceId: repo.workspaceId,
                  repositoryId: repo.id,
                  commitSha,
                },
                'Webhook push sync skipped due to queue backpressure',
              );
            } else {
              throw error;
            }
          }
          affectedWorkspaceIds.add(repo.workspaceId);
        }

        await this.repository.updateWebhookDeliveryStatus(deliveryId, 'PROCESSED');
        return {
          deliveryId,
          eventType,
          status: 'processed',
          affectedWorkspaces: affectedWorkspaceIds.size,
        };
      }

      await this.repository.updateWebhookDeliveryStatus(
        deliveryId,
        'IGNORED',
        'unsupported_event_type',
      );
      return {
        deliveryId,
        eventType,
        status: 'ignored',
        reason: 'unsupported_event_type',
        affectedWorkspaces: 0,
      };
    } catch (error) {
      try {
        await this.repository.deleteWebhookDelivery(deliveryId);
      } catch (cleanupError) {
        this.logger?.warn(
          {
            deliveryId,
            eventType,
            errorMessage:
              cleanupError instanceof Error ? cleanupError.message : 'unknown cleanup error',
          },
          'Failed to clean up webhook delivery record after unexpected processing error',
        );
      }
      throw error;
    }
  }
}
