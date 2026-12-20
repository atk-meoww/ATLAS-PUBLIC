import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  BrowseDriveFilesQuery,
  CompleteDriveOAuthInput,
  ListDriveChunksQuery,
  ListDriveItemsQuery,
  SelectDriveItemInput,
  SelectDriveItemsInput,
  StartDriveOAuthInput,
  UpdateDriveItemSelectionInput,
} from '@atlas/contracts';
import type { AtlasLogger } from '@atlas/logger';
import type {
  DriveBrowseItem,
  DriveBrowseResponse,
  DriveIntegrationSummary,
  DriveItemSummary,
  DriveOAuthStartResponse,
  DriveStatusResponse,
  ListDriveChunksResponse,
  ListDriveItemsResponse,
  TriggerDriveSyncResponse,
} from '@atlas/shared-types';
import { AuditService } from '../audit/audit.service';
import { TokenEncryptionService } from '../common/crypto/token-encryption.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import { DRIVE_JOBS_PORT, type DriveJobsRepositoryPort } from '../jobs/jobs.repository';
import { QueueBackpressureError } from '../jobs/jobs.service';
import { QUEUE_DISPATCHER_PORT, type QueueDispatcherPort } from '../jobs/queue-dispatcher';
import { DRIVE_CLIENT_PORT, type DriveClientPort } from './drive-client.service';
import {
  DRIVE_REPOSITORY_PORT,
  toDriveIntegrationSummary,
  type DriveIntegrationRecord,
  type DriveRepositoryPort,
} from './drive.repository';

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_DRIVE_OAUTH_STATE_PURPOSE = 'google_drive_oauth_state';
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60 * 1000;
const MAX_EXPLICIT_SELECT_ITEMS = 50;

interface SignedDriveOAuthStatePayload {
  purpose: typeof GOOGLE_DRIVE_OAUTH_STATE_PURPOSE;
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

/**
 * Enforces Google Drive OAuth authentication, encrypted workspace-bound token storage,
 * explicit file/folder selection (never implicit whole-Drive auto-import), document-only provenance,
 * async DRIVE_SYNC dispatch, and clean disconnect/token wiping.
 */
@Injectable()
export class DriveService {
  constructor(
    @Inject(DRIVE_REPOSITORY_PORT) private readonly repository: DriveRepositoryPort,
    @Inject(DRIVE_CLIENT_PORT) private readonly driveClient: DriveClientPort,
    @Inject(DRIVE_JOBS_PORT) private readonly driveJobsRepository: DriveJobsRepositoryPort,
    @Inject(QUEUE_DISPATCHER_PORT) private readonly queueDispatcher: QueueDispatcherPort,
    @Inject(TokenEncryptionService) private readonly tokenEncryption: TokenEncryptionService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
    @Optional() @Inject(API_LOGGER_TOKEN) private readonly logger?: AtlasLogger,
  ) {}

  private getOAuthStateSecret(): string {
    if (this.env.nodeEnv === 'production') {
      const prodSecret = this.env.googleDriveStateSecret?.trim();
      if (!prodSecret) {
        throw new ServiceUnavailableException(
          'Google Drive OAuth state signing secret is not configured for production',
        );
      }
      return prodSecret;
    }

    const secret =
      this.env.googleDriveStateSecret ?? this.env.tokenEncryptionKey ?? this.env.sessionSecret;
    if (!secret) {
      throw new ServiceUnavailableException(
        'Google Drive OAuth state signing secret is not configured',
      );
    }
    return secret;
  }

  private deriveOAuthStateKey(rawSecret: string, purpose: string): Buffer {
    return createHmac('sha256', rawSecret).update(`atlas:oauth-state:v1:${purpose}`).digest();
  }

  private resolveAndValidateRedirectUri(
    workspaceId: string,
    requestedUri?: string,
  ): string | undefined {
    if (!requestedUri) {
      if (this.env.googleDriveOauthCallbackUrl) {
        return this.env.googleDriveOauthCallbackUrl;
      }
      const origins = normalizeCorsOrigins(this.env.corsOrigin);
      const primaryOrigin = origins[0];
      if (!primaryOrigin) {
        return undefined;
      }
      return `${primaryOrigin.origin}/workspaces/${encodeURIComponent(workspaceId)}/drive`;
    }

    let parsed: URL;
    try {
      parsed = new URL(requestedUri);
    } catch {
      throw new BadRequestException('Invalid Google Drive OAuth redirectUri');
    }

    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      throw new BadRequestException('Untrusted Google Drive OAuth redirectUri');
    }

