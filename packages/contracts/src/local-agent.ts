import { z } from 'zod';
import type {
  CreatePairingCodeResponse,
  DecideLocalActionResponse,
  ExchangePairingCodeResponse,
  ListLocalActionsResponse,
  ListLocalAllowlistResponse,
  ListLocalDevicesResponse,
  LocalActionStatus,
  LocalActionType,
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceSessionResponse,
  LocalDeviceStatus,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  VerifyLocalConsentResponse,
} from '@atlas/shared-types';
import { hasDisallowedControlChar, validateRelativeRepoPath } from './path-safety';

export const MAX_LOCAL_WRITE_CONTENT_BYTES = 524288;
export const DEFAULT_LOCAL_AGENT_PORT = 4765;

const WINDOWS_DRIVE_PREFIX_PATTERN = /^([A-Za-z]):/;

export type LocalAllowlistPathValidationResult =
  { valid: true; normalizedPath: string } | { valid: false; reason: string };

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

/**
 * Validates and normalizes an absolute local directory path for the Python Local Agent allowlist.
 * Rejects empty strings, relative paths, `..` or `.` segments, root-only paths (`/` or `C:\`),
 * UNC/device paths (`\\server\share`, `//server/share`, `\\.\...`), `.git` segments, control chars, and null bytes.
 */
export function validateLocalAllowlistDirectoryPath(
  rawPath: string,
): LocalAllowlistPathValidationResult {
  if (typeof rawPath !== 'string') {
    return { valid: false, reason: 'Local directory path must be a non-empty string' };
  }

  if (rawPath.includes('\0') || hasDisallowedControlChar(rawPath, false)) {
    return {
      valid: false,
      reason: 'Local directory path contains null byte or control characters',
    };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Local directory path must not be empty' };
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return {
      valid: false,
      reason: `UNC and device paths are not permitted in allowlist: ${trimmed}`,
    };
  }

  const driveMatch = WINDOWS_DRIVE_PREFIX_PATTERN.exec(trimmed);
  if (driveMatch) {
    const driveLetter = driveMatch[1]!.toUpperCase();
    const afterColon = trimmed.slice(2);
    if (!afterColon.startsWith('\\') && !afterColon.startsWith('/')) {
      return {
        valid: false,
        reason: `Drive-relative Windows paths are not permitted: ${trimmed}`,
      };
    }

    const stripped = afterColon.replace(/[\\/]+$/, '');
    if (!stripped) {
      return {
        valid: false,
        reason: `Root drive paths cannot be allowlisted: ${trimmed}`,
      };
    }

    const segments = stripped.slice(1).split(/[\\/]/);
    for (const segment of segments) {
      if (!segment || segment === '.') {
        return {
          valid: false,
          reason: `Local directory path contains empty or '.' segment: ${trimmed}`,
        };
      }
      if (segment === '..') {
        return {
          valid: false,
          reason: `Path traversal segment '..' is not permitted: ${trimmed}`,
        };
      }
      if (segment.toLowerCase() === '.git') {
        return {
          valid: false,
          reason: `.git metadata directories cannot be allowlisted: ${trimmed}`,
        };
      }
    }

    return {
      valid: true,
      normalizedPath: `${driveLetter}:\\${segments.join('\\')}`,
    };
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.includes('\\')) {
      return {
        valid: false,
        reason: `POSIX allowlist path must not contain backslashes: ${trimmed}`,
      };
    }

    const stripped = trimmed.replace(/\/+$/, '');
    if (!stripped) {
      return {
        valid: false,
        reason: 'Root directory "/" cannot be allowlisted',
      };
    }

    const segments = stripped.slice(1).split('/');
    for (const segment of segments) {
      if (!segment || segment === '.') {
        return {
          valid: false,
          reason: `Local directory path contains empty or '.' segment: ${trimmed}`,
        };
      }
      if (segment === '..') {
        return {
          valid: false,
          reason: `Path traversal segment '..' is not permitted: ${trimmed}`,
        };
      }
      if (segment.toLowerCase() === '.git') {
        return {
          valid: false,
          reason: `.git metadata directories cannot be allowlisted: ${trimmed}`,
        };
      }
    }

    return {
      valid: true,
      normalizedPath: `/${segments.join('/')}`,
    };
  }

  return {
    valid: false,
    reason: `Allowlist path must be an absolute POSIX or Windows drive path: ${trimmed}`,
  };
}

