import { z } from 'zod';
import type {
  DocumentSourceTag,
  DriveBrowseItem,
  DriveBrowseResponse,
  DriveDocumentChunkSummary,
  DriveIntegrationSummary,
  DriveItemKind,
  DriveItemSummary,
  DriveOAuthStartResponse,
  DriveSourceType,
  DriveStatusResponse,
  DriveSyncStatus,
  ListDriveChunksResponse,
  ListDriveItemsResponse,
  TriggerDriveSyncResponse,
} from '@atlas/shared-types';
import { createPaginatedResponseSchema, integrationStatusSchema } from './github';
import { indexingJobSummarySchema } from './jobs';

const optionalQueryString = (max: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(max).optional(),
  );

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

export const documentSourceTagSchema: z.ZodType<DocumentSourceTag> = z.literal('document');

export const driveSourceTypeSchema: z.ZodType<DriveSourceType> = z.literal('GOOGLE_DRIVE_DOCUMENT');

export const driveItemKindSchema: z.ZodType<DriveItemKind> = z.enum(['FILE', 'FOLDER']);

export const driveSyncStatusSchema: z.ZodType<DriveSyncStatus> = z.enum([
  'PENDING',
  'INDEXED',
  'SKIPPED',
  'FAILED',
  'DISCONNECTED',
]);

/**
 * Request schema for starting Google Drive OAuth authorization inside a workspace.
 */
export const startDriveOAuthSchema = z.object({
  redirectUri: z.string().trim().url().max(2048).optional(),
});

/**
 * Request schema for completing the Google Drive OAuth callback exchange.
 */
export const completeDriveOAuthSchema = z.object({
  code: z.string().trim().min(1).max(2048),
  state: z.string().trim().min(1).max(2048),
  redirectUri: z.string().trim().url().max(2048).optional(),
});

/**
 * Query parameter schema for paginated live Google Drive browsing.
 */
export const browseDriveFilesQuerySchema = z.object({
  folderId: optionalQueryString(512),
  pageToken: optionalQueryString(2048),
  pageSize: queryIntWithDefault(1, 100, 25),
  search: optionalQueryString(200),
});

/**
 * Single Google Drive item descriptor submitted for explicit workspace selection.
 */
export const selectDriveItemInputSchema = z.object({
  externalFileId: z.string().trim().min(1).max(512),
  parentExternalId: z.string().trim().min(1).max(512).nullable().optional(),
  name: z.string().trim().min(1).max(512),
  mimeType: z.string().trim().min(1).max(255),
  kind: driveItemKindSchema.default('FILE'),
  webViewLink: z.string().trim().url().max(2048).nullable().optional(),
  modifiedTime: z.string().trim().min(1).max(100).nullable().optional(),
  md5Checksum: z.string().trim().min(1).max(128).nullable().optional(),
  sizeBytes: z.number().int().nonnegative().nullable().optional(),
});

/**
 * Request schema for explicitly opting Google Drive files/folders into a workspace catalog.
 * Bounded to at most 50 items per request to prevent implicit whole-Drive auto-import.
 */
export const selectDriveItemsSchema = z.object({
  items: z.array(selectDriveItemInputSchema).min(1).max(50),
  includeDirectChildren: z.boolean().optional(),
});

/**
 * Request schema for toggling explicit selection of a cataloged Google Drive item.
 */
export const updateDriveItemSelectionSchema = z.object({
  selected: z.boolean(),
  includeDirectChildren: z.boolean().optional(),
});

/**
 * Query parameter schema for listing cataloged workspace Google Drive items.
 */
export const listDriveItemsQuerySchema = z.object({
  page: queryIntWithDefault(1, undefined, 1),
  perPage: queryIntWithDefault(1, 100, 30),
  selectedOnly: optionalQueryBooleanSchema,
  search: optionalQueryString(200),
});

/**
 * Query parameter schema for listing extracted, redacted chunks of a selected Drive item.
 */
export const listDriveChunksQuerySchema = z.object({
  limit: queryIntWithDefault(1, 200, 50),
});

