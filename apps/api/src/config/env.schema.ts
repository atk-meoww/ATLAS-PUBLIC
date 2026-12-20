import { z } from 'zod';
import { loadAiMultiAgentConfig, loadAiSdkConfig, type AiSdkConfig } from '@atlas/ai-sdk';
import { parseQueueLimitsFromEnv } from '@atlas/contracts';
import type { AiMultiAgentBudgetConfig, QueueLimitsConfig } from '@atlas/shared-types';

const booleanStringSchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => {
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
    return undefined;
  });

const optionalUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().url().optional(),
);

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

const apiEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    CORS_ORIGIN: z.string().min(1).default('http://localhost:3000,http://127.0.0.1:3000'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z.string().min(1).optional(),
    REDIS_URL: z.string().min(1).optional(),
    SESSION_SECRET: z.string().min(1).optional(),
    SESSION_COOKIE_NAME: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9_.-]+$/, 'SESSION_COOKIE_NAME contains invalid characters')
      .default('atlas_session'),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(8760).default(168),
    SESSION_COOKIE_SECURE: booleanStringSchema,
    AUTH_LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1000).default(10),
    AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(86_400_000)
      .default(900_000),
    AUTH_REGISTER_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1000).default(5),
    AUTH_REGISTER_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(86_400_000)
      .default(900_000),
    TOKEN_ENCRYPTION_KEY: z.string().min(1).optional(),
    TOKEN_ENCRYPTION_KEY_VERSION: z
      .string()
      .trim()
      .min(1)
      .regex(/^[A-Za-z0-9_.-]+$/, 'TOKEN_ENCRYPTION_KEY_VERSION contains invalid characters')
      .default('v1'),
    TOKEN_ENCRYPTION_KEYS_JSON: encryptionKeysJsonSchema,
    GITHUB_APP_ID: z.string().min(1).optional(),
    GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
    GITHUB_WEBHOOK_SECRET: z.string().min(1).optional(),
    GITHUB_WEBHOOK_MAX_BYTES: z.coerce.number().int().min(1024).max(52_428_800).default(26_214_400),
    GITHUB_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
    GITHUB_API_BASE_URL: z.string().url().default('https://api.github.com'),
    GITHUB_OAUTH_BASE_URL: z.string().url().default('https://github.com'),
    GITHUB_OAUTH_CALLBACK_URL: optionalUrlSchema,
    GITHUB_STATE_SECRET: z.string().min(1).optional(),
    GOOGLE_DRIVE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_DRIVE_CLIENT_SECRET: z.string().min(1).optional(),
    GOOGLE_DRIVE_OAUTH_BASE_URL: z.string().url().default('https://accounts.google.com'),
    GOOGLE_DRIVE_TOKEN_URL: z.string().url().default('https://oauth2.googleapis.com/token'),
    GOOGLE_DRIVE_REVOKE_URL: z.string().url().default('https://oauth2.googleapis.com/revoke'),
    GOOGLE_DRIVE_API_BASE_URL: z.string().url().default('https://www.googleapis.com/drive/v3'),
    GOOGLE_DRIVE_OAUTH_CALLBACK_URL: optionalUrlSchema,
    GOOGLE_DRIVE_STATE_SECRET: z.string().min(1).optional(),
    DRIVE_MAX_FILE_SIZE_BYTES: z.coerce.number().int().positive().default(2_097_152),
    DRIVE_MAX_EXTRACTED_CHARS: z.coerce.number().int().positive().default(200_000),
    DRIVE_CHUNK_MAX_CHARS: z.coerce.number().int().positive().default(2_000),
    INDEX_VERSION: z.string().trim().min(1).default('v1'),
    JOB_LEASE_DURATION_MS: z.coerce.number().int().positive().default(60_000),
    JOB_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
    LOCAL_AGENT_PAIRING_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
    LOCAL_AGENT_TOKEN_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    LOCAL_AGENT_CONSENT_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
    LOCAL_AGENT_DEFAULT_PORT: z.coerce.number().int().min(1024).max(65535).default(4765),
    COLLAB_PRESENCE_TTL_SECONDS: z.coerce.number().int().min(10).max(300).default(45),
    COLLAB_PRESENCE_HEARTBEAT_SECONDS: z.coerce.number().int().min(5).max(120).default(15),
    COLLAB_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
    COLLAB_RATE_LIMIT_MAX_EVENTS: z.coerce.number().int().min(1).max(500).default(30),
    COLLAB_COMMENT_MAX_PER_MINUTE: z.coerce.number().int().min(1).max(120).default(15),
    SEMANTIC_SEARCH_MAX_CANDIDATES: z.coerce.number().int().min(100).max(20_000).default(2_000),
  })
  .superRefine((data, ctx) => {
    if (data.COLLAB_PRESENCE_HEARTBEAT_SECONDS >= data.COLLAB_PRESENCE_TTL_SECONDS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COLLAB_PRESENCE_HEARTBEAT_SECONDS'],
        message: 'COLLAB_PRESENCE_HEARTBEAT_SECONDS must be less than COLLAB_PRESENCE_TTL_SECONDS',
      });
    }

    if (data.NODE_ENV === 'production') {
      if (
        (data.GITHUB_CLIENT_ID || data.GITHUB_CLIENT_SECRET) &&
        (!data.GITHUB_STATE_SECRET || data.GITHUB_STATE_SECRET.trim().length === 0)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['GITHUB_STATE_SECRET'],
          message:
            'GITHUB_STATE_SECRET is required in production when GitHub OAuth credentials are configured',
        });
      }

      if (
        (data.GOOGLE_DRIVE_CLIENT_ID || data.GOOGLE_DRIVE_CLIENT_SECRET) &&
        (!data.GOOGLE_DRIVE_STATE_SECRET || data.GOOGLE_DRIVE_STATE_SECRET.trim().length === 0)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['GOOGLE_DRIVE_STATE_SECRET'],
          message:
            'GOOGLE_DRIVE_STATE_SECRET is required in production when Google Drive OAuth credentials are configured',
        });
      }
    }
  });