    if (this.env.googleDriveOauthCallbackUrl) {
      const configured = new URL(this.env.googleDriveOauthCallbackUrl);
      if (
        parsed.origin !== configured.origin ||
        parsed.pathname !== configured.pathname ||
        parsed.search !== '' ||
        parsed.hash !== '' ||
        parsed.href !== `${parsed.origin}${parsed.pathname}`
      ) {
        throw new BadRequestException('Untrusted Google Drive OAuth redirectUri');
      }
      return parsed.toString();
    }

    const allowedOrigins = normalizeCorsOrigins(this.env.corsOrigin);
    const originMatched = allowedOrigins.some((allowed) => allowed.origin === parsed.origin);
    const expectedPathname = `/workspaces/${encodeURIComponent(workspaceId)}/drive`;
    if (
      !originMatched ||
      parsed.pathname !== expectedPathname ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.href !== `${parsed.origin}${parsed.pathname}`
    ) {
      throw new BadRequestException('Untrusted Google Drive OAuth redirectUri');
    }

    return parsed.toString();
  }

  private signOAuthState(workspaceId: string, userId: string): { state: string; expiresAt: Date } {
    const secret = this.getOAuthStateSecret();
    const domainKey = this.deriveOAuthStateKey(secret, GOOGLE_DRIVE_OAUTH_STATE_PURPOSE);
    const exp = Date.now() + OAUTH_STATE_TTL_MS;
    const payload: SignedDriveOAuthStatePayload = {
      purpose: GOOGLE_DRIVE_OAUTH_STATE_PURPOSE,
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
    const domainKey = this.deriveOAuthStateKey(secret, GOOGLE_DRIVE_OAUTH_STATE_PURPOSE);
    const parts = state.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new BadRequestException('Invalid or expired Google Drive OAuth state');
    }

    const [payloadPart, signaturePart] = parts;
    const expectedSig = createHmac('sha256', domainKey).update(payloadPart).digest();
    const actualSig = Buffer.from(signaturePart, 'base64url');

    if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
      throw new BadRequestException('Invalid or expired Google Drive OAuth state');
    }

    let parsed: SignedDriveOAuthStatePayload;
    try {
      parsed = JSON.parse(
        Buffer.from(payloadPart, 'base64url').toString('utf8'),
      ) as SignedDriveOAuthStatePayload;
    } catch {
      throw new BadRequestException('Invalid or expired Google Drive OAuth state');
    }

