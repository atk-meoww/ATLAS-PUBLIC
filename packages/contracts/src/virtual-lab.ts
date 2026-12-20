import { z } from 'zod';
import type {
  DecideVirtualLabActionResponse,
  KaliOfficialGuidanceResponse,
  KaliOfficialLink,
  ListVirtualLabActionsResponse,
  ListVirtualLabPlansResponse,
  ListVirtualLabSnapshotsResponse,
  VerifyVirtualLabConsentResponse,
  VirtualLabActionRequestSummary,
  VirtualLabActionStatus,
  VirtualLabActionType,
  VirtualLabHostResourcesResponse,
  VirtualLabHypervisorInfo,
  VirtualLabNetworkMode,
  VirtualLabPreviewHashInput,
  VirtualLabSafeNetworkMode,
  VirtualLabSha256VerifyResponse,
  VirtualLabSnapshotSummary,
  VirtualLabVmPlanDetail,
  VirtualLabVmPlanSummary,
  VirtualLabVmStatus,
} from '@atlas/shared-types';
import { hasDisallowedControlChar } from './path-safety';

/**
 * Strict identifier pattern for VM names and snapshot names.
 * Requires an alphanumeric first character and permits only `[A-Za-z0-9._-]` up to 63 chars
 * to prevent VBoxManage flag injection (e.g. leading `-`) and shell/path metacharacters.
 */
export const VIRTUAL_LAB_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (value) =>
      value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
    z.string().trim().min(1).max(max).optional(),
  );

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

const sha256HexSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, {
    message: 'Value must be a valid 64-character SHA-256 hex digest',
  });

const virtualLabIdentifierSchema = (fieldName: string) =>
  z
    .string()
    .trim()
    .regex(VIRTUAL_LAB_NAME_PATTERN, {
      message: `${fieldName} must start with an alphanumeric character and contain only letters, numbers, '.', '_', or '-' (max 63 chars)`,
    });

export const virtualLabNetworkModeSchema: z.ZodType<VirtualLabNetworkMode> = z.enum([
  'NAT',
  'HOST_ONLY',
  'INTERNAL',
  'BRIDGED',
]);

export const virtualLabSafeNetworkModeSchema: z.ZodType<VirtualLabSafeNetworkMode> = z.enum([
  'NAT',
  'HOST_ONLY',
  'INTERNAL',
]);

export const virtualLabVmStatusSchema: z.ZodType<VirtualLabVmStatus> = z.enum([
  'DRAFT',
  'PROVISIONING',
  'READY',
  'RUNNING',
  'STOPPED',
  'ERROR',
  'DELETED',
]);

export const virtualLabActionTypeSchema: z.ZodType<VirtualLabActionType> = z.enum([
  'CREATE_VM',
  'CREATE_SNAPSHOT',
  'MODIFY_VM',
  'START_VM',
  'STOP_VM',
  'DELETE_VM',
]);

export const virtualLabActionStatusSchema: z.ZodType<VirtualLabActionStatus> = z.enum([
  'PENDING_CONSENT',
  'APPROVED',
  'DENIED',
  'EXECUTED',
  'FAILED',
  'EXPIRED',
]);

/**
 * Request schema for creating a Virtual Lab VM plan.
 * Defaults networkMode to 'NAT' and strictly forbids 'BRIDGED' during creation.
 */
export const createVirtualLabPlanSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.includes('\0') && !hasDisallowedControlChar(value, false), {
      message: 'name must not contain null bytes or control characters',
    }),
  vmName: virtualLabIdentifierSchema('vmName'),
  guestOs: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, {
      message: 'guestOs contains invalid characters',
    })
    .default('Debian_64'),
  cpuCount: z.coerce.number().int().min(1).max(16).default(2),
  memoryMb: z.coerce.number().int().min(512).max(65536).default(4096),
  diskGb: z.coerce.number().int().min(10).max(2048).default(40),
  networkMode: virtualLabSafeNetworkModeSchema.default('NAT'),
  notes: optionalTrimmedString(2000),
});

/**
 * Dedicated confirmation schema required before switching a VM plan to BRIDGED networking.
 */