export interface AuthRateLimitEnvConfig {
  loginMax: number;
  loginWindowMs: number;
  registerMax: number;
  registerWindowMs: number;
}

export interface CollaborationEnvConfig {
  presenceTtlSeconds: number;
  presenceHeartbeatSeconds: number;
  rateLimitWindowMs: number;
  rateLimitMaxEvents: number;
  commentMaxPerMinute: number;
}

export interface ApiEnvConfig {
  nodeEnv: 'development' | 'test' | 'production';
  apiHost: string;
  apiPort: number;
  corsOrigin: string;
  logLevel: string;
  databaseUrl?: string;
  redisUrl?: string;
  sessionSecret?: string;
  sessionCookieName: string;
  sessionTtlHours: number;
  sessionCookieSecure: boolean;
  authRateLimit: AuthRateLimitEnvConfig;
  tokenEncryptionKey?: string;
  tokenEncryptionKeyVersion: string;
  tokenEncryptionKeys: Record<string, string>;
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubWebhookSecret?: string;
  githubWebhookMaxBytes: number;
  githubClientId?: string;
  githubClientSecret?: string;
  githubApiBaseUrl: string;
  githubOauthBaseUrl: string;
  githubOauthCallbackUrl?: string;
  githubStateSecret?: string;
  googleDriveClientId?: string;
  googleDriveClientSecret?: string;
  googleDriveOauthBaseUrl: string;
  googleDriveTokenUrl: string;
  googleDriveRevokeUrl: string;
  googleDriveApiBaseUrl: string;
  googleDriveOauthCallbackUrl?: string;
  googleDriveStateSecret?: string;
  driveMaxFileSizeBytes: number;
  driveMaxExtractedChars: number;
  driveChunkMaxChars: number;
  indexVersion: string;
  jobLeaseDurationMs: number;
  jobHeartbeatIntervalMs: number;
  localAgentPairingTtlSeconds: number;
  localAgentTokenTtlHours: number;
  localAgentConsentTtlSeconds: number;
  localAgentDefaultPort: number;
  collaboration: CollaborationEnvConfig;
  semanticSearchMaxCandidates: number;
  queueLimits: QueueLimitsConfig;
  ai: AiSdkConfig;
  multiAgent: AiMultiAgentBudgetConfig;
}

/**
 * Parses a comma-separated CORS_ORIGIN string into a deduplicated list of normalized origin strings.
 */
export function parseAllowedCorsOrigins(corsOrigin: string): string[] {
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const part of corsOrigin.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    origins.push(trimmed);
  }
  return origins;
}

/**
 * Validates API runtime configuration from environment variables.
 */
