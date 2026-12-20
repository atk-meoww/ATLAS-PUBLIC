import { createHash } from 'node:crypto';
import { redactSensitiveContent } from '@atlas/ai-sdk';
import { driveSyncJobPayloadSchema, type DriveSyncJobPayload } from '@atlas/contracts';
import {
  type DriveItemKind,
  type DriveSyncStatus,
  type IntegrationProvider,
  type IntegrationStatus,
  type Prisma,
  PrismaClient,
  withSqliteBusyRetry,
} from '@atlas/database';
import { redactString, type AtlasLogger } from '@atlas/logger';
import type { DocumentSourceTag, IndexingJobLogEntry } from '@atlas/shared-types';
import type { WorkerTokenEncryption } from '../common/token-encryption';
import {
  DriveItemDeselectedError,
  IntegrationDisconnectedError,
  JobCancelledError,
  JobPausedError,
} from '../indexing/backoff';
import { containsBinaryNullBytes } from '../indexing/file-filter';
import { StaleLeaseError } from '../indexing/incremental-indexer';
import {
  DriveAuthError,
  type DriveDownloadResult,
  type WorkerDrivePort,
} from './drive-http-client';

const TOKEN_REFRESH_SKEW_MS = 60_000;
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const GOOGLE_DOC_MIME_TYPE = 'application/vnd.google-apps.document';
const GOOGLE_SHEET_MIME_TYPE = 'application/vnd.google-apps.spreadsheet';

const DIRECT_DOWNLOAD_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/x-log',
  'application/x-ndjson',
]);

export interface DriveSyncContext {
  abortSignal?: AbortSignal;
  leaseOwner?: string;
}

export interface DriveSyncPolicyState {
  workspaceId: string;
  driveItemId: string;
  integrationId: string;
  integrationProvider: IntegrationProvider;
  integrationStatus: IntegrationStatus;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  tokenExpiresAt: Date | null;
  driveItem: {
    id: string;
    externalFileId: string;
    name: string;
    mimeType: string;
    kind: DriveItemKind;
    selected: boolean;
    sizeBytes: number | null;
    syncStatus: DriveSyncStatus;
  };
  job: {
    id: string;
    status: string;
    cancelRequested: boolean;
    pauseRequested: boolean;
    leaseOwner: string | null;
  };
}

export interface StagedDriveDocumentChunk {
  sourceTag: DocumentSourceTag;
  chunkIndex: number;
  content: string;
  contentHash: string;
  byteSize: number;
}

export interface CommitDriveDocumentChunksInput {
  workspaceId: string;
  driveItemId: string;
  indexingJobId: string;
  contentHash: string;
  extractedTextPreview: string | null;
  chunks: StagedDriveDocumentChunk[];
  leaseOwner?: string;
}

export interface DriveSyncProcessResult {
  outcome: 'indexed' | 'skipped';
  driveItemId: string;
  syncStatus: 'INDEXED' | 'SKIPPED';
  chunksWritten: number;
  reason?: string;
}

export interface WorkerDriveSyncStore {
  getDriveSyncState(params: {
    workspaceId: string;
    driveItemId: string;
    indexingJobId: string;
  }): Promise<DriveSyncPolicyState | null>;
  appendJobLog(
    indexingJobId: string,
    entry: IndexingJobLogEntry,
    workspaceId?: string,
  ): Promise<void>;
  persistRefreshedAccessToken(params: {
    workspaceId: string;
    integrationId: string;
    encryptedAccessToken: string;
    keyVersion: string;
    tokenExpiresAt: Date;
  }): Promise<void>;
  markDriveIntegrationRevoked(params: {
    workspaceId: string;
    integrationId: string;
    reason: string;
  }): Promise<void>;
  completeDriveSyncSkipped(params: {
    workspaceId: string;
    driveItemId: string;
    indexingJobId: string;
    reason: string;
    leaseOwner?: string;
  }): Promise<void>;
  commitDriveDocumentChunks(input: CommitDriveDocumentChunksInput): Promise<void>;
}