export const confirmVirtualLabBridgedSchema = z.object({
  confirmBridged: z.literal(true),
  acknowledgeWarning: z.literal(true),
});

/**
 * Request schema for recording a Virtual Lab VM snapshot.
 */
export const createVirtualLabSnapshotSchema = z.object({
  snapshotName: virtualLabIdentifierSchema('snapshotName'),
  description: optionalTrimmedString(1000),
  actionRequestId: optionalTrimmedString(128),
});

/**
 * Bounded VM hardware/network modifications allowed on MODIFY_VM action requests.
 */
export const virtualLabModifySpecsSchema = z
  .object({
    cpuCount: z.coerce.number().int().min(1).max(16).optional(),
    memoryMb: z.coerce.number().int().min(512).max(65536).optional(),
    networkMode: virtualLabNetworkModeSchema.optional(),
  })
  .refine(
    (specs) =>
      specs.cpuCount !== undefined ||
      specs.memoryMb !== undefined ||
      specs.networkMode !== undefined,
    {
      message: 'modifySpecs must specify at least one of cpuCount, memoryMb, or networkMode',
    },
  );

/**
 * Request schema for creating a consent-gated Virtual Lab VM action request.
 * Command arguments are generated exclusively server-side (never client-supplied).
 */
export const createVirtualLabActionSchema = z
  .object({
    planId: z.string().trim().min(1).max(128),
    deviceId: z.string().trim().min(1).max(128),
    actionType: virtualLabActionTypeSchema,
    snapshotName: virtualLabIdentifierSchema('snapshotName').optional(),
    modifySpecs: virtualLabModifySpecsSchema.optional(),
    note: optionalTrimmedString(1000),
  })
  .superRefine((data, ctx) => {
    if (data.actionType === 'CREATE_SNAPSHOT' && !data.snapshotName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['snapshotName'],
        message: 'snapshotName is required for CREATE_SNAPSHOT actions',
      });
    }
    if (data.actionType !== 'CREATE_SNAPSHOT' && data.snapshotName !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['snapshotName'],
        message: `snapshotName is only permitted for CREATE_SNAPSHOT actions, not ${data.actionType}`,
      });
    }
    if (data.actionType === 'MODIFY_VM' && !data.modifySpecs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['modifySpecs'],
        message: 'modifySpecs is required for MODIFY_VM actions',
      });
    }
    if (data.actionType !== 'MODIFY_VM' && data.modifySpecs !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['modifySpecs'],
        message: `modifySpecs is only permitted for MODIFY_VM actions, not ${data.actionType}`,
      });
    }
  });

/**
 * Request schema for explicitly approving or denying a pending Virtual Lab VM action request.
 */
export const decideVirtualLabActionSchema = z.object({
  decision: z.enum(['approve', 'deny']),
  reason: optionalTrimmedString(2000),
});

export const listVirtualLabPlansQuerySchema = z.object({
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    virtualLabVmStatusSchema.optional(),
  ),
  limit: queryIntWithDefault(1, 100, 50),
});