    if (
      parsed.purpose !== GOOGLE_DRIVE_OAUTH_STATE_PURPOSE ||
      typeof parsed.workspaceId !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.workspaceId !== workspaceId ||
      parsed.userId !== userId ||
      parsed.exp <= Date.now()
    ) {
      throw new BadRequestException('Invalid or expired Google Drive OAuth state');
    }
  }

  private async requireActiveIntegration(workspaceId: string): Promise<DriveIntegrationRecord> {
    const integration = await this.repository.findActiveIntegration(workspaceId);
    if (!integration || integration.status !== 'ACTIVE' || !integration.encryptedAccessToken) {
      throw new ConflictException('An active Google Drive connection is required');
    }
    return integration;
  }

  private async getValidAccessToken(
    workspaceId: string,
    integration: DriveIntegrationRecord,
  ): Promise<string> {
    if (!integration.encryptedAccessToken) {
      throw new ConflictException('An active Google Drive connection is required');
    }

    const isExpiringSoon =
      integration.tokenExpiresAt !== null &&
      integration.tokenExpiresAt.getTime() <= Date.now() + ACCESS_TOKEN_REFRESH_BUFFER_MS;

    if (isExpiringSoon && integration.encryptedRefreshToken) {
      const refreshToken = this.tokenEncryption.decrypt(
        integration.encryptedRefreshToken,
        workspaceId,
      );
      const refreshed = await this.driveClient.refreshAccessToken(refreshToken);
      const encryptedAccess = this.tokenEncryption.encrypt(refreshed.accessToken, workspaceId);
      const encryptedRefresh = refreshed.refreshToken
        ? this.tokenEncryption.encrypt(refreshed.refreshToken, workspaceId)
        : undefined;
      const tokenExpiresAt = refreshed.expiresIn
        ? new Date(Date.now() + refreshed.expiresIn * 1000)
        : null;

      await this.repository.updateAccessToken(workspaceId, integration.id, {
        encryptedAccessToken: encryptedAccess.ciphertext,
        ...(encryptedRefresh ? { encryptedRefreshToken: encryptedRefresh.ciphertext } : {}),
        keyVersion: encryptedAccess.keyVersion,
        tokenExpiresAt,
      });

      return refreshed.accessToken;
    }

    return this.tokenEncryption.decrypt(integration.encryptedAccessToken, workspaceId);
  }

  private async bestEffortRevokeTokens(
    workspaceId: string,
    encryptedEntries: Array<{
      encryptedAccessToken: string | null;
      encryptedRefreshToken: string | null;
    }>,
  ): Promise<void> {
    for (const entry of encryptedEntries) {
      const tokenToRevoke = entry.encryptedRefreshToken ?? entry.encryptedAccessToken;
      if (!tokenToRevoke) {
        continue;
      }

      try {
        const plaintext = this.tokenEncryption.decrypt(tokenToRevoke, workspaceId);
        await this.driveClient.revokeToken(plaintext);
      } catch (error) {
        this.logger?.warn(
          {
            workspaceId,
            errorMessage: error instanceof Error ? error.message : 'unknown error',
          },
          'Best-effort Google Drive token revocation failed',
        );
      }
    }
  }

  async getStatus(workspaceId: string): Promise<DriveStatusResponse> {
    const [latestIntegration, itemCounts] = await Promise.all([
      this.repository.findLatestIntegration(workspaceId),
      this.repository.countDriveItems(workspaceId),
    ]);

    return {
      connected: latestIntegration?.status === 'ACTIVE',
      integration: latestIntegration ? toDriveIntegrationSummary(latestIntegration) : null,
      selectedItemCount: itemCounts.selected,
      totalItemCount: itemCounts.total,
    };
  }

  async startOAuth(
    workspaceId: string,
    actorUserId: string,
    input: StartDriveOAuthInput,
  ): Promise<DriveOAuthStartResponse> {
    const redirectUri = this.resolveAndValidateRedirectUri(workspaceId, input.redirectUri);
    if (!redirectUri) {
      throw new BadRequestException('Google Drive OAuth redirectUri is required');
    }

    const { state, expiresAt } = this.signOAuthState(workspaceId, actorUserId);
    const authorizeUrl = this.driveClient.buildOAuthAuthorizeUrl(state, redirectUri);

    return {
      authorizeUrl,
      state,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async completeOAuthCallback(
    workspaceId: string,
    actorUserId: string,
    input: CompleteDriveOAuthInput,
  ): Promise<DriveIntegrationSummary> {
    const redirectUri = this.resolveAndValidateRedirectUri(workspaceId, input.redirectUri);
    if (!redirectUri) {
      throw new BadRequestException('Google Drive OAuth redirectUri is required');
    }

    this.verifyOAuthState(input.state, workspaceId, actorUserId);

    const tokenResponse = await this.driveClient.exchangeOAuthCode(input.code, redirectUri);
    const driveUser = await this.driveClient.getAuthenticatedUser(tokenResponse.accessToken);

    const encryptedAccess = this.tokenEncryption.encrypt(tokenResponse.accessToken, workspaceId);
    const encryptedRefresh = tokenResponse.refreshToken
      ? this.tokenEncryption.encrypt(tokenResponse.refreshToken, workspaceId)
      : null;

    const tokenExpiresAt = tokenResponse.expiresIn
      ? new Date(Date.now() + tokenResponse.expiresIn * 1000)
      : null;

    const { integration, supersededIntegrations } = await this.repository.upsertDriveIntegration({
      workspaceId,
      providerAccountId: driveUser.accountId,
      providerLogin: driveUser.email,
      scopes: tokenResponse.scopes,
      encryptedAccessToken: encryptedAccess.ciphertext,
      encryptedRefreshToken: encryptedRefresh ? encryptedRefresh.ciphertext : null,
      keyVersion: encryptedAccess.keyVersion,
      tokenExpiresAt,
      refreshTokenExpiresAt: null,
      connectedByUserId: actorUserId,
    });

    await this.bestEffortRevokeTokens(workspaceId, supersededIntegrations);

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'drive.connected',
      resourceType: 'integration',
      resourceId: integration.id,
      metadata: {
        providerAccountId: integration.providerAccountId,
        providerLogin: integration.providerLogin,
        scopes: integration.scopes,
      },
    });

    return toDriveIntegrationSummary(integration);
  }

  async browseFiles(
    workspaceId: string,
    query: BrowseDriveFilesQuery,
  ): Promise<DriveBrowseResponse> {
    const integration = await this.requireActiveIntegration(workspaceId);
    const accessToken = await this.getValidAccessToken(workspaceId, integration);

    const remotePage = await this.driveClient.listFiles(accessToken, {
      folderId: query.folderId,
      pageToken: query.pageToken,
      pageSize: query.pageSize,
      search: query.search,
    });

    const existingItems = await this.repository.findItemsByExternalIds(
      workspaceId,
      remotePage.files.map((file) => file.externalFileId),
    );
    const existingByExternalId = new Map(
      existingItems.map((item) => [item.externalFileId, item] as const),
    );

    const items: DriveBrowseItem[] = remotePage.files.map((remote) => {
      const existing = existingByExternalId.get(remote.externalFileId);
      return {
        externalFileId: remote.externalFileId,
        parentExternalId: remote.parentExternalId,
        name: remote.name,
        mimeType: remote.mimeType,
        kind: remote.kind,
        webViewLink: remote.webViewLink,
        modifiedTime: remote.modifiedTime,
        md5Checksum: remote.md5Checksum,
        sizeBytes: remote.sizeBytes,
        selected: existing?.selected ?? false,
        existingItemId: existing?.id ?? null,
        syncStatus: existing?.syncStatus ?? null,
      };
    });

    return {
      items,
      nextPageToken: remotePage.nextPageToken,
    };
  }

  async listItems(
    workspaceId: string,
    query: ListDriveItemsQuery,
  ): Promise<ListDriveItemsResponse> {
    return this.repository.listDriveItems(workspaceId, query);
  }

  async selectItems(
    workspaceId: string,
    actorUserId: string,
    input: SelectDriveItemsInput,
  ): Promise<DriveItemSummary[]> {
    const integration = await this.requireActiveIntegration(workspaceId);
    const collected = new Map<string, SelectDriveItemInput>();

    for (const item of input.items) {
      if (collected.size >= MAX_EXPLICIT_SELECT_ITEMS) {
        break;
      }
      collected.set(item.externalFileId, item);
    }

    if (input.includeDirectChildren) {
      const folders = Array.from(collected.values()).filter((item) => item.kind === 'FOLDER');
      if (folders.length > 0 && collected.size < MAX_EXPLICIT_SELECT_ITEMS) {
        const accessToken = await this.getValidAccessToken(workspaceId, integration);
        for (const folder of folders) {
          const remaining = MAX_EXPLICIT_SELECT_ITEMS - collected.size;
          if (remaining <= 0) {
            break;
          }
          const childrenPage = await this.driveClient.listFiles(accessToken, {
            folderId: folder.externalFileId,
            pageSize: remaining,
          });
          for (const child of childrenPage.files) {
            if (collected.size >= MAX_EXPLICIT_SELECT_ITEMS) {
              break;
            }
            if (!collected.has(child.externalFileId)) {
              collected.set(child.externalFileId, {
                externalFileId: child.externalFileId,
                parentExternalId: child.parentExternalId ?? folder.externalFileId,
                name: child.name,
                mimeType: child.mimeType,
                kind: child.kind,
                webViewLink: child.webViewLink,
                modifiedTime: child.modifiedTime,
                md5Checksum: child.md5Checksum,
                sizeBytes: child.sizeBytes,
              });
            }
          }
        }
      }
    }

    const itemsToPersist = Array.from(collected.values()).slice(0, MAX_EXPLICIT_SELECT_ITEMS);
    const savedItems = await this.repository.upsertSelectedItems({
      workspaceId,
      integrationId: integration.id,
      actorUserId,
      now: new Date(),
      items: itemsToPersist,
    });

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'drive.items.selected',
      resourceType: 'drive_item',
      resourceId: savedItems[0]?.id ?? null,
      metadata: {
        itemCount: savedItems.length,
        includeDirectChildren: Boolean(input.includeDirectChildren),
        externalFileIds: savedItems.map((item) => item.externalFileId),
      },
    });

    return savedItems;
  }

  async updateItemSelection(
    workspaceId: string,
    itemId: string,
    actorUserId: string,
    input: UpdateDriveItemSelectionInput,
  ): Promise<DriveItemSummary> {
    const context = await this.repository.findDriveItemWithContext(workspaceId, itemId);
    if (!context) {
      throw new NotFoundException('Google Drive item not found');
    }

    const now = new Date();

    if (input.selected) {
      const integration = await this.requireActiveIntegration(workspaceId);
      const updated = await this.repository.updateDriveItemSelection({
        workspaceId,
        itemId,
        selected: true,
        actorUserId,
        now,
      });

      if (!updated) {
        throw new NotFoundException('Google Drive item not found');
      }

      if (updated.kind === 'FOLDER' && input.includeDirectChildren) {
        const accessToken = await this.getValidAccessToken(workspaceId, integration);
        const childrenPage = await this.driveClient.listFiles(accessToken, {
          folderId: updated.externalFileId,
          pageSize: MAX_EXPLICIT_SELECT_ITEMS,
        });
        if (childrenPage.files.length > 0) {
          await this.repository.upsertSelectedItems({
            workspaceId,
            integrationId: integration.id,
            actorUserId,
            now,
            items: childrenPage.files.slice(0, MAX_EXPLICIT_SELECT_ITEMS).map((child) => ({
              externalFileId: child.externalFileId,
              parentExternalId: child.parentExternalId ?? updated.externalFileId,
              name: child.name,
              mimeType: child.mimeType,
              kind: child.kind,
              webViewLink: child.webViewLink,
              modifiedTime: child.modifiedTime,
              md5Checksum: child.md5Checksum,
              sizeBytes: child.sizeBytes,
            })),
          });
        }
      }

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'drive.item.selected',
        resourceType: 'drive_item',
        resourceId: updated.id,
        metadata: {
          externalFileId: updated.externalFileId,
          kind: updated.kind,
          includeDirectChildren: Boolean(input.includeDirectChildren),
        },
      });

      return updated;
    }

    const updated = await this.repository.updateDriveItemSelection({
      workspaceId,
      itemId,
      selected: false,
      actorUserId,
      now,
    });

    if (!updated) {
      throw new NotFoundException('Google Drive item not found');
    }

    await this.driveJobsRepository.cancelJobsForDriveItem(workspaceId, itemId, now);

    await this.auditService.record({
      workspaceId,
      actorUserId,
      action: 'drive.item.deselected',
      resourceType: 'drive_item',
      resourceId: updated.id,
      metadata: {
        externalFileId: updated.externalFileId,
        kind: updated.kind,
      },
    });

    return updated;
  }

  async syncItem(
    workspaceId: string,
    itemId: string,
    actorUserId: string,
  ): Promise<TriggerDriveSyncResponse> {
    const context = await this.repository.findDriveItemWithContext(workspaceId, itemId);
    if (!context) {
      throw new NotFoundException('Google Drive item not found');
    }

    if (!context.item.selected) {
      throw new ForbiddenException('Google Drive item must be explicitly selected before syncing');
    }

    if (context.integrationStatus !== 'ACTIVE') {
      throw new ConflictException(
        'Cannot sync Google Drive item because Google Drive integration is not active',
      );
    }

    await this.requireActiveIntegration(workspaceId);

    const idempotencyKey = `${workspaceId}:drive:${itemId}:DRIVE_SYNC`;
    const existingActive = await this.driveJobsRepository.findActiveJobByIdempotencyKey(
      workspaceId,
      idempotencyKey,
    );
    if (existingActive) {
      return {
        item: context.item,
        job: existingActive.job,
        deduplicated: true,
      };
    }

    const depths = await this.driveJobsRepository.getQueueDepthCounts(workspaceId);
    if (depths.workspaceActive >= this.env.queueLimits.maxQueueDepthPerWorkspace) {
      throw new QueueBackpressureError(
        `Workspace queue depth limit (${this.env.queueLimits.maxQueueDepthPerWorkspace}) reached; wait for active jobs to finish`,
      );
    }
    if (depths.globalActive >= this.env.queueLimits.maxQueueDepthGlobal) {
      throw new QueueBackpressureError(
        `Global queue depth limit (${this.env.queueLimits.maxQueueDepthGlobal}) reached; try again shortly`,
      );
    }

    const maxAttempts = this.env.queueLimits.maxJobRetries + 1;
    const created = await this.driveJobsRepository.createOrReuseDriveSyncJob({
      workspaceId,
      driveItemId: itemId,
      idempotencyKey,
      maxAttempts,
      initialLog: {
        timestamp: new Date().toISOString(),
        level: 'info',
        event: 'job_queued',
        message: `Queued DRIVE_SYNC for document ${context.item.name} (${context.item.externalFileId})`,
      },
    });

    if (!created.deduplicated) {
      if (!this.queueDispatcher.dispatchDriveSync) {
        await this.driveJobsRepository.rollbackUndispatchedDriveSyncJob(
          workspaceId,
          created.job.id,
        );
        throw new ServiceUnavailableException('Drive sync queue dispatcher is not configured');
      }

      try {
        await this.queueDispatcher.dispatchDriveSync(created.job, {
          indexingJobId: created.job.id,
          workspaceId,
          driveItemId: itemId,
          actorUserId,
        });
      } catch (error) {
        const rolledBack = await this.driveJobsRepository.rollbackUndispatchedDriveSyncJob(
          workspaceId,
          created.job.id,
        );
        if (!rolledBack) {
          this.logger?.warn(
            { workspaceId, jobId: created.job.id, driveItemId: itemId },
            'Skipped rollback of DRIVE_SYNC IndexingJob because it is no longer undispatched',
          );
        }
        throw error;
      }

      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'drive.item.sync_triggered',
        resourceType: 'indexing_job',
        resourceId: created.job.id,
        metadata: {
          driveItemId: itemId,
          externalFileId: context.item.externalFileId,
          mimeType: context.item.mimeType,
        },
      });
    }

    return {
      item: context.item,
      job: created.job,
      deduplicated: created.deduplicated,
    };
  }

  async listItemChunks(
    workspaceId: string,
    itemId: string,
    query: ListDriveChunksQuery,
  ): Promise<ListDriveChunksResponse> {
    const context = await this.repository.findDriveItemWithContext(workspaceId, itemId);
    if (!context) {
      throw new NotFoundException('Google Drive item not found');
    }

    if (!context.item.selected) {
      throw new ForbiddenException(
        'Google Drive item must be explicitly selected to view document chunks',
      );
    }

    if (context.integrationStatus !== 'ACTIVE') {
      throw new ConflictException(
        'Cannot access Google Drive document chunks while Google Drive integration is not active',
      );
    }

    const { chunks, total } = await this.repository.listDriveItemChunks(
      workspaceId,
      itemId,
      query.limit,
    );

    return {
      item: context.item,
      items: chunks,
      total,
    };
  }

  async disconnect(workspaceId: string, actorUserId: string): Promise<DriveStatusResponse> {
    const now = new Date();
    const result = await this.repository.disconnectDriveIntegration(workspaceId, now);
    await this.driveJobsRepository.cancelDriveJobsForWorkspace(workspaceId, now);

    await this.bestEffortRevokeTokens(workspaceId, result.tokensToRevoke);

    if (result.disconnectedCount > 0) {
      await this.auditService.record({
        workspaceId,
        actorUserId,
        action: 'drive.disconnected',
        resourceType: 'integration',
        resourceId: null,
        metadata: {
          disconnectedCount: result.disconnectedCount,
        },
      });
    }

    return this.getStatus(workspaceId);
  }
}