export interface DriveSyncRunnerOptions {
  store: WorkerDriveSyncStore;
  driveClient: WorkerDrivePort;
  tokenEncryption: WorkerTokenEncryption;
  maxFileSizeBytes: number;
  maxExtractedChars: number;
  chunkMaxChars: number;
  logger?: AtlasLogger;
  nowFn?: () => Date;
}

type DriveExtractionPlan =
  { kind: 'skip'; reason: string } | { kind: 'export'; exportMimeType: string } | { kind: 'media' };

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
}

function resolveExtractionPlan(kind: DriveItemKind, mimeType: string): DriveExtractionPlan {
  const normalized = normalizeMimeType(mimeType);
  if (kind === 'FOLDER' || normalized === FOLDER_MIME_TYPE) {
    return {
      kind: 'skip',
      reason: 'Folder items are browse containers and are not extracted as document chunks',
    };
  }
  if (normalized === GOOGLE_DOC_MIME_TYPE) {
    return { kind: 'export', exportMimeType: 'text/plain' };
  }
  if (normalized === GOOGLE_SHEET_MIME_TYPE) {
    return { kind: 'export', exportMimeType: 'text/csv' };
  }
  if (DIRECT_DOWNLOAD_MIME_TYPES.has(normalized)) {
    return { kind: 'media' };
  }
  return {
    kind: 'skip',
    reason: `Unsupported MIME type for Drive document extraction: ${normalized || 'unknown'}`,
  };
}

function computeSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function splitBoundedDocumentChunks(
  redactedText: string,
  chunkMaxChars: number,
  onStep?: () => void,
): StagedDriveDocumentChunk[] {
  const trimmed = redactedText.trim();
  if (!trimmed) {
    return [];
  }

  const maxChars = Math.max(100, Math.floor(chunkMaxChars));
  const chunks: StagedDriveDocumentChunk[] = [];
  let offset = 0;

  while (offset < redactedText.length) {
    onStep?.();

    let end = Math.min(redactedText.length, offset + maxChars);
    if (end < redactedText.length) {
      const minSplit = offset + Math.floor(maxChars * 0.5);
      const newlineIdx = redactedText.lastIndexOf('\n', end - 1);
      if (newlineIdx >= minSplit) {
        end = newlineIdx + 1;
      } else {
        const spaceIdx = redactedText.lastIndexOf(' ', end - 1);
        if (spaceIdx >= minSplit) {
          end = spaceIdx + 1;
        }
      }
    }

    const rawSlice = redactedText.slice(offset, end);
    offset = end;

    if (rawSlice.trim().length === 0) {
      continue;
    }

    const safeChunk = redactSensitiveContent(rawSlice);
    chunks.push({
      sourceTag: 'document',
      chunkIndex: chunks.length,
      content: safeChunk,
      contentHash: computeSha256(safeChunk),
      byteSize: Buffer.byteLength(safeChunk, 'utf8'),
    });
  }

  return chunks;
}

/**
 * Prisma-backed production store for Google Drive document extraction and chunk persistence.
 * Writes strictly to drive_items and drive_document_chunks (never code_files or code_chunks).
 */
export class PrismaWorkerDriveSyncStore implements WorkerDriveSyncStore {
  constructor(private readonly prisma: PrismaClient) {}