export function loadApiEnv(env: Record<string, string | undefined> = process.env): ApiEnvConfig {
  const parsed = apiEnvSchema.parse(env);
  const queueLimits = parseQueueLimitsFromEnv(env);
  const ai = loadAiSdkConfig(env);
  const multiAgent = loadAiMultiAgentConfig(env);
  const sessionCookieSecure = parsed.SESSION_COOKIE_SECURE ?? parsed.NODE_ENV === 'production';

  return {
    nodeEnv: parsed.NODE_ENV,
    apiHost: parsed.API_HOST,
    apiPort: parsed.API_PORT,
    corsOrigin: parsed.CORS_ORIGIN,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    sessionSecret: parsed.SESSION_SECRET,
    sessionCookieName: parsed.SESSION_COOKIE_NAME,
    sessionTtlHours: parsed.SESSION_TTL_HOURS,
    sessionCookieSecure,
    authRateLimit: {
      loginMax: parsed.AUTH_LOGIN_RATE_LIMIT_MAX,
      loginWindowMs: parsed.AUTH_LOGIN_RATE_LIMIT_WINDOW_MS,
      registerMax: parsed.AUTH_REGISTER_RATE_LIMIT_MAX,
      registerWindowMs: parsed.AUTH_REGISTER_RATE_LIMIT_WINDOW_MS,
    },
    tokenEncryptionKey: parsed.TOKEN_ENCRYPTION_KEY,
    tokenEncryptionKeyVersion: parsed.TOKEN_ENCRYPTION_KEY_VERSION,
    tokenEncryptionKeys: parsed.TOKEN_ENCRYPTION_KEYS_JSON,
    githubAppId: parsed.GITHUB_APP_ID,
    githubAppPrivateKey: parsed.GITHUB_APP_PRIVATE_KEY,
    githubWebhookSecret: parsed.GITHUB_WEBHOOK_SECRET,
    githubWebhookMaxBytes: parsed.GITHUB_WEBHOOK_MAX_BYTES,
    githubClientId: parsed.GITHUB_CLIENT_ID,
    githubClientSecret: parsed.GITHUB_CLIENT_SECRET,
    githubApiBaseUrl: parsed.GITHUB_API_BASE_URL.replace(/\/+$/, ''),
    githubOauthBaseUrl: parsed.GITHUB_OAUTH_BASE_URL.replace(/\/+$/, ''),
    githubOauthCallbackUrl: parsed.GITHUB_OAUTH_CALLBACK_URL,
    githubStateSecret: parsed.GITHUB_STATE_SECRET,
    googleDriveClientId: parsed.GOOGLE_DRIVE_CLIENT_ID,
    googleDriveClientSecret: parsed.GOOGLE_DRIVE_CLIENT_SECRET,
    googleDriveOauthBaseUrl: parsed.GOOGLE_DRIVE_OAUTH_BASE_URL.replace(/\/+$/, ''),
    googleDriveTokenUrl: parsed.GOOGLE_DRIVE_TOKEN_URL.replace(/\/+$/, ''),
    googleDriveRevokeUrl: parsed.GOOGLE_DRIVE_REVOKE_URL.replace(/\/+$/, ''),
    googleDriveApiBaseUrl: parsed.GOOGLE_DRIVE_API_BASE_URL.replace(/\/+$/, ''),
    googleDriveOauthCallbackUrl: parsed.GOOGLE_DRIVE_OAUTH_CALLBACK_URL,
    googleDriveStateSecret: parsed.GOOGLE_DRIVE_STATE_SECRET,
    driveMaxFileSizeBytes: parsed.DRIVE_MAX_FILE_SIZE_BYTES,
    driveMaxExtractedChars: parsed.DRIVE_MAX_EXTRACTED_CHARS,
    driveChunkMaxChars: parsed.DRIVE_CHUNK_MAX_CHARS,
    indexVersion: parsed.INDEX_VERSION,
    jobLeaseDurationMs: parsed.JOB_LEASE_DURATION_MS,
    jobHeartbeatIntervalMs: parsed.JOB_HEARTBEAT_INTERVAL_MS,
    localAgentPairingTtlSeconds: parsed.LOCAL_AGENT_PAIRING_TTL_SECONDS,
    localAgentTokenTtlHours: parsed.LOCAL_AGENT_TOKEN_TTL_HOURS,
    localAgentConsentTtlSeconds: parsed.LOCAL_AGENT_CONSENT_TTL_SECONDS,
    localAgentDefaultPort: parsed.LOCAL_AGENT_DEFAULT_PORT,
    collaboration: {
      presenceTtlSeconds: parsed.COLLAB_PRESENCE_TTL_SECONDS,
      presenceHeartbeatSeconds: parsed.COLLAB_PRESENCE_HEARTBEAT_SECONDS,
      rateLimitWindowMs: parsed.COLLAB_RATE_LIMIT_WINDOW_MS,
      rateLimitMaxEvents: parsed.COLLAB_RATE_LIMIT_MAX_EVENTS,
      commentMaxPerMinute: parsed.COLLAB_COMMENT_MAX_PER_MINUTE,
    },
    semanticSearchMaxCandidates: parsed.SEMANTIC_SEARCH_MAX_CANDIDATES,
    queueLimits,
    ai,
    multiAgent,
  };
}