export const listVirtualLabActionsQuerySchema = z.object({
  planId: optionalTrimmedString(128),
  deviceId: optionalTrimmedString(128),
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    virtualLabActionStatusSchema.optional(),
  ),
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * Canonical input object hashed to compute previewSha256 across NestJS API and Python Local Agent.
 */
export const virtualLabPreviewHashInputSchema: z.ZodType<VirtualLabPreviewHashInput> = z.object({
  actionType: virtualLabActionTypeSchema,
  planId: z.string().trim().min(1).max(128),
  vmName: virtualLabIdentifierSchema('vmName'),
  networkMode: virtualLabNetworkModeSchema,
  commandArgs: z.array(
    z
      .string()
      .min(1)
      .max(256)
      .refine((arg) => !arg.includes('\0') && !hasDisallowedControlChar(arg, false), {
        message: 'commandArgs must not contain null bytes or control characters',
      }),
  ),
});

/**
 * Device-authenticated schema for verifying and consuming a single-use Virtual Lab consent token.
 */
export const virtualLabDeviceVerifyConsentSchema = z.object({
  consentToken: z.string().trim().min(1).max(512),
  previewSha256: sha256HexSchema,
});

/**
 * Device-authenticated schema for reporting final VBoxManage execution results for an approved Virtual Lab action.
 */
export const virtualLabDeviceCompleteActionSchema = z.object({
  consentToken: z.string().trim().min(1).max(512),
  previewSha256: sha256HexSchema,
  executionStatus: z.enum(['EXECUTED', 'FAILED']).default('EXECUTED'),
  exitCode: z.number().int().min(-255).max(65535).nullable().optional(),
  stdout: z.string().max(262144).nullable().optional(),
  stderr: z.string().max(262144).nullable().optional(),
  errorMessage: optionalTrimmedString(4000),
  snapshotId: optionalTrimmedString(128),
});

/**
 * Read-only Local Agent request schema for inspecting host CPU, memory, disk, and hypervisor availability.
 */
export const virtualLabHostResourcesRequestSchema = z.object({
  targetPath: optionalTrimmedString(1024),
});

/**
 * Read-only Local Agent request schema for verifying an ISO/artifact SHA-256 against a user-supplied digest.
 */
export const virtualLabVerifySha256RequestSchema = z.object({
  repositoryId: optionalTrimmedString(128),
  filePath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .refine((value) => !value.includes('\0') && !hasDisallowedControlChar(value, false), {
      message: 'filePath must not contain null bytes or control characters',
    }),
  expectedSha256: sha256HexSchema.transform((value) => value.toLowerCase()),
});

export const virtualLabVmPlanSummarySchema: z.ZodType<VirtualLabVmPlanSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  createdByUserId: z.string().min(1),
  name: z.string().min(1),
  vmName: virtualLabIdentifierSchema('vmName'),
  guestOs: z.string().min(1),
  cpuCount: z.number().int().min(1).max(16),
  memoryMb: z.number().int().min(512).max(65536),
  diskGb: z.number().int().min(10).max(2048),
  networkMode: virtualLabNetworkModeSchema,
  status: virtualLabVmStatusSchema,
  bridgedWarningAccepted: z.boolean(),
  bridgedConfirmedByUserId: z.string().nullable(),
  bridgedConfirmedAt: z.string().nullable(),
  lastHypervisorCheckAt: z.string().nullable(),
  notes: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const virtualLabSnapshotSummarySchema: z.ZodType<VirtualLabSnapshotSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  planId: z.string().min(1),
  snapshotName: virtualLabIdentifierSchema('snapshotName'),
  description: z.string().nullable(),
  createdByUserId: z.string().min(1),
  actionRequestId: z.string().nullable(),
  createdAt: z.string().min(1),
});

export const virtualLabActionRequestSummarySchema: z.ZodType<VirtualLabActionRequestSummary> =
  z.object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    planId: z.string().min(1),
    deviceId: z.string().min(1),
    requestedByUserId: z.string().min(1),
    actionType: virtualLabActionTypeSchema,
    status: virtualLabActionStatusSchema,
    commandArgs: z.array(z.string()),
    previewText: z.string().min(1),
    previewSha256: sha256HexSchema,
    consentExpiresAt: z.string().nullable(),
    decidedByUserId: z.string().nullable(),
    decidedAt: z.string().nullable(),
    decisionReason: z.string().nullable(),
    executedAt: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    stdout: z.string().nullable(),
    stderr: z.string().nullable(),
    errorMessage: z.string().nullable(),
    snapshotId: z.string().nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  });

export const virtualLabVmPlanDetailSchema: z.ZodType<VirtualLabVmPlanDetail> = z.object({
  plan: virtualLabVmPlanSummarySchema,
  snapshots: z.array(virtualLabSnapshotSummarySchema),
  actions: z.array(virtualLabActionRequestSummarySchema),
});

export const listVirtualLabPlansResponseSchema: z.ZodType<ListVirtualLabPlansResponse> = z.object({
  items: z.array(virtualLabVmPlanSummarySchema),
  total: z.number().int().min(0),
});

export const listVirtualLabSnapshotsResponseSchema: z.ZodType<ListVirtualLabSnapshotsResponse> =
  z.object({
    items: z.array(virtualLabSnapshotSummarySchema),
    total: z.number().int().min(0),
  });

