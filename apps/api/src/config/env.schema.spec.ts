import { describe, expect, it } from 'vitest';
import { DEFAULT_QUEUE_LIMITS } from '@atlas/contracts';
import { loadApiEnv, parseAllowedCorsOrigins } from './env.schema';

describe('loadApiEnv', () => {
  it('applies safe loopback and session defaults when optional vars are omitted', () => {
    const config = loadApiEnv({});
    expect(config.apiHost).toBe('127.0.0.1');
    expect(config.apiPort).toBe(4000);
    expect(config.nodeEnv).toBe('development');
    expect(config.sessionCookieName).toBe('atlas_session');
    expect(config.sessionTtlHours).toBe(168);
    expect(config.sessionCookieSecure).toBe(false);
    expect(config.authRateLimit).toEqual({
      loginMax: 10,
      loginWindowMs: 900_000,
      registerMax: 5,
      registerWindowMs: 900_000,
    });
    expect(config.githubWebhookMaxBytes).toBe(26_214_400);
    expect(config.tokenEncryptionKeyVersion).toBe('v1');
    expect(config.tokenEncryptionKeys).toEqual({});
    expect(config.githubApiBaseUrl).toBe('https://api.github.com');
    expect(config.githubOauthBaseUrl).toBe('https://github.com');
    expect(config.googleDriveClientId).toBeUndefined();
    expect(config.googleDriveClientSecret).toBeUndefined();
    expect(config.googleDriveOauthBaseUrl).toBe('https://accounts.google.com');
    expect(config.googleDriveTokenUrl).toBe('https://oauth2.googleapis.com/token');
    expect(config.googleDriveRevokeUrl).toBe('https://oauth2.googleapis.com/revoke');
    expect(config.googleDriveApiBaseUrl).toBe('https://www.googleapis.com/drive/v3');
    expect(config.googleDriveOauthCallbackUrl).toBeUndefined();
    expect(config.googleDriveStateSecret).toBeUndefined();
    expect(config.driveMaxFileSizeBytes).toBe(2_097_152);
    expect(config.driveMaxExtractedChars).toBe(200_000);
    expect(config.driveChunkMaxChars).toBe(2_000);
    expect(config.indexVersion).toBe('v1');
    expect(config.jobLeaseDurationMs).toBe(60_000);
    expect(config.jobHeartbeatIntervalMs).toBe(15_000);
    expect(config.localAgentPairingTtlSeconds).toBe(300);
    expect(config.localAgentTokenTtlHours).toBe(24);
    expect(config.localAgentConsentTtlSeconds).toBe(300);
    expect(config.localAgentDefaultPort).toBe(4765);
    expect(config.collaboration).toEqual({
      presenceTtlSeconds: 45,
      presenceHeartbeatSeconds: 15,
      rateLimitWindowMs: 10_000,
      rateLimitMaxEvents: 30,
      commentMaxPerMinute: 15,
    });
    expect(config.semanticSearchMaxCandidates).toBe(2_000);
    expect(parseAllowedCorsOrigins(config.corsOrigin)).toEqual([
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);

    const emptyCallbackConfig = loadApiEnv({
      GITHUB_OAUTH_CALLBACK_URL: '   ',
      GOOGLE_DRIVE_OAUTH_CALLBACK_URL: '',
    });
    expect(emptyCallbackConfig.githubOauthCallbackUrl).toBeUndefined();
    expect(emptyCallbackConfig.googleDriveOauthCallbackUrl).toBeUndefined();
    expect(config.queueLimits).toEqual(DEFAULT_QUEUE_LIMITS);
    expect(config.ai.chat.provider).toBeUndefined();
    expect(config.ai.chat.apiKey).toBeUndefined();
    expect(config.ai.chat.model).toBeUndefined();
    expect(config.ai.chat.requestTimeoutMs).toBe(60_000);
    expect(config.ai.embedding.provider).toBeUndefined();
    expect(config.ai.embedding.dimension).toBeUndefined();
    expect(config.multiAgent).toEqual({
      maxStages: 4,
      maxTokens: 16_000,
      stageTimeoutMs: 20_000,
    });
  });

  it('parses optional Phase 3 crypto, GitHub, and retention settings', () => {
    const config = loadApiEnv({
      SESSION_SECRET: 'test-session-secret',
      TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
      TOKEN_ENCRYPTION_KEY_VERSION: 'v2',
      TOKEN_ENCRYPTION_KEYS_JSON: JSON.stringify({ v1: 'b'.repeat(64) }),
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
      GITHUB_WEBHOOK_SECRET: 'webhook-secret',
      GITHUB_CLIENT_ID: 'client-id',
      GITHUB_CLIENT_SECRET: 'client-secret',
      GITHUB_API_BASE_URL: 'https://github.example.com/api/v3/',
      GITHUB_OAUTH_BASE_URL: 'https://github.example.com/',
      GITHUB_OAUTH_CALLBACK_URL: 'http://localhost:3000/workspaces/github/callback',
      GITHUB_STATE_SECRET: 'state-secret',
      RETENTION_DAYS_AFTER_DESELECT: '14',
      INDEX_VERSION: 'v2',
      JOB_LEASE_DURATION_MS: '90000',
      JOB_HEARTBEAT_INTERVAL_MS: '20000',
    });

    expect(config.sessionSecret).toBe('test-session-secret');
    expect(config.tokenEncryptionKeyVersion).toBe('v2');
    expect(config.tokenEncryptionKeys).toEqual({ v1: 'b'.repeat(64) });
    expect(config.githubAppId).toBe('123456');
    expect(config.githubApiBaseUrl).toBe('https://github.example.com/api/v3');
    expect(config.githubOauthBaseUrl).toBe('https://github.example.com');
    expect(config.githubOauthCallbackUrl).toBe('http://localhost:3000/workspaces/github/callback');
    expect(config.githubStateSecret).toBe('state-secret');
    expect(config.indexVersion).toBe('v2');
    expect(config.jobLeaseDurationMs).toBe(90_000);
    expect(config.jobHeartbeatIntervalMs).toBe(20_000);
    expect(config.queueLimits.retentionDaysAfterDeselect).toBe(14);
  });

  it('defaults SESSION_COOKIE_SECURE to true in production and respects explicit override', () => {
    expect(loadApiEnv({ NODE_ENV: 'production' }).sessionCookieSecure).toBe(true);
    expect(
      loadApiEnv({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: 'false' }).sessionCookieSecure,
    ).toBe(false);
    expect(
      loadApiEnv({ NODE_ENV: 'development', SESSION_COOKIE_SECURE: 'true' }).sessionCookieSecure,
    ).toBe(true);
  });

  it('rejects invalid port numbers, session configuration, or Phase 3 crypto/URL settings', () => {
    expect(() => loadApiEnv({ API_PORT: '99999' })).toThrow();
    expect(() => loadApiEnv({ API_PORT: 'not-a-port' })).toThrow();
    expect(() => loadApiEnv({ SESSION_TTL_HOURS: '0' })).toThrow();
    expect(() => loadApiEnv({ SESSION_COOKIE_NAME: 'bad;cookie' })).toThrow();
    expect(() => loadApiEnv({ TOKEN_ENCRYPTION_KEYS_JSON: '{invalid-json' })).toThrow();
    expect(() => loadApiEnv({ TOKEN_ENCRYPTION_KEYS_JSON: '{"v1": 123}' })).toThrow();
    expect(() => loadApiEnv({ TOKEN_ENCRYPTION_KEY_VERSION: 'bad:version' })).toThrow();
    expect(() => loadApiEnv({ GITHUB_API_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadApiEnv({ GITHUB_OAUTH_CALLBACK_URL: 'not-a-url' })).toThrow();
    expect(() => loadApiEnv({ INDEX_VERSION: '   ' })).toThrow();
    expect(() => loadApiEnv({ JOB_LEASE_DURATION_MS: '0' })).toThrow();
    expect(() => loadApiEnv({ JOB_HEARTBEAT_INTERVAL_MS: '-5' })).toThrow();
    expect(() => loadApiEnv({ AI_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadApiEnv({ EMBEDDING_DIMENSION: '0' })).toThrow();
    expect(() => loadApiEnv({ GOOGLE_DRIVE_API_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadApiEnv({ GOOGLE_DRIVE_OAUTH_CALLBACK_URL: 'not-a-url' })).toThrow();
    expect(() => loadApiEnv({ DRIVE_MAX_FILE_SIZE_BYTES: '0' })).toThrow();
    expect(() => loadApiEnv({ DRIVE_MAX_EXTRACTED_CHARS: '-1' })).toThrow();
    expect(() => loadApiEnv({ DRIVE_CHUNK_MAX_CHARS: '0' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_PAIRING_TTL_SECONDS: '59' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_PAIRING_TTL_SECONDS: '901' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_TOKEN_TTL_HOURS: '0' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_TOKEN_TTL_HOURS: '169' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_CONSENT_TTL_SECONDS: '29' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_CONSENT_TTL_SECONDS: '901' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_DEFAULT_PORT: '80' })).toThrow();
    expect(() => loadApiEnv({ LOCAL_AGENT_DEFAULT_PORT: '65536' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_PRESENCE_TTL_SECONDS: '9' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_PRESENCE_TTL_SECONDS: '301' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_PRESENCE_HEARTBEAT_SECONDS: '4' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_PRESENCE_HEARTBEAT_SECONDS: '121' })).toThrow();
    expect(() =>
      loadApiEnv({
        COLLAB_PRESENCE_TTL_SECONDS: '30',
        COLLAB_PRESENCE_HEARTBEAT_SECONDS: '30',
      }),
    ).toThrow();
    expect(() =>
      loadApiEnv({
        COLLAB_PRESENCE_TTL_SECONDS: '20',
        COLLAB_PRESENCE_HEARTBEAT_SECONDS: '25',
      }),
    ).toThrow();
    expect(() => loadApiEnv({ COLLAB_RATE_LIMIT_WINDOW_MS: '999' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_RATE_LIMIT_WINDOW_MS: '60001' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_RATE_LIMIT_MAX_EVENTS: '0' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_RATE_LIMIT_MAX_EVENTS: '501' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_COMMENT_MAX_PER_MINUTE: '0' })).toThrow();
    expect(() => loadApiEnv({ COLLAB_COMMENT_MAX_PER_MINUTE: '121' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_MAX_STAGES: '0' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_MAX_STAGES: '5' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_MAX_TOKENS: '499' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_MAX_TOKENS: '200001' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '999' })).toThrow();
    expect(() => loadApiEnv({ AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '120001' })).toThrow();
  });

  it('parses Phase 10c multi-agent budget and timeout configuration within bounds', () => {
    const config = loadApiEnv({
      AI_MULTI_AGENT_MAX_STAGES: '3',
      AI_MULTI_AGENT_MAX_TOKENS: '32000',
      AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '45000',
    });

    expect(config.multiAgent).toEqual({
      maxStages: 3,
      maxTokens: 32_000,
      stageTimeoutMs: 45_000,
    });
  });

  it('parses Phase 10b collaboration configuration within safe bounds', () => {
    const config = loadApiEnv({
      COLLAB_PRESENCE_TTL_SECONDS: '90',
      COLLAB_PRESENCE_HEARTBEAT_SECONDS: '20',
      COLLAB_RATE_LIMIT_WINDOW_MS: '15000',
      COLLAB_RATE_LIMIT_MAX_EVENTS: '60',
      COLLAB_COMMENT_MAX_PER_MINUTE: '25',
    });

    expect(config.collaboration).toEqual({
      presenceTtlSeconds: 90,
      presenceHeartbeatSeconds: 20,
      rateLimitWindowMs: 15_000,
      rateLimitMaxEvents: 60,
      commentMaxPerMinute: 25,
    });
  });

  it('parses Phase 9 Local Agent configuration and comma-separated CORS origins', () => {
    const config = loadApiEnv({
      CORS_ORIGIN: ' http://localhost:3000/ , http://127.0.0.1:3000 , http://localhost:3000 ',
      LOCAL_AGENT_PAIRING_TTL_SECONDS: '60',
      LOCAL_AGENT_TOKEN_TTL_HOURS: '168',
      LOCAL_AGENT_CONSENT_TTL_SECONDS: '30',
      LOCAL_AGENT_DEFAULT_PORT: '4888',
    });

    expect(config.localAgentPairingTtlSeconds).toBe(60);
    expect(config.localAgentTokenTtlHours).toBe(168);
    expect(config.localAgentConsentTtlSeconds).toBe(30);
    expect(config.localAgentDefaultPort).toBe(4888);
    expect(parseAllowedCorsOrigins(config.corsOrigin)).toEqual([
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);
  });

  it('parses optional Phase 7 Google Drive configuration', () => {
    const config = loadApiEnv({
      GOOGLE_DRIVE_CLIENT_ID: 'drive-client-id',
      GOOGLE_DRIVE_CLIENT_SECRET: 'drive-client-secret',
      GOOGLE_DRIVE_OAUTH_BASE_URL: 'https://accounts.example.com/',
      GOOGLE_DRIVE_TOKEN_URL: 'https://oauth.example.com/token/',
      GOOGLE_DRIVE_REVOKE_URL: 'https://oauth.example.com/revoke/',
      GOOGLE_DRIVE_API_BASE_URL: 'https://drive.example.com/drive/v3/',
      GOOGLE_DRIVE_OAUTH_CALLBACK_URL: 'http://localhost:3000/workspaces/drive/callback',
      GOOGLE_DRIVE_STATE_SECRET: 'drive-state-secret',
      DRIVE_MAX_FILE_SIZE_BYTES: '1048576',
      DRIVE_MAX_EXTRACTED_CHARS: '50000',
      DRIVE_CHUNK_MAX_CHARS: '1500',
    });

    expect(config.googleDriveClientId).toBe('drive-client-id');
    expect(config.googleDriveClientSecret).toBe('drive-client-secret');
    expect(config.googleDriveOauthBaseUrl).toBe('https://accounts.example.com');
    expect(config.googleDriveTokenUrl).toBe('https://oauth.example.com/token');
    expect(config.googleDriveRevokeUrl).toBe('https://oauth.example.com/revoke');
    expect(config.googleDriveApiBaseUrl).toBe('https://drive.example.com/drive/v3');
    expect(config.googleDriveOauthCallbackUrl).toBe(
      'http://localhost:3000/workspaces/drive/callback',
    );
    expect(config.googleDriveStateSecret).toBe('drive-state-secret');
    expect(config.driveMaxFileSizeBytes).toBe(1_048_576);
    expect(config.driveMaxExtractedChars).toBe(50_000);
    expect(config.driveChunkMaxChars).toBe(1_500);
  });

  it('parses optional Phase 5 AI chat and embedding configuration via @atlas/ai-sdk', () => {
    const config = loadApiEnv({
      AI_PROVIDER: 'openai-compatible',
      AI_API_KEY: 'test-ai-key',
      AI_MODEL: 'gpt-4.1-mini',
      AI_BASE_URL: 'https://llm.example.com/v1/',
      AI_REQUEST_TIMEOUT_MS: '45000',
      EMBEDDING_PROVIDER: 'openai',
      EMBEDDING_API_KEY: 'test-embed-key',
      EMBEDDING_MODEL: 'text-embedding-3-small',
      EMBEDDING_DIMENSION: '1536',
      EMBEDDING_BASE_URL: 'https://embed.example.com/v1/',
    });

    expect(config.ai.chat).toEqual({
      provider: 'openai-compatible',
      apiKey: 'test-ai-key',
      model: 'gpt-4.1-mini',
      baseUrl: 'https://llm.example.com/v1',
      requestTimeoutMs: 45_000,
    });
    expect(config.ai.embedding).toEqual({
      provider: 'openai',
      apiKey: 'test-embed-key',
      model: 'text-embedding-3-small',
      dimension: 1536,
      baseUrl: 'https://embed.example.com/v1',
    });
    expect(config.ai.requestTimeoutMs).toBe(45_000);

    const boundedConfig = loadApiEnv({ SEMANTIC_SEARCH_MAX_CANDIDATES: '5000' });
    expect(boundedConfig.semanticSearchMaxCandidates).toBe(5_000);
    expect(() => loadApiEnv({ SEMANTIC_SEARCH_MAX_CANDIDATES: '99' })).toThrow();
    expect(() => loadApiEnv({ SEMANTIC_SEARCH_MAX_CANDIDATES: '20001' })).toThrow();
  });

  it('parses bounded auth rate-limit and webhook max-bytes settings', () => {
    const config = loadApiEnv({
      AUTH_LOGIN_RATE_LIMIT_MAX: '25',
      AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      AUTH_REGISTER_RATE_LIMIT_MAX: '12',
      AUTH_REGISTER_RATE_LIMIT_WINDOW_MS: '120000',
      GITHUB_WEBHOOK_MAX_BYTES: '10485760',
    });

    expect(config.authRateLimit).toEqual({
      loginMax: 25,
      loginWindowMs: 60_000,
      registerMax: 12,
      registerWindowMs: 120_000,
    });
    expect(config.githubWebhookMaxBytes).toBe(10_485_760);

    expect(() => loadApiEnv({ AUTH_LOGIN_RATE_LIMIT_MAX: '0' })).toThrow();
    expect(() => loadApiEnv({ AUTH_LOGIN_RATE_LIMIT_MAX: '1001' })).toThrow();
    expect(() => loadApiEnv({ AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '999' })).toThrow();
    expect(() => loadApiEnv({ AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '86400001' })).toThrow();
    expect(() => loadApiEnv({ AUTH_REGISTER_RATE_LIMIT_MAX: '0' })).toThrow();
    expect(() => loadApiEnv({ AUTH_REGISTER_RATE_LIMIT_MAX: '1001' })).toThrow();
    expect(() => loadApiEnv({ AUTH_REGISTER_RATE_LIMIT_WINDOW_MS: '999' })).toThrow();
    expect(() => loadApiEnv({ AUTH_REGISTER_RATE_LIMIT_WINDOW_MS: '86400001' })).toThrow();
    expect(() => loadApiEnv({ GITHUB_WEBHOOK_MAX_BYTES: '1023' })).toThrow();
    expect(() => loadApiEnv({ GITHUB_WEBHOOK_MAX_BYTES: '52428801' })).toThrow();
  });

  it('requires dedicated OAuth state secrets in production when OAuth credentials are configured (L10)', () => {
    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        GITHUB_CLIENT_ID: 'gh-client-id',
      }),
    ).toThrow(/GITHUB_STATE_SECRET/);
    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        GITHUB_CLIENT_SECRET: 'gh-client-secret',
        GITHUB_STATE_SECRET: '   ',
      }),
    ).toThrow(/GITHUB_STATE_SECRET/);

    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        GOOGLE_DRIVE_CLIENT_ID: 'gd-client-id',
      }),
    ).toThrow(/GOOGLE_DRIVE_STATE_SECRET/);
    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        GOOGLE_DRIVE_CLIENT_SECRET: 'gd-client-secret',
        GOOGLE_DRIVE_STATE_SECRET: '   ',
      }),
    ).toThrow(/GOOGLE_DRIVE_STATE_SECRET/);

    const validProd = loadApiEnv({
      NODE_ENV: 'production',
      GITHUB_CLIENT_ID: 'gh-client-id',
      GITHUB_CLIENT_SECRET: 'gh-client-secret',
      GITHUB_STATE_SECRET: 'prod-github-state-secret',
      GOOGLE_DRIVE_CLIENT_ID: 'gd-client-id',
      GOOGLE_DRIVE_CLIENT_SECRET: 'gd-client-secret',
      GOOGLE_DRIVE_STATE_SECRET: 'prod-drive-state-secret',
    });
    expect(validProd.githubStateSecret).toBe('prod-github-state-secret');
    expect(validProd.googleDriveStateSecret).toBe('prod-drive-state-secret');
  });
});