  async getDriveSyncState(params: {
    workspaceId: string;
    driveItemId: string;
    indexingJobId: string;
  }): Promise<DriveSyncPolicyState | null> {
    const [job, driveItem] = await Promise.all([
      this.prisma.indexingJob.findFirst({
        where: { id: params.indexingJobId, workspaceId: params.workspaceId },
        select: {
          id: true,
          status: true,
          cancelRequested: true,
          pauseRequested: true,
          leaseOwner: true,
        },
      }),
      this.prisma.driveItem.findFirst({
        where: { id: params.driveItemId, workspaceId: params.workspaceId },
        include: {
          integration: {
            select: {
              id: true,
              provider: true,
              status: true,
              encryptedAccessToken: true,
              encryptedRefreshToken: true,
              tokenExpiresAt: true,
            },
          },
        },
      }),
    ]);

    if (!job || !driveItem) {
      return null;
    }

    return {
      workspaceId: params.workspaceId,
      driveItemId: driveItem.id,
      integrationId: driveItem.integration.id,
      integrationProvider: driveItem.integration.provider,
      integrationStatus: driveItem.integration.status,
      encryptedAccessToken: driveItem.integration.encryptedAccessToken,
      encryptedRefreshToken: driveItem.integration.encryptedRefreshToken,
      tokenExpiresAt: driveItem.integration.tokenExpiresAt,
      driveItem: {
        id: driveItem.id,
        externalFileId: driveItem.externalFileId,
        name: driveItem.name,
        mimeType: driveItem.mimeType,
        kind: driveItem.kind,
        selected: driveItem.selected,
        sizeBytes: driveItem.sizeBytes,
        syncStatus: driveItem.syncStatus,
      },
      job: {
        id: job.id,
        status: job.status,
        cancelRequested: job.cancelRequested,
        pauseRequested: job.pauseRequested,
        leaseOwner: job.leaseOwner,
      },
    };
  }

  async appendJobLog(
    indexingJobId: string,
    entry: IndexingJobLogEntry,
    workspaceId?: string,
  ): Promise<void> {
    await withSqliteBusyRetry(async () => {
      const job = await this.prisma.indexingJob.findFirst({
        where: { id: indexingJobId, ...(workspaceId ? { workspaceId } : {}) },
        select: { workspaceId: true, logs: true },
      });
      if (!job) {
        return;
      }
      const existingLogs = Array.isArray(job.logs)
        ? (job.logs as unknown as IndexingJobLogEntry[])
        : [];
      const safeEntry: IndexingJobLogEntry = {
        timestamp: entry.timestamp,
        level: entry.level,
        event: entry.event,
        message: redactString(entry.message),
      };
      const nextLogs = [...existingLogs, safeEntry].slice(-100);
      await this.prisma.indexingJob.updateMany({
        where: { id: indexingJobId, workspaceId: workspaceId ?? job.workspaceId },
        data: { logs: nextLogs as unknown as Prisma.InputJsonValue },
      });
    });
  }

  async persistRefreshedAccessToken(params: {
    workspaceId: string;
    integrationId: string;
    encryptedAccessToken: string;
    keyVersion: string;
    tokenExpiresAt: Date;
  }): Promise<void> {
    await this.prisma.integration.updateMany({
      where: {
        id: params.integrationId,
        workspaceId: params.workspaceId,
        provider: 'GOOGLE_DRIVE',
        status: 'ACTIVE',
      },
      data: {
        encryptedAccessToken: params.encryptedAccessToken,
        keyVersion: params.keyVersion,
        tokenExpiresAt: params.tokenExpiresAt,
      },
    });
  }

  async markDriveIntegrationRevoked(params: {
    workspaceId: string;
    integrationId: string;
    reason: string;
  }): Promise<void> {
    const now = new Date();
    const safeReason = redactString(params.reason).slice(0, 500);
    await this.prisma.$transaction(async (tx) => {
      await tx.integration.updateMany({
        where: {
          id: params.integrationId,
          workspaceId: params.workspaceId,
          provider: 'GOOGLE_DRIVE',
        },
        data: {
          status: 'REVOKED',
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          tokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          disconnectedAt: now,
        },
      });

      await tx.driveItem.updateMany({
        where: {
          workspaceId: params.workspaceId,
          integrationId: params.integrationId,
        },
        data: {
          syncStatus: 'DISCONNECTED',
          selected: false,
          deselectedAt: now,
          errorMessage: safeReason,
        },
      });

      await tx.driveDocumentChunk.deleteMany({
        where: {
          workspaceId: params.workspaceId,
          driveItem: {
            workspaceId: params.workspaceId,
            integrationId: params.integrationId,
          },
        },
      });
    });
  }