export const listVirtualLabActionsResponseSchema: z.ZodType<ListVirtualLabActionsResponse> =
  z.object({
    items: z.array(virtualLabActionRequestSummarySchema),
    total: z.number().int().min(0),
  });

export const decideVirtualLabActionResponseSchema: z.ZodType<DecideVirtualLabActionResponse> =
  z.object({
    action: virtualLabActionRequestSummarySchema,
    consentToken: z.string().nullable(),
  });

export const verifyVirtualLabConsentResponseSchema: z.ZodType<VerifyVirtualLabConsentResponse> =
  z.object({
    approved: z.boolean(),
    action: virtualLabActionRequestSummarySchema,
    plan: virtualLabVmPlanSummarySchema,
    snapshotCount: z.number().int().min(0),
  });

export const kaliOfficialLinkSchema: z.ZodType<KaliOfficialLink> = z.object({
  label: z.string().min(1),
  url: z.string().url(),
  purpose: z.string().min(1),
});

export const kaliOfficialGuidanceResponseSchema: z.ZodType<KaliOfficialGuidanceResponse> = z.object(
  {
    officialLinks: z.array(kaliOfficialLinkSchema).min(1),
    checksumVerificationSteps: z.array(z.string().min(1)).min(1),
    gpgSignatureVerificationSteps: z.array(z.string().min(1)).min(1),
    securityNotice: z.string().min(1),
  },
);

export const virtualLabHypervisorInfoSchema: z.ZodType<VirtualLabHypervisorInfo> = z.object({
  virtualBoxAvailable: z.boolean(),
  vboxManagePath: z.string().nullable(),
  vboxManageVersion: z.string().nullable(),
  hyperVAvailable: z.boolean().nullable(),
  hyperVStatus: z.string().nullable(),
});

export const virtualLabHostResourcesResponseSchema: z.ZodType<VirtualLabHostResourcesResponse> =
  z.object({
    platform: z.string().min(1),
    cpuCores: z.number().int().min(0),
    totalMemoryMb: z.number().int().min(0),
    availableMemoryMb: z.number().int().min(0),
    freeDiskGb: z.number().min(0),
    totalDiskGb: z.number().min(0),
    hypervisor: virtualLabHypervisorInfoSchema,
    warnings: z.array(z.string()),
    checkedAt: z.string().min(1),
  });

export const virtualLabSha256VerifyResponseSchema: z.ZodType<VirtualLabSha256VerifyResponse> =
  z.object({
    filePath: z.string().min(1),
    sizeBytes: z.number().int().min(0),
    actualSha256: sha256HexSchema,
    expectedSha256: sha256HexSchema,
    matches: z.boolean(),
  });

export type CreateVirtualLabPlanInput = z.input<typeof createVirtualLabPlanSchema>;
export type ConfirmVirtualLabBridgedInput = z.input<typeof confirmVirtualLabBridgedSchema>;
export type CreateVirtualLabSnapshotInput = z.input<typeof createVirtualLabSnapshotSchema>;
export type VirtualLabModifySpecsInput = z.input<typeof virtualLabModifySpecsSchema>;
export type CreateVirtualLabActionInput = z.input<typeof createVirtualLabActionSchema>;
export type DecideVirtualLabActionInput = z.input<typeof decideVirtualLabActionSchema>;
export type ListVirtualLabPlansQuery = z.infer<typeof listVirtualLabPlansQuerySchema>;
export type ListVirtualLabActionsQuery = z.infer<typeof listVirtualLabActionsQuerySchema>;
export type VirtualLabDeviceVerifyConsentInput = z.input<
  typeof virtualLabDeviceVerifyConsentSchema
>;
export type VirtualLabDeviceCompleteActionInput = z.input<
  typeof virtualLabDeviceCompleteActionSchema
>;
export type VirtualLabHostResourcesRequestInput = z.input<
  typeof virtualLabHostResourcesRequestSchema
>;
export type VirtualLabVerifySha256RequestInput = z.input<
  typeof virtualLabVerifySha256RequestSchema
>;