export const localCapabilitySchema: z.ZodType<LocalCapability> = z.enum([
  'read',
  'file_write',
  'run_tests',
  'install_package',
  'shell_command',
  'vm_manage',
]);

export const localDeviceStatusSchema: z.ZodType<LocalDeviceStatus> = z.enum([
  'PENDING_PAIRING',
  'ACTIVE',
  'REVOKED',
  'EXPIRED',
]);

export const localActionTypeSchema: z.ZodType<LocalActionType> = z.enum([
  'READ_FILE',
  'LIST_DIRECTORY',
  'GIT_STATUS',
  'FILE_WRITE',
  'RUN_TESTS',
  'INSTALL_PACKAGE',
  'SHELL_COMMAND',
]);

export const localActionStatusSchema: z.ZodType<LocalActionStatus> = z.enum([
  'PENDING_CONSENT',
  'APPROVED',
  'DENIED',
  'EXECUTED',
  'FAILED',
  'EXPIRED',
]);

/**
 * Request schema for generating a short-lived Local Agent pairing code in a workspace.
 */
export const createPairingCodeSchema = z.object({
  deviceName: z.string().trim().min(1).max(120),
  capabilities: z
    .array(localCapabilitySchema)
    .min(1)
    .max(6)
    .default(['read'])
    .transform((caps) => Array.from(new Set(caps))),
});

/**
 * Request schema for exchanging a single-use pairing code for a scoped expiring device token.
 * Enforces a non-privileged loopback port in 1024..65535 (default 4765).
 */
export const exchangePairingCodeSchema = z.object({
  pairingCode: z.string().trim().min(8).max(256),
  deviceName: optionalTrimmedString(120),
  platform: z.string().trim().min(1).max(64),
  agentVersion: z.string().trim().min(1).max(64),
  loopbackPort: z.coerce.number().int().min(1024).max(65535).default(DEFAULT_LOCAL_AGENT_PORT),
});

/**
 * Request schema for approving a local directory allowlist entry tied to a selected GitHub repository.
 */
export const createAllowlistEntrySchema = z.object({
  repositoryId: z.string().trim().min(1).max(128),
  localPath: z
    .string()
    .min(1)
    .max(1024)
    .superRefine((value, ctx) => {
      const result = validateLocalAllowlistDirectoryPath(value);
      if (!result.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: result.reason,
        });
      }
    })
    .transform((value) => {
      const result = validateLocalAllowlistDirectoryPath(value);
      return result.valid ? result.normalizedPath : value.trim();
    }),
});

const ACTION_TYPES_ALLOWING_ROOT_DOT: ReadonlySet<LocalActionType> = new Set([
  'LIST_DIRECTORY',
  'GIT_STATUS',
  'RUN_TESTS',
  'INSTALL_PACKAGE',
  'SHELL_COMMAND',
]);

/**
 * Request schema for creating a Local Agent action request with explicit preview metadata.
 * Enforces safe relative target paths, bounded commandArgs, and 512 KiB writeContent for FILE_WRITE.
 */
