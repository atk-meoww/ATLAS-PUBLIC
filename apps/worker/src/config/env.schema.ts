import { z } from 'zod';
import { loadAiMultiAgentConfig, loadAiSdkConfig, type AiSdkConfig } from '@atlas/ai-sdk';
import { parseQueueLimitsFromEnv } from '@atlas/contracts';
import type { AiMultiAgentBudgetConfig, QueueLimitsConfig } from '@atlas/shared-types';

const encryptionKeysJsonSchema = z
  .string()
  .optional()
  .transform((value, ctx): Record<string, string> => {
    if (value === undefined || value.trim() === '') {
      return {};
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'TOKEN_ENCRYPTION_KEYS_JSON must be valid JSON',
      });
      return z.NEVER;
    }

    const result = z.record(z.string().min(1), z.string().min(1)).safeParse(parsedJson);
    if (!result.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'TOKEN_ENCRYPTION_KEYS_JSON must be a JSON object mapping keyVersion to key string',
      });
      return z.NEVER;
    }
    return result.data;
  });

const workerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  WORKER_HEALTH_HOST: z.string().min(1).default('127.0.0.1'),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(4001),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  TOKEN_ENCRYPTION_KEY: z.string().min(1).optional(),
  TOKEN_ENCRYPTION_KEY_VERSION: z
    .string()
    .trim()
    .min(1)
    .regex(/^[A-Za-z0-9_.-]+$/, 'TOKEN_ENCRYPTION_KEY_VERSION contains invalid characters')
    .default('v1'),
  TOKEN_ENCRYPTION_KEYS_JSON: encryptionKeysJsonSchema,
  INDEX_VERSION: z
    .string()
    .trim()
    .min(1)
    .regex(/^[A-Za-z0-9_.-]+$/, 'INDEX_VERSION contains invalid characters')
    .default('v1'),
  JOB_LEASE_DURATION_MS: z.coerce.number().int().positive().default(60_000),
  JOB_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  GITHUB_APP_ID: z.string().min(1).optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
  GITHUB_API_BASE_URL: z.string().url().default('https://api.github.com'),
  GOOGLE_DRIVE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_DRIVE_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_DRIVE_TOKEN_URL: z.string().url().default('https://oauth2.googleapis.com/token'),
  GOOGLE_DRIVE_API_BASE_URL: z.string().url().default('https://www.googleapis.com/drive/v3'),
  DRIVE_MAX_FILE_SIZE_BYTES: z.coerce.number().int().positive().default(2_097_152),
  DRIVE_MAX_EXTRACTED_CHARS: z.coerce.number().int().positive().default(200_000),
  DRIVE_CHUNK_MAX_CHARS: z.coerce.number().int().positive().default(2_000),
  SEMANTIC_SEARCH_MAX_CANDIDATES: z.coerce.number().int().min(100).max(20_000).default(2_000),
});

export interface WorkerEnvConfig {
  nodeEnv: 'development' | 'test' | 'production';
  healthHost: string;
  healthPort: number;
  logLevel: string;
  databaseUrl?: string;
  redisUrl?: string;
  tokenEncryptionKey?: string;
  tokenEncryptionKeyVersion: string;
  tokenEncryptionKeys: Record<string, string>;
  indexVersion: string;
  jobLeaseDurationMs: number;
  jobHeartbeatIntervalMs: number;
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubApiBaseUrl: string;
  googleDriveClientId?: string;
  googleDriveClientSecret?: string;
  googleDriveTokenUrl: string;
  googleDriveApiBaseUrl: string;
  driveMaxFileSizeBytes: number;
  driveMaxExtractedChars: number;
  driveChunkMaxChars: number;
  semanticSearchMaxCandidates: number;
  queueLimits: QueueLimitsConfig;
  aiSdk: AiSdkConfig;
  multiAgent: AiMultiAgentBudgetConfig;
}

/**
 * Validates BullMQ worker runtime, GitHub App, Google Drive, token encryption, AI/embedding, and queue limit configuration from environment variables.
 */
export function loadWorkerEnv(
  env: Record<string, string | undefined> = process.env,
): WorkerEnvConfig {
  const parsed = workerEnvSchema.parse(env);
  if (parsed.JOB_HEARTBEAT_INTERVAL_MS >= parsed.JOB_LEASE_DURATION_MS) {
    throw new Error('JOB_HEARTBEAT_INTERVAL_MS must be less than JOB_LEASE_DURATION_MS');
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    healthHost: parsed.WORKER_HEALTH_HOST,
    healthPort: parsed.WORKER_HEALTH_PORT,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    tokenEncryptionKey: parsed.TOKEN_ENCRYPTION_KEY,
    tokenEncryptionKeyVersion: parsed.TOKEN_ENCRYPTION_KEY_VERSION,
    tokenEncryptionKeys: parsed.TOKEN_ENCRYPTION_KEYS_JSON,
    indexVersion: parsed.INDEX_VERSION,
    jobLeaseDurationMs: parsed.JOB_LEASE_DURATION_MS,
    jobHeartbeatIntervalMs: parsed.JOB_HEARTBEAT_INTERVAL_MS,
    githubAppId: parsed.GITHUB_APP_ID,
    githubAppPrivateKey: parsed.GITHUB_APP_PRIVATE_KEY,
    githubApiBaseUrl: parsed.GITHUB_API_BASE_URL.replace(/\/+$/, ''),
    googleDriveClientId: parsed.GOOGLE_DRIVE_CLIENT_ID,
    googleDriveClientSecret: parsed.GOOGLE_DRIVE_CLIENT_SECRET,
    googleDriveTokenUrl: parsed.GOOGLE_DRIVE_TOKEN_URL.replace(/\/+$/, ''),
    googleDriveApiBaseUrl: parsed.GOOGLE_DRIVE_API_BASE_URL.replace(/\/+$/, ''),
    driveMaxFileSizeBytes: parsed.DRIVE_MAX_FILE_SIZE_BYTES,
    driveMaxExtractedChars: parsed.DRIVE_MAX_EXTRACTED_CHARS,
    driveChunkMaxChars: parsed.DRIVE_CHUNK_MAX_CHARS,
    semanticSearchMaxCandidates: parsed.SEMANTIC_SEARCH_MAX_CANDIDATES,
    queueLimits: parseQueueLimitsFromEnv(env),
    aiSdk: loadAiSdkConfig(env),
    multiAgent: loadAiMultiAgentConfig(env),
  };
}