  async completeDriveSyncSkipped(params: {
    workspaceId: string;
    driveItemId: string;
    indexingJobId: string;
    reason: string;
    leaseOwner?: string;
  }): Promise<void> {
    const now = new Date();
    const safeReason = redactString(params.reason).slice(0, 1000);

    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await this.assertAndCompleteJobInTx(tx, {
          workspaceId: params.workspaceId,
          indexingJobId: params.indexingJobId,
          leaseOwner: params.leaseOwner,
          now,
        });

        await tx.driveDocumentChunk.deleteMany({
          where: {
            workspaceId: params.workspaceId,
            driveItemId: params.driveItemId,
          },
        });

        const itemUpdate = await tx.driveItem.updateMany({
          where: {
            id: params.driveItemId,
            workspaceId: params.workspaceId,
            selected: true,
            integration: {
              workspaceId: params.workspaceId,
              provider: 'GOOGLE_DRIVE',
              status: 'ACTIVE',
            },
          },
          data: {
            syncStatus: 'SKIPPED',
            sourceTag: 'document',
            contentHash: null,
            extractedTextPreview: null,
            errorMessage: safeReason,
            lastSyncedAt: now,
          },
        });

        if (itemUpdate.count === 0) {
          throw new DriveItemDeselectedError(
            'Drive item was deselected or integration disconnected before commit',
          );
        }
      }),
    );
  }

  async commitDriveDocumentChunks(input: CommitDriveDocumentChunksInput): Promise<void> {
    const now = new Date();

    await withSqliteBusyRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await this.assertAndCompleteJobInTx(tx, {
          workspaceId: input.workspaceId,
          indexingJobId: input.indexingJobId,
          leaseOwner: input.leaseOwner,
          now,
        });

        await tx.driveDocumentChunk.deleteMany({
          where: {
            workspaceId: input.workspaceId,
            driveItemId: input.driveItemId,
          },
        });

        const itemUpdate = await tx.driveItem.updateMany({
          where: {
            id: input.driveItemId,
            workspaceId: input.workspaceId,
            selected: true,
            integration: {
              workspaceId: input.workspaceId,
              provider: 'GOOGLE_DRIVE',
              status: 'ACTIVE',
            },
          },
          data: {
            syncStatus: 'INDEXED',
            sourceTag: 'document',
            contentHash: input.contentHash,
            extractedTextPreview: input.extractedTextPreview,
            errorMessage: null,
            lastSyncedAt: now,
          },
        });

        if (itemUpdate.count === 0) {
          throw new DriveItemDeselectedError(
            'Drive item was deselected or integration disconnected before commit',
          );
        }

        if (input.chunks.length > 0) {
          await tx.driveDocumentChunk.createMany({
            data: input.chunks.map((chunk) => ({
              workspaceId: input.workspaceId,
              driveItemId: input.driveItemId,
              sourceTag: 'document',
              chunkIndex: chunk.chunkIndex,
              content: chunk.content,
              contentHash: chunk.contentHash,
              byteSize: chunk.byteSize,
            })),
          });
        }
      }),
    );
  }

  private async assertAndCompleteJobInTx(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      indexingJobId: string;
      leaseOwner?: string;
      now: Date;
    },
  ): Promise<void> {
    const jobUpdate = await tx.indexingJob.updateMany({
      where: {
        id: params.indexingJobId,
        workspaceId: params.workspaceId,
        status: params.leaseOwner ? 'PROCESSING' : { in: ['QUEUED', 'PROCESSING'] },
        ...(params.leaseOwner ? { leaseOwner: params.leaseOwner } : {}),
        cancelRequested: false,
        pauseRequested: false,
      },
      data: {
        status: 'COMPLETED',
        completedAt: params.now,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        errorCode: null,
        errorMessage: null,
      },
    });

    if (jobUpdate.count === 0) {
      const current = await tx.indexingJob.findFirst({
        where: { id: params.indexingJobId, workspaceId: params.workspaceId },
        select: {
          status: true,
          cancelRequested: true,
          pauseRequested: true,
          leaseOwner: true,
        },
      });
      if (params.leaseOwner && current?.leaseOwner !== params.leaseOwner) {
        throw new StaleLeaseError('Worker lease lost before Drive sync completion');
      }
      if (current?.cancelRequested || current?.status === 'CANCELLED') {
        throw new JobCancelledError('Job cancelled before Drive sync completion');
      }
      if (current?.pauseRequested || current?.status === 'PAUSED') {
        throw new JobPausedError('Job paused before Drive sync completion');
      }
      if (params.leaseOwner) {
        throw new StaleLeaseError('Job is no longer active or lease was lost before Drive commit');
      }
      throw new JobCancelledError('Job is no longer active for Drive commit');
    }
  }
}