export const driveOAuthStartResponseSchema: z.ZodType<DriveOAuthStartResponse> = z.object({
  authorizeUrl: z.string().url(),
  state: z.string().min(1),
  expiresAt: z.string().min(1),
});

export const driveIntegrationSummarySchema: z.ZodType<DriveIntegrationSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: z.literal('GOOGLE_DRIVE'),
  providerAccountId: z.string().min(1),
  providerLogin: z.string().min(1),
  status: integrationStatusSchema,
  scopes: z.array(z.string()),
  connectedByUserId: z.string().nullable(),
  disconnectedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const driveStatusResponseSchema: z.ZodType<DriveStatusResponse> = z.object({
  connected: z.boolean(),
  integration: driveIntegrationSummarySchema.nullable(),
  selectedItemCount: z.number().int().min(0),
  totalItemCount: z.number().int().min(0),
});

export const driveBrowseItemSchema: z.ZodType<DriveBrowseItem> = z.object({
  externalFileId: z.string().min(1),
  parentExternalId: z.string().nullable(),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  kind: driveItemKindSchema,
  webViewLink: z.string().nullable(),
  modifiedTime: z.string().nullable(),
  md5Checksum: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  selected: z.boolean(),
  existingItemId: z.string().nullable(),
  syncStatus: driveSyncStatusSchema.nullable(),
});

export const driveBrowseResponseSchema: z.ZodType<DriveBrowseResponse> = z.object({
  items: z.array(driveBrowseItemSchema),
  nextPageToken: z.string().nullable(),
});

export const driveItemSummarySchema: z.ZodType<DriveItemSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  integrationId: z.string().min(1),
  externalFileId: z.string().min(1),
  parentExternalId: z.string().nullable(),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  kind: driveItemKindSchema,
  sourceTag: documentSourceTagSchema,
  sourceType: driveSourceTypeSchema,
  webViewLink: z.string().nullable(),
  modifiedTime: z.string().nullable(),
  md5Checksum: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  selected: z.boolean(),
  selectedByUserId: z.string().nullable(),
  selectedAt: z.string().nullable(),
  deselectedAt: z.string().nullable(),
  syncStatus: driveSyncStatusSchema,
  contentHash: z.string().nullable(),
  extractedTextPreview: z.string().nullable(),
  errorMessage: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const driveDocumentChunkSummarySchema: z.ZodType<DriveDocumentChunkSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  driveItemId: z.string().min(1),
  sourceTag: documentSourceTagSchema,
  sourceType: driveSourceTypeSchema,
  chunkIndex: z.number().int().nonnegative(),
  content: z.string(),
  contentHash: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
});

export const triggerDriveSyncResponseSchema: z.ZodType<TriggerDriveSyncResponse> = z.object({
  item: driveItemSummarySchema,
  job: indexingJobSummarySchema,
  deduplicated: z.boolean(),
});

export const listDriveItemsResponseSchema: z.ZodType<ListDriveItemsResponse> =
  createPaginatedResponseSchema(driveItemSummarySchema);

export const listDriveChunksResponseSchema: z.ZodType<ListDriveChunksResponse> = z.object({
  item: driveItemSummarySchema,
  items: z.array(driveDocumentChunkSummarySchema),
  total: z.number().int().min(0),
});

export type StartDriveOAuthInput = z.input<typeof startDriveOAuthSchema>;
export type CompleteDriveOAuthInput = z.input<typeof completeDriveOAuthSchema>;
export type BrowseDriveFilesQuery = z.infer<typeof browseDriveFilesQuerySchema>;
export type SelectDriveItemInput = z.input<typeof selectDriveItemInputSchema>;
export type SelectDriveItemsInput = z.input<typeof selectDriveItemsSchema>;
export type UpdateDriveItemSelectionInput = z.input<typeof updateDriveItemSelectionSchema>;
export type ListDriveItemsQuery = z.infer<typeof listDriveItemsQuerySchema>;
export type ListDriveChunksQuery = z.infer<typeof listDriveChunksQuerySchema>;
