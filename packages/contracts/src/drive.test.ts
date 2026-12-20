import { describe, expect, it } from 'vitest';
import {
  browseDriveFilesQuerySchema,
  completeDriveOAuthSchema,
  documentSourceTagSchema,
  driveBrowseResponseSchema,
  driveDocumentChunkSummarySchema,
  driveIntegrationSummarySchema,
  driveItemKindSchema,
  driveItemSummarySchema,
  driveOAuthStartResponseSchema,
  driveSourceTypeSchema,
  driveStatusResponseSchema,
  driveSyncStatusSchema,
  integrationProviderSchema,
  listDriveChunksQuerySchema,
  listDriveChunksResponseSchema,
  listDriveItemsQuerySchema,
  listDriveItemsResponseSchema,
  selectDriveItemsSchema,
  startDriveOAuthSchema,
  triggerDriveSyncResponseSchema,
  updateDriveItemSelectionSchema,
} from './index';

describe('drive contracts', () => {
  it('enforces document-only provenance tags and GOOGLE_DRIVE provider', () => {
    expect(integrationProviderSchema.parse('GITHUB')).toBe('GITHUB');
    expect(integrationProviderSchema.parse('GOOGLE_DRIVE')).toBe('GOOGLE_DRIVE');
    expect(documentSourceTagSchema.parse('document')).toBe('document');
    expect(() => documentSourceTagSchema.parse('code')).toThrow();
    expect(driveSourceTypeSchema.parse('GOOGLE_DRIVE_DOCUMENT')).toBe('GOOGLE_DRIVE_DOCUMENT');
    expect(() => driveSourceTypeSchema.parse('GITHUB_CODE')).toThrow();

    expect(driveItemKindSchema.parse('FILE')).toBe('FILE');
    expect(driveItemKindSchema.parse('FOLDER')).toBe('FOLDER');
    expect(driveSyncStatusSchema.parse('INDEXED')).toBe('INDEXED');
    expect(driveSyncStatusSchema.parse('DISCONNECTED')).toBe('DISCONNECTED');
  });

  it('validates OAuth start and callback schemas', () => {
    expect(startDriveOAuthSchema.parse({})).toEqual({});
    expect(
      startDriveOAuthSchema.parse({
        redirectUri: '  http://localhost:3000/workspaces/ws_1/drive  ',
      }),
    ).toEqual({
      redirectUri: 'http://localhost:3000/workspaces/ws_1/drive',
    });
    expect(() => startDriveOAuthSchema.parse({ redirectUri: 'invalid-url' })).toThrow();

    expect(
      completeDriveOAuthSchema.parse({
        code: '  4/0AeaYSH_code  ',
        state: '  signed.state.value  ',
      }),
    ).toEqual({
      code: '4/0AeaYSH_code',
      state: 'signed.state.value',
    });
    expect(() => completeDriveOAuthSchema.parse({ code: '', state: 's' })).toThrow();
    expect(() => completeDriveOAuthSchema.parse({ code: 'c', state: '   ' })).toThrow();
  });

  it('validates browse, item listing, and chunk listing queries with bounds', () => {
    expect(browseDriveFilesQuerySchema.parse({})).toEqual({
      pageSize: 25,
    });
    expect(
      browseDriveFilesQuerySchema.parse({
        folderId: '  folder_123  ',
        pageToken: '  next_tok  ',
        pageSize: '50',
        search: '  runbook  ',
      }),
    ).toEqual({
      folderId: 'folder_123',
      pageToken: 'next_tok',
      pageSize: 50,
      search: 'runbook',
    });
    expect(() => browseDriveFilesQuerySchema.parse({ pageSize: 101 })).toThrow();
    expect(() => browseDriveFilesQuerySchema.parse({ pageSize: 0 })).toThrow();

    expect(listDriveItemsQuerySchema.parse({})).toEqual({
      page: 1,
      perPage: 30,
    });
    expect(
      listDriveItemsQuerySchema.parse({
        page: '2',
        perPage: '20',
        selectedOnly: 'true',
        search: '  postmortem  ',
      }),
    ).toEqual({
      page: 2,
      perPage: 20,
      selectedOnly: true,
      search: 'postmortem',
    });
    expect(() => listDriveItemsQuerySchema.parse({ perPage: 101 })).toThrow();

    expect(listDriveChunksQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listDriveChunksQuerySchema.parse({ limit: '100' })).toEqual({ limit: 100 });
    expect(() => listDriveChunksQuerySchema.parse({ limit: 201 })).toThrow();
  });

  it('enforces explicit bounded item selection (1..50 items)', () => {
    expect(() => selectDriveItemsSchema.parse({ items: [] })).toThrow();
    expect(() =>
      selectDriveItemsSchema.parse({
        items: Array.from({ length: 51 }, (_, index) => ({
          externalFileId: `file_${index}`,
          name: `doc-${index}.md`,
          mimeType: 'text/markdown',
          kind: 'FILE',
        })),
      }),
    ).toThrow();

    const parsed = selectDriveItemsSchema.parse({
      items: [
        {
          externalFileId: 'drive_file_1',
          parentExternalId: null,
          name: 'Incident Runbook.md',
          mimeType: 'text/markdown',
          kind: 'FILE',
          sizeBytes: 1024,
        },
      ],
    });
    expect(parsed.items).toHaveLength(1);
    expect(updateDriveItemSelectionSchema.parse({ selected: false })).toEqual({ selected: false });
  });

  it('validates Drive status, browse, item, chunk, and sync response schemas', () => {
    const now = '2026-12-19T00:00:00.000Z';

    const integration = driveIntegrationSummarySchema.parse({
      id: 'int_drv_1',
      workspaceId: 'ws_1',
      provider: 'GOOGLE_DRIVE',
      providerAccountId: 'perm_123',
      providerLogin: 'user@example.com',
      status: 'ACTIVE',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      connectedByUserId: 'usr_1',
      disconnectedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(() =>
      driveIntegrationSummarySchema.parse({
        ...integration,
        provider: 'GITHUB',
      }),
    ).toThrow();

    expect(
      driveStatusResponseSchema.parse({
        connected: true,
        integration,
        selectedItemCount: 1,
        totalItemCount: 2,
      }).connected,
    ).toBe(true);

    expect(
      driveOAuthStartResponseSchema.parse({
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=cid&state=st',
        state: 'st',
        expiresAt: now,
      }).state,
    ).toBe('st');

    const item = driveItemSummarySchema.parse({
      id: 'drv_item_1',
      workspaceId: 'ws_1',
      integrationId: integration.id,
      externalFileId: 'file_1',
      parentExternalId: null,
      name: 'Incident Runbook',
      mimeType: 'application/vnd.google-apps.document',
      kind: 'FILE',
      sourceTag: 'document',
      sourceType: 'GOOGLE_DRIVE_DOCUMENT',
      webViewLink: 'https://docs.google.com/document/d/file_1/edit',
      modifiedTime: now,
      md5Checksum: null,
      sizeBytes: 4096,
      selected: true,
      selectedByUserId: 'usr_1',
      selectedAt: now,
      deselectedAt: null,
      syncStatus: 'INDEXED',
      contentHash: 'sha256_hash',
      extractedTextPreview: 'Step 1: Check logs.',
      errorMessage: null,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    expect(() =>
      driveItemSummarySchema.parse({
        ...item,
        sourceTag: 'code',
      }),
    ).toThrow();

    const chunk = driveDocumentChunkSummarySchema.parse({
      id: 'drv_chunk_1',
      workspaceId: 'ws_1',
      driveItemId: item.id,
      sourceTag: 'document',
      sourceType: 'GOOGLE_DRIVE_DOCUMENT',
      chunkIndex: 0,
      content: 'Step 1: Check logs with [REDACTED].',
      contentHash: 'sha256_chunk',
      byteSize: 37,
      createdAt: now,
    });

    expect(
      driveBrowseResponseSchema.parse({
        items: [
          {
            externalFileId: 'file_1',
            parentExternalId: null,
            name: 'Incident Runbook',
            mimeType: 'application/vnd.google-apps.document',
            kind: 'FILE',
            webViewLink: 'https://docs.google.com/document/d/file_1/edit',
            modifiedTime: now,
            md5Checksum: null,
            sizeBytes: 4096,
            selected: true,
            existingItemId: item.id,
            syncStatus: 'INDEXED',
          },
        ],
        nextPageToken: null,
      }).items,
    ).toHaveLength(1);

    expect(
      listDriveItemsResponseSchema.parse({
        items: [item],
        page: 1,
        perPage: 30,
        total: 1,
        totalPages: 1,
      }).items,
    ).toHaveLength(1);

    expect(
      listDriveChunksResponseSchema.parse({
        item,
        items: [chunk],
        total: 1,
      }).total,
    ).toBe(1);

    expect(
      triggerDriveSyncResponseSchema.parse({
        item,
        job: {
          id: 'job_drv_1',
          workspaceId: 'ws_1',
          repositoryId: null,
          syncRunId: null,
          driveItemId: item.id,
          jobType: 'DRIVE_SYNC',
          status: 'QUEUED',
          commitSha: null,
          branch: null,
          idempotencyKey: 'ws_1:drive:drv_item_1:DRIVE_SYNC',
          dispatchGeneration: 0,
          bullmqJobId: 'job_drv_1:g0',
          attempts: 0,
          maxAttempts: 4,
          pauseRequested: false,
          cancelRequested: false,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          isPermanentFailure: false,
          logs: [],
          queuedAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
        deduplicated: false,
      }).job.jobType,
    ).toBe('DRIVE_SYNC');
  });
});