/**
 * Executes bounded, secret-redacted Google Drive document extraction and chunking into drive_document_chunks.
 * Never writes to code_files or code_chunks and enforces explicit selection and active integration checks.
 */
export class DriveSyncRunner {
  private readonly nowFn: () => Date;

  constructor(private readonly options: DriveSyncRunnerOptions) {
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private checkAbortSignal(abortSignal?: AbortSignal): void {
    if (abortSignal?.aborted) {
      if (abortSignal.reason instanceof Error) {
        throw abortSignal.reason;
      }
      throw new JobCancelledError('Drive sync job aborted');
    }
  }

  private async assertSafePoint(
    payload: DriveSyncJobPayload,
    context?: DriveSyncContext,
  ): Promise<DriveSyncPolicyState> {
    this.checkAbortSignal(context?.abortSignal);

    const state = await this.options.store.getDriveSyncState({
      workspaceId: payload.workspaceId,
      driveItemId: payload.driveItemId,
      indexingJobId: payload.indexingJobId,
    });

    if (!state) {
      throw new DriveItemDeselectedError('Drive item or indexing job was not found in workspace');
    }

    if (
      context?.leaseOwner &&
      state.job.leaseOwner &&
      state.job.leaseOwner !== context.leaseOwner
    ) {
      throw new StaleLeaseError('Worker lease lost during Drive sync execution');
    }

    if (state.job.cancelRequested || state.job.status === 'CANCELLED') {
      throw new JobCancelledError('Drive sync job cancelled at safe point');
    }

    if (state.job.pauseRequested || state.job.status === 'PAUSED') {
      throw new JobPausedError('Drive sync job paused at safe point');
    }

    if (state.integrationProvider !== 'GOOGLE_DRIVE' || state.integrationStatus !== 'ACTIVE') {
      throw new IntegrationDisconnectedError('Google Drive integration is not active');
    }

    if (!state.driveItem.selected) {
      throw new DriveItemDeselectedError('Google Drive item is not explicitly selected');
    }

    return state;
  }

  private async refreshAccessTokenOrRevoke(
    state: DriveSyncPolicyState,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    if (!state.encryptedRefreshToken) {
      const reason = 'Google Drive access token expired and no refresh token is available';
      await this.options.store.markDriveIntegrationRevoked({
        workspaceId: state.workspaceId,
        integrationId: state.integrationId,
        reason,
      });
      throw new DriveAuthError(reason);
    }

    const refreshToken = this.options.tokenEncryption.decrypt(
      state.encryptedRefreshToken,
      state.workspaceId,
    );

    try {
      const refreshed = await this.options.driveClient.refreshAccessToken(
        refreshToken,
        abortSignal,
      );
      const encryptedAccess = this.options.tokenEncryption.encrypt(
        refreshed.accessToken,
        state.workspaceId,
      );
      await this.options.store.persistRefreshedAccessToken({
        workspaceId: state.workspaceId,
        integrationId: state.integrationId,
        encryptedAccessToken: encryptedAccess.ciphertext,
        keyVersion: encryptedAccess.keyVersion,
        tokenExpiresAt: refreshed.expiresAt,
      });
      return refreshed.accessToken;
    } catch (error) {
      if (error instanceof DriveAuthError) {
        await this.options.store.markDriveIntegrationRevoked({
          workspaceId: state.workspaceId,
          integrationId: state.integrationId,
          reason: error.message,
        });
      }
      throw error;
    }
  }

  private async resolveActiveAccessToken(
    state: DriveSyncPolicyState,
    abortSignal?: AbortSignal,
  ): Promise<{ accessToken: string; didRefresh: boolean }> {
    const nowMs = this.nowFn().getTime();
    const needsRefresh =
      !state.encryptedAccessToken ||
      !state.tokenExpiresAt ||
      state.tokenExpiresAt.getTime() <= nowMs + TOKEN_REFRESH_SKEW_MS;

    if (needsRefresh) {
      const accessToken = await this.refreshAccessTokenOrRevoke(state, abortSignal);
      return { accessToken, didRefresh: true };
    }

    const accessToken = this.options.tokenEncryption.decrypt(
      state.encryptedAccessToken!,
      state.workspaceId,
    );
    return { accessToken, didRefresh: false };
  }

  private async fetchDocumentContent(
    accessToken: string,
    state: DriveSyncPolicyState,
    plan: Exclude<DriveExtractionPlan, { kind: 'skip' }>,
    abortSignal?: AbortSignal,
  ): Promise<DriveDownloadResult> {
    if (plan.kind === 'export') {
      return this.options.driveClient.exportFileText(
        accessToken,
        state.driveItem.externalFileId,
        plan.exportMimeType,
        {
          maxBytes: this.options.maxFileSizeBytes,
          abortSignal,
        },
      );
    }

    return this.options.driveClient.downloadFileMedia(accessToken, state.driveItem.externalFileId, {
      maxBytes: this.options.maxFileSizeBytes,
      abortSignal,
    });
  }

  async processDriveSync(
    rawPayload: unknown,
    context?: DriveSyncContext,
  ): Promise<DriveSyncProcessResult> {
    const payload = driveSyncJobPayloadSchema.parse(rawPayload);
    const state = await this.assertSafePoint(payload, context);

    const plan = resolveExtractionPlan(state.driveItem.kind, state.driveItem.mimeType);
    if (plan.kind === 'skip') {
      await this.options.store.appendJobLog(
        payload.indexingJobId,
        {
          timestamp: this.nowFn().toISOString(),
          level: 'info',
          event: 'drive_item_skipped',
          message: `Skipped Drive item "${state.driveItem.name}": ${plan.reason}`,
        },
        payload.workspaceId,
      );
      await this.options.store.completeDriveSyncSkipped({
        workspaceId: payload.workspaceId,
        driveItemId: payload.driveItemId,
        indexingJobId: payload.indexingJobId,
        reason: plan.reason,
        leaseOwner: context?.leaseOwner,
      });
      return {
        outcome: 'skipped',
        driveItemId: payload.driveItemId,
        syncStatus: 'SKIPPED',
        chunksWritten: 0,
        reason: plan.reason,
      };
    }

    if (
      plan.kind === 'media' &&
      state.driveItem.sizeBytes !== null &&
      state.driveItem.sizeBytes > this.options.maxFileSizeBytes
    ) {
      const reason = `Drive file size (${state.driveItem.sizeBytes} bytes) exceeds limit of ${this.options.maxFileSizeBytes} bytes`;
      await this.options.store.appendJobLog(
        payload.indexingJobId,
        {
          timestamp: this.nowFn().toISOString(),
          level: 'info',
          event: 'drive_item_skipped',
          message: `Skipped oversized Drive item "${state.driveItem.name}": ${reason}`,
        },
        payload.workspaceId,
      );
      await this.options.store.completeDriveSyncSkipped({
        workspaceId: payload.workspaceId,
        driveItemId: payload.driveItemId,
        indexingJobId: payload.indexingJobId,
        reason,
        leaseOwner: context?.leaseOwner,
      });
      return {
        outcome: 'skipped',
        driveItemId: payload.driveItemId,
        syncStatus: 'SKIPPED',
        chunksWritten: 0,
        reason,
      };
    }

    const { accessToken, didRefresh } = await this.resolveActiveAccessToken(
      state,
      context?.abortSignal,
    );

    await this.assertSafePoint(payload, context);

    let downloadResult: DriveDownloadResult;
    try {
      downloadResult = await this.fetchDocumentContent(
        accessToken,
        state,
        plan,
        context?.abortSignal,
      );
    } catch (error) {
      if (error instanceof DriveAuthError && !didRefresh && state.encryptedRefreshToken) {
        const refreshedToken = await this.refreshAccessTokenOrRevoke(state, context?.abortSignal);
        try {
          downloadResult = await this.fetchDocumentContent(
            refreshedToken,
            state,
            plan,
            context?.abortSignal,
          );
        } catch (retryError) {
          if (retryError instanceof DriveAuthError) {
            await this.options.store.markDriveIntegrationRevoked({
              workspaceId: state.workspaceId,
              integrationId: state.integrationId,
              reason: retryError.message,
            });
          }
          throw retryError;
        }
      } else {
        if (error instanceof DriveAuthError) {
          await this.options.store.markDriveIntegrationRevoked({
            workspaceId: state.workspaceId,
            integrationId: state.integrationId,
            reason: error.message,
          });
        }
        throw error;
      }
    }

    await this.assertSafePoint(payload, context);

    if (downloadResult.exceededMaxBytes) {
      const reason = `Drive file exceeded maximum download size (${this.options.maxFileSizeBytes} bytes)`;
      await this.options.store.appendJobLog(
        payload.indexingJobId,
        {
          timestamp: this.nowFn().toISOString(),
          level: 'info',
          event: 'drive_item_skipped',
          message: `Skipped oversized Drive item "${state.driveItem.name}": ${reason}`,
        },
        payload.workspaceId,
      );
      await this.options.store.completeDriveSyncSkipped({
        workspaceId: payload.workspaceId,
        driveItemId: payload.driveItemId,
        indexingJobId: payload.indexingJobId,
        reason,
        leaseOwner: context?.leaseOwner,
      });
      return {
        outcome: 'skipped',
        driveItemId: payload.driveItemId,
        syncStatus: 'SKIPPED',
        chunksWritten: 0,
        reason,
      };
    }

    if (containsBinaryNullBytes(downloadResult.buffer)) {
      const reason = 'Binary null bytes detected in Drive file content';
      await this.options.store.appendJobLog(
        payload.indexingJobId,
        {
          timestamp: this.nowFn().toISOString(),
          level: 'info',
          event: 'drive_item_skipped',
          message: `Skipped binary Drive item "${state.driveItem.name}": ${reason}`,
        },
        payload.workspaceId,
      );
      await this.options.store.completeDriveSyncSkipped({
        workspaceId: payload.workspaceId,
        driveItemId: payload.driveItemId,
        indexingJobId: payload.indexingJobId,
        reason,
        leaseOwner: context?.leaseOwner,
      });
      return {
        outcome: 'skipped',
        driveItemId: payload.driveItemId,
        syncStatus: 'SKIPPED',
        chunksWritten: 0,
        reason,
      };
    }

    const normalizedText = downloadResult.buffer
      .toString('utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    this.checkAbortSignal(context?.abortSignal);

    const redactedFull = redactSensitiveContent(normalizedText);
    const boundedText =
      redactedFull.length > this.options.maxExtractedChars
        ? redactedFull.slice(0, this.options.maxExtractedChars)
        : redactedFull;

    const contentHash = computeSha256(boundedText);
    const extractedTextPreview = boundedText.trim().slice(0, 500) || null;

    const chunks = splitBoundedDocumentChunks(boundedText, this.options.chunkMaxChars, () => {
      this.checkAbortSignal(context?.abortSignal);
    });

    await this.assertSafePoint(payload, context);

    await this.options.store.commitDriveDocumentChunks({
      workspaceId: payload.workspaceId,
      driveItemId: payload.driveItemId,
      indexingJobId: payload.indexingJobId,
      contentHash,
      extractedTextPreview,
      chunks,
      leaseOwner: context?.leaseOwner,
    });

    await this.options.store.appendJobLog(
      payload.indexingJobId,
      {
        timestamp: this.nowFn().toISOString(),
        level: 'info',
        event: 'drive_item_indexed',
        message: `Indexed Drive document "${state.driveItem.name}" into ${chunks.length} redacted chunk(s)`,
      },
      payload.workspaceId,
    );

    return {
      outcome: 'indexed',
      driveItemId: payload.driveItemId,
      syncStatus: 'INDEXED',
      chunksWritten: chunks.length,
    };
  }
}
