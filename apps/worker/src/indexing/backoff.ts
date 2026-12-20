import { AiConfigurationError, AiProviderError, AiRateLimitError } from '@atlas/ai-sdk';
import { redactString } from '@atlas/logger';
import { TokenEncryptionConfigError } from '../common/token-encryption';
import {
  DriveAuthError,
  DriveConfigurationError,
  DriveNotFoundError,
  DriveRateLimitError,
  DriveTransientError,
} from '../drive/drive-http-client';
import {
  GithubAuthError,
  GithubConfigurationError,
  GithubNotFoundError,
  GithubRateLimitError,
  GithubTransientError,
} from '../github/github-app-client';

export {
  DriveAuthError,
  DriveConfigurationError,
  DriveNotFoundError,
  DriveRateLimitError,
  DriveTransientError,
};

export class RepositoryDeselectedError extends Error {
  constructor(message = 'Repository has been deselected') {
    super(message);
    this.name = 'RepositoryDeselectedError';
  }
}

export class DriveItemDeselectedError extends Error {
  constructor(message = 'Google Drive item has been deselected') {
    super(message);
    this.name = 'DriveItemDeselectedError';
  }
}

export class InstallationRevokedError extends Error {
  constructor(message = 'GitHub App installation is not active') {
    super(message);
    this.name = 'InstallationRevokedError';
  }
}

export class IntegrationDisconnectedError extends Error {
  constructor(message = 'GitHub integration is disconnected or revoked') {
    super(message);
    this.name = 'IntegrationDisconnectedError';
  }
}

export class JobCancelledError extends Error {
  constructor(message = 'Job cancelled') {
    super(message);
    this.name = 'JobCancelledError';
  }
}

/**
 * Internal control-flow error raised when a job observes a pause request at a safe point.
 */
export class JobPausedError extends Error {
  constructor(message = 'Job paused at safe point') {
    super(message);
    this.name = 'JobPausedError';
  }
}

export class JobValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobValidationError';
  }
}

export class JobTimeoutError extends Error {
  constructor(message = 'Job execution timed out') {
    super(message);
    this.name = 'JobTimeoutError';
  }
}

export interface JobErrorClassification {
  kind: 'permanent' | 'retryable';
  code: string;
  message: string;
  retryAfterMs?: number;
}

const PERMANENT_ERROR_CODES = new Map<string, string>([
  ['RepositoryDeselectedError', 'REPOSITORY_DESELECTED'],
  ['DriveItemDeselectedError', 'DRIVE_ITEM_DESELECTED'],
  ['InstallationRevokedError', 'INSTALLATION_REVOKED'],
  ['IntegrationDisconnectedError', 'INTEGRATION_DISCONNECTED'],
  ['GithubNotFoundError', 'GITHUB_NOT_FOUND'],
  ['GithubAuthError', 'GITHUB_AUTH_ERROR'],
  ['GithubConfigurationError', 'GITHUB_CONFIGURATION_ERROR'],
  ['DriveNotFoundError', 'DRIVE_NOT_FOUND'],
  ['DriveAuthError', 'DRIVE_AUTH_ERROR'],
  ['DriveConfigurationError', 'DRIVE_CONFIGURATION_ERROR'],
  ['TokenEncryptionConfigError', 'TOKEN_ENCRYPTION_CONFIG_ERROR'],
  ['AiConfigurationError', 'AI_CONFIGURATION_ERROR'],
  ['JobCancelledError', 'JOB_CANCELLED'],
  ['JobValidationError', 'JOB_VALIDATION_ERROR'],
  ['ZodError', 'JOB_VALIDATION_ERROR'],
]);

const PERMANENT_AI_STATUS_CODES = new Set([400, 401, 403, 404, 422]);

/**
 * Classifies worker errors into permanent (no retry) vs retryable (exponential backoff / Retry-After).
 */