export const requestLocalActionSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128),
    repositoryId: z.string().trim().min(1).max(128),
    actionType: localActionTypeSchema,
    targetPath: z.string().trim().min(1).max(1024),
    previewTitle: z.string().trim().min(1).max(200),
    previewDetail: z.string().trim().min(1).max(8000),
    commandArgs: z
      .array(
        z
          .string()
          .min(1)
          .max(512)
          .refine((arg) => !arg.includes('\0') && !hasDisallowedControlChar(arg, false), {
            message: 'commandArgs must not contain null bytes or control characters',
          }),
      )
      .max(32)
      .default([]),
    writeContent: z
      .string()
      .max(MAX_LOCAL_WRITE_CONTENT_BYTES)
      .refine((value) => new TextEncoder().encode(value).length <= MAX_LOCAL_WRITE_CONTENT_BYTES, {
        message: `writeContent exceeds maximum size of ${MAX_LOCAL_WRITE_CONTENT_BYTES} bytes`,
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.targetPath === '.') {
      if (!ACTION_TYPES_ALLOWING_ROOT_DOT.has(data.actionType)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targetPath'],
          message: `targetPath '.' is not permitted for ${data.actionType}; provide a relative file path`,
        });
      }
    } else {
      const pathCheck = validateRelativeRepoPath(data.targetPath);
      if (!pathCheck.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targetPath'],
          message: pathCheck.reason,
        });
      }
    }

    if (data.actionType === 'FILE_WRITE' && data.writeContent === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['writeContent'],
        message: 'writeContent is required for FILE_WRITE actions',
      });
    }

    if (data.actionType !== 'FILE_WRITE' && data.writeContent !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['writeContent'],
        message: `writeContent is only permitted for FILE_WRITE actions, not ${data.actionType}`,
      });
    }
  });

/**
 * Request schema for explicitly approving or denying a pending Local Agent action request.
 */
export const decideLocalActionSchema = z.object({
  decision: z.enum(['approve', 'deny']),
  comment: optionalTrimmedString(2000),
});

/**
 * Query parameter schema for listing workspace Local Agent action requests.
 */
export const listLocalActionsQuerySchema = z.object({
  deviceId: optionalTrimmedString(128),
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    localActionStatusSchema.optional(),
  ),
  limit: queryIntWithDefault(1, 100, 50),
});

/**
 * Device-authenticated schema for verifying and consuming a single-use consent token before execution.
 */
export const verifyLocalConsentSchema = z.object({
  consentToken: z.string().trim().min(1).max(512),
  previewSha256: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, {
      message: 'previewSha256 must be a valid 64-character SHA-256 hex digest',
    }),
  allowlistId: z.string().min(1).max(128).optional(),
  approvedRoot: z.string().min(1).max(1024).optional(),
});

/**
 * Device-authenticated schema for reporting final execution outcome of an approved action.
 */
export const reportLocalActionExecutionSchema = z.object({
  consentToken: z.string().trim().min(1).max(512),
  previewSha256: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, {
      message: 'previewSha256 must be a valid 64-character SHA-256 hex digest',
    }),
  executionStatus: z.enum(['EXECUTED', 'FAILED']).default('EXECUTED'),
  exitCode: z.number().int().min(-255).max(65535).nullable().optional(),
  summary: optionalTrimmedString(4000),
});

/**
 * Device-authenticated schema for verifying active device/allowlist access.
 */
export const verifyDeviceAccessSchema = z.object({
  repositoryId: optionalTrimmedString(128),
  localPath: optionalTrimmedString(1024),
});

export const localAuditEventSchema = z.object({
  eventType: z.string().trim().min(1).max(120),
  actionType: localActionTypeSchema.optional(),
  targetPath: optionalTrimmedString(1024),
  allowed: z.boolean(),
  detail: optionalTrimmedString(2000),
  timestamp: z.string().trim().min(1).max(64),
});

/**
 * Device-authenticated schema for syncing redacted audit events from the Python Local Agent to AuditLog.
 */
export const syncLocalAuditSchema = z.object({
  events: z.array(localAuditEventSchema).min(1).max(100),
});

export const localDeviceSummarySchema: z.ZodType<LocalDeviceSummary> = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  pairedByUserId: z.string().min(1),
  deviceName: z.string().min(1),
  platform: z.string().min(1),
  agentVersion: z.string().min(1),
  loopbackPort: z.number().int().min(1024).max(65535),
  status: localDeviceStatusSchema,
  tokenPrefix: z.string().nullable(),
  tokenExpiresAt: z.string().nullable(),
  capabilities: z.array(localCapabilitySchema),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revokedByUserId: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const createPairingCodeResponseSchema: z.ZodType<CreatePairingCodeResponse> = z.object({
  pairingId: z.string().min(1),
  workspaceId: z.string().min(1),
  deviceName: z.string().min(1),
  capabilities: z.array(localCapabilitySchema),
  pairingCode: z.string().min(1),
  expiresAt: z.string().min(1),
  createdAt: z.string().min(1),
});