export function classifyJobError(error: unknown): JobErrorClassification {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = redactString(rawMessage).slice(0, 1000);

  if (
    error instanceof RepositoryDeselectedError ||
    error instanceof DriveItemDeselectedError ||
    error instanceof InstallationRevokedError ||
    error instanceof IntegrationDisconnectedError ||
    error instanceof GithubNotFoundError ||
    error instanceof GithubAuthError ||
    error instanceof GithubConfigurationError ||
    error instanceof DriveNotFoundError ||
    error instanceof DriveAuthError ||
    error instanceof DriveConfigurationError ||
    error instanceof TokenEncryptionConfigError ||
    error instanceof AiConfigurationError ||
    error instanceof JobCancelledError ||
    error instanceof JobValidationError
  ) {
    return {
      kind: 'permanent',
      code: PERMANENT_ERROR_CODES.get(error.name) ?? 'PERMANENT_ERROR',
      message: safeMessage,
    };
  }

  if (error instanceof Error && PERMANENT_ERROR_CODES.has(error.name)) {
    return {
      kind: 'permanent',
      code: PERMANENT_ERROR_CODES.get(error.name) ?? 'PERMANENT_ERROR',
      message: safeMessage,
    };
  }

  if (error instanceof GithubRateLimitError) {
    return {
      kind: 'retryable',
      code: 'GITHUB_RATE_LIMIT',
      message: safeMessage,
      retryAfterMs: Math.max(0, error.retryAfterSeconds * 1000),
    };
  }

  if (error instanceof DriveRateLimitError) {
    return {
      kind: 'retryable',
      code: 'DRIVE_RATE_LIMIT',
      message: safeMessage,
      retryAfterMs: Math.max(0, error.retryAfterSeconds * 1000),
    };
  }

  if (error instanceof AiRateLimitError) {
    const retryAfterMs =
      typeof error.retryAfterSeconds === 'number' &&
      Number.isFinite(error.retryAfterSeconds) &&
      error.retryAfterSeconds > 0
        ? error.retryAfterSeconds * 1000
        : undefined;
    return {
      kind: 'retryable',
      code: 'AI_RATE_LIMIT',
      message: safeMessage,
      retryAfterMs,
    };
  }

  if (error instanceof AiProviderError) {
    const isPermanent =
      !error.retryable ||
      (error.statusCode !== undefined && PERMANENT_AI_STATUS_CODES.has(error.statusCode));
    if (isPermanent) {
      return {
        kind: 'permanent',
        code: 'AI_PROVIDER_ERROR',
        message: safeMessage,
      };
    }
    return {
      kind: 'retryable',
      code: 'AI_PROVIDER_TRANSIENT_ERROR',
      message: safeMessage,
    };
  }

  if (error instanceof GithubTransientError) {
    return {
      kind: 'retryable',
      code: 'GITHUB_TRANSIENT_ERROR',
      message: safeMessage,
    };
  }

  if (error instanceof DriveTransientError) {
    return {
      kind: 'retryable',
      code: 'DRIVE_TRANSIENT_ERROR',
      message: safeMessage,
    };
  }

  if (error instanceof JobTimeoutError) {
    return {
      kind: 'retryable',
      code: 'JOB_TIMEOUT',
      message: safeMessage,
    };
  }

  return {
    kind: 'retryable',
    code: 'TRANSIENT_ERROR',
    message: safeMessage,
  };
}

/**
 * Computes capped exponential backoff delay with 0..25% positive jitter.
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  randomFn: () => number = Math.random,
): number {
  const safeBase = Math.max(1, Math.floor(baseMs));
  const safeMax = Math.max(safeBase, Math.floor(maxMs));
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  const baseDelay = Math.min(safeMax, safeBase * 2 ** exponent);
  const maxJitter = Math.floor(0.25 * baseDelay);
  const rand = Math.max(0, Math.min(1, randomFn()));
  const jitter = Math.min(maxJitter, Math.floor(rand * (maxJitter + 1)));
  return baseDelay + jitter;
}

/**
 * Computes the next retry delay honoring explicit Retry-After hints when present.
 */
export function computeEffectiveRetryDelayMs(params: {
  attempt: number;
  baseMs: number;
  maxMs: number;
  retryAfterMs?: number;
  randomFn?: () => number;
}): number {
  const backoff = computeBackoffDelayMs(
    params.attempt,
    params.baseMs,
    params.maxMs,
    params.randomFn,
  );
  if (params.retryAfterMs !== undefined && params.retryAfterMs > 0) {
    return Math.max(backoff, params.retryAfterMs);
  }
  return backoff;
}