export const exchangePairingCodeResponseSchema: z.ZodType<ExchangePairingCodeResponse> = z.object({
  device: localDeviceSummarySchema,
  deviceToken: z.string().min(1),
  expiresAt: z.string().min(1),
});

export const localDirectoryAllowlistSummarySchema: z.ZodType<LocalDirectoryAllowlistSummary> =
  z.object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    deviceId: z.string().min(1),
    repositoryId: z.string().min(1),
    localPath: z.string().min(1),
    approvedByUserId: z.string().min(1),
    revokedAt: z.string().nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  });

export const localAgentActionRequestSummarySchema: z.ZodType<LocalAgentActionRequestSummary> =
  z.object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    deviceId: z.string().min(1),
    repositoryId: z.string().min(1),
    allowlistId: z.string().min(1).nullable(),
    approvedRoot: z.string().min(1).nullable(),
    requestedByUserId: z.string().min(1),
    actionType: localActionTypeSchema,
    targetPath: z.string().min(1),
    previewTitle: z.string().min(1),
    previewDetail: z.string().min(1),
    previewSha256: z.string().min(1),
    commandArgs: z.array(z.string()),
    writeContent: z.string().nullable(),
    status: localActionStatusSchema,
    consentedByUserId: z.string().nullable(),
    consentedAt: z.string().nullable(),
    expiresAt: z.string().min(1),
    executedAt: z.string().nullable(),
    executionExitCode: z.number().int().nullable(),
    executionSummary: z.string().nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  });

export const decideLocalActionResponseSchema: z.ZodType<DecideLocalActionResponse> = z.object({
  action: localAgentActionRequestSummarySchema,
  consentToken: z.string().nullable(),
});

export const localDeviceSessionResponseSchema: z.ZodType<LocalDeviceSessionResponse> = z.object({
  device: localDeviceSummarySchema,
  allowlists: z.array(localDirectoryAllowlistSummarySchema),
  capabilities: z.array(localCapabilitySchema),
});

export const verifyLocalConsentResponseSchema: z.ZodType<VerifyLocalConsentResponse> = z.object({
  approved: z.boolean(),
  action: localAgentActionRequestSummarySchema,
});

export const listLocalDevicesResponseSchema: z.ZodType<ListLocalDevicesResponse> = z.object({
  items: z.array(localDeviceSummarySchema),
  total: z.number().int().min(0),
});

export const listLocalAllowlistResponseSchema: z.ZodType<ListLocalAllowlistResponse> = z.object({
  items: z.array(localDirectoryAllowlistSummarySchema),
  total: z.number().int().min(0),
});

export const listLocalActionsResponseSchema: z.ZodType<ListLocalActionsResponse> = z.object({
  items: z.array(localAgentActionRequestSummarySchema),
  total: z.number().int().min(0),
});

export type CreatePairingCodeInput = z.input<typeof createPairingCodeSchema>;
export type ExchangePairingCodeInput = z.input<typeof exchangePairingCodeSchema>;
export type CreateAllowlistEntryInput = z.input<typeof createAllowlistEntrySchema>;
export type RequestLocalActionInput = z.input<typeof requestLocalActionSchema>;
export type DecideLocalActionInput = z.input<typeof decideLocalActionSchema>;
export type ListLocalActionsQuery = z.infer<typeof listLocalActionsQuerySchema>;
export type VerifyLocalConsentInput = z.input<typeof verifyLocalConsentSchema>;
export type ReportLocalActionExecutionInput = z.input<typeof reportLocalActionExecutionSchema>;
export type VerifyDeviceAccessInput = z.input<typeof verifyDeviceAccessSchema>;
export type LocalAuditEventInput = z.input<typeof localAuditEventSchema>;
export type SyncLocalAuditInput = z.input<typeof syncLocalAuditSchema>;
