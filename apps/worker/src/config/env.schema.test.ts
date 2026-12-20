import { describe, expect, it } from 'vitest';
import { DEFAULT_QUEUE_LIMITS } from '@atlas/contracts';
import { loadWorkerEnv } from './env.schema';

describe('loadWorkerEnv', () => {
  it('loads default loopback host, health port, lease timings, and queue limits', () => {
    const cfg = loadWorkerEnv({});
    expect(cfg.healthHost).toBe('127.0.0.1');
    expect(cfg.healthPort).toBe(4001);
    expect(cfg.indexVersion).toBe('v1');
    expect(cfg.jobLeaseDurationMs).toBe(60_000);
    expect(cfg.jobHeartbeatIntervalMs).toBe(15_000);
    expect(cfg.githubApiBaseUrl).toBe('https://api.github.com');
    expect(cfg.databaseUrl).toBeUndefined();
    expect(cfg.redisUrl).toBeUndefined();
    expect(cfg.tokenEncryptionKey).toBeUndefined();
    expect(cfg.tokenEncryptionKeyVersion).toBe('v1');
    expect(cfg.tokenEncryptionKeys).toEqual({});
    expect(cfg.githubAppId).toBeUndefined();
    expect(cfg.githubAppPrivateKey).toBeUndefined();
    expect(cfg.googleDriveClientId).toBeUndefined();
    expect(cfg.googleDriveClientSecret).toBeUndefined();
    expect(cfg.googleDriveTokenUrl).toBe('https://oauth2.googleapis.com/token');
    expect(cfg.googleDriveApiBaseUrl).toBe('https://www.googleapis.com/drive/v3');
    expect(cfg.driveMaxFileSizeBytes).toBe(2_097_152);
    expect(cfg.driveMaxExtractedChars).toBe(200_000);
    expect(cfg.driveChunkMaxChars).toBe(2_000);
    expect(cfg.semanticSearchMaxCandidates).toBe(2_000);
    expect(cfg.queueLimits).toEqual(DEFAULT_QUEUE_LIMITS);
    expect(cfg.aiSdk).toEqual({
      chat: {
        provider: undefined,
        apiKey: undefined,
        model: undefined,
        baseUrl: undefined,
        requestTimeoutMs: 60_000,
      },
      embedding: {
        provider: undefined,
        apiKey: undefined,
        model: undefined,
        dimension: undefined,
        baseUrl: undefined,
      },
      requestTimeoutMs: 60_000,
    });
    expect(cfg.multiAgent).toEqual({
      maxStages: 4,
      maxTokens: 16_000,
      stageTimeoutMs: 20_000,
    });
  });

  it('parses optional database, redis, GitHub App, lease, and queue limit overrides', () => {
    const cfg = loadWorkerEnv({
      NODE_ENV: 'production',
      WORKER_HEALTH_HOST: '0.0.0.0',
      WORKER_HEALTH_PORT: '4010',
      DATABASE_URL: 'file:../../../data/atlas-test.db',
      REDIS_URL: 'redis://127.0.0.1:6379',
      INDEX_VERSION: 'v2',
      JOB_LEASE_DURATION_MS: '90000',
      JOB_HEARTBEAT_INTERVAL_MS: '20000',
      GITHUB_APP_ID: '12345',
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
      GITHUB_API_BASE_URL: 'https://github.example.com/api/v3/',
      MAX_CONCURRENT_REPO_SYNCS: '4',
      MAX_INDEXING_WORKERS: '3',
      SEMANTIC_SEARCH_MAX_CANDIDATES: '5000',
    });

    expect(cfg.nodeEnv).toBe('production');
    expect(cfg.healthHost).toBe('0.0.0.0');
    expect(cfg.healthPort).toBe(4010);
    expect(cfg.databaseUrl).toBe('file:../../../data/atlas-test.db');
    expect(cfg.redisUrl).toBe('redis://127.0.0.1:6379');
    expect(cfg.indexVersion).toBe('v2');
    expect(cfg.jobLeaseDurationMs).toBe(90_000);
    expect(cfg.jobHeartbeatIntervalMs).toBe(20_000);
    expect(cfg.githubAppId).toBe('12345');
    expect(cfg.githubAppPrivateKey).toContain('PRIVATE KEY');
    expect(cfg.githubApiBaseUrl).toBe('https://github.example.com/api/v3');
    expect(cfg.semanticSearchMaxCandidates).toBe(5_000);
    expect(cfg.queueLimits.maxConcurrentRepoSyncs).toBe(4);
    expect(cfg.queueLimits.maxIndexingWorkers).toBe(3);
  });

  it('rejects heartbeat intervals greater than or equal to lease duration', () => {
    expect(() =>
      loadWorkerEnv({
        JOB_LEASE_DURATION_MS: '30000',
        JOB_HEARTBEAT_INTERVAL_MS: '30000',
      }),
    ).toThrow(/JOB_HEARTBEAT_INTERVAL_MS/);
  });

  it('parses optional Phase 5 AI and embedding configuration via @atlas/ai-sdk', () => {
    const cfg = loadWorkerEnv({
      AI_PROVIDER: 'openai-compatible',
      AI_API_KEY: 'ai-test-key',
      AI_MODEL: 'gpt-4o-mini',
      AI_BASE_URL: 'https://llm.internal.example/v1/',
      AI_REQUEST_TIMEOUT_MS: '45000',
      EMBEDDING_PROVIDER: 'openai-compatible',
      EMBEDDING_API_KEY: 'embed-test-key',
      EMBEDDING_MODEL: 'text-embedding-3-small',
      EMBEDDING_DIMENSION: '1536',
      EMBEDDING_BASE_URL: 'https://embed.internal.example/v1/',
    });

    expect(cfg.aiSdk).toEqual({
      chat: {
        provider: 'openai-compatible',
        apiKey: 'ai-test-key',
        model: 'gpt-4o-mini',
        baseUrl: 'https://llm.internal.example/v1',
        requestTimeoutMs: 45_000,
      },
      embedding: {
        provider: 'openai-compatible',
        apiKey: 'embed-test-key',
        model: 'text-embedding-3-small',
        dimension: 1536,
        baseUrl: 'https://embed.internal.example/v1',
      },
      requestTimeoutMs: 45_000,
    });
  });

  it('rejects invalid Phase 5 AI or embedding environment values', () => {
    expect(() => loadWorkerEnv({ EMBEDDING_PROVIDER: 'invalid-provider' })).toThrow();
    expect(() => loadWorkerEnv({ EMBEDDING_DIMENSION: '0' })).toThrow();
    expect(() => loadWorkerEnv({ EMBEDDING_BASE_URL: 'not-a-url' })).toThrow();
  });

  it('parses token encryption and Phase 7 Google Drive configuration overrides', () => {
    const cfg = loadWorkerEnv({
      TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      TOKEN_ENCRYPTION_KEY_VERSION: 'v2',
      TOKEN_ENCRYPTION_KEYS_JSON: JSON.stringify({
        v1: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      }),
      GOOGLE_DRIVE_CLIENT_ID: 'drive-client-id',
      GOOGLE_DRIVE_CLIENT_SECRET: 'drive-client-secret',
      GOOGLE_DRIVE_TOKEN_URL: 'https://oauth.internal.example/token/',
      GOOGLE_DRIVE_API_BASE_URL: 'https://drive.internal.example/drive/v3/',
      DRIVE_MAX_FILE_SIZE_BYTES: '1048576',
      DRIVE_MAX_EXTRACTED_CHARS: '50000',
      DRIVE_CHUNK_MAX_CHARS: '1500',
    });

    expect(cfg.tokenEncryptionKey).toBe(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    );
    expect(cfg.tokenEncryptionKeyVersion).toBe('v2');
    expect(cfg.tokenEncryptionKeys).toEqual({
      v1: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    });
    expect(cfg.googleDriveClientId).toBe('drive-client-id');
    expect(cfg.googleDriveClientSecret).toBe('drive-client-secret');
    expect(cfg.googleDriveTokenUrl).toBe('https://oauth.internal.example/token');
    expect(cfg.googleDriveApiBaseUrl).toBe('https://drive.internal.example/drive/v3');
    expect(cfg.driveMaxFileSizeBytes).toBe(1_048_576);
    expect(cfg.driveMaxExtractedChars).toBe(50_000);
    expect(cfg.driveChunkMaxChars).toBe(1_500);
  });

  it('rejects invalid token encryption or Google Drive configuration values', () => {
    expect(() => loadWorkerEnv({ TOKEN_ENCRYPTION_KEYS_JSON: '{not-json' })).toThrow();
    expect(() => loadWorkerEnv({ TOKEN_ENCRYPTION_KEYS_JSON: '["v1"]' })).toThrow();
    expect(() => loadWorkerEnv({ GOOGLE_DRIVE_TOKEN_URL: 'not-a-url' })).toThrow();
    expect(() => loadWorkerEnv({ GOOGLE_DRIVE_API_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadWorkerEnv({ DRIVE_MAX_FILE_SIZE_BYTES: '0' })).toThrow();
    expect(() => loadWorkerEnv({ DRIVE_MAX_EXTRACTED_CHARS: '-1' })).toThrow();
    expect(() => loadWorkerEnv({ DRIVE_CHUNK_MAX_CHARS: '0' })).toThrow();
  });

  it('parses AI_MULTI_AGENT_* defaults, overrides, and rejects out-of-bounds values', () => {
    const cfg = loadWorkerEnv({
      AI_MULTI_AGENT_MAX_STAGES: '3',
      AI_MULTI_AGENT_MAX_TOKENS: '24000',
      AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '15000',
    });

    expect(cfg.multiAgent).toEqual({
      maxStages: 3,
      maxTokens: 24_000,
      stageTimeoutMs: 15_000,
    });

    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_MAX_STAGES: '0' })).toThrow();
    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_MAX_STAGES: '5' })).toThrow();
    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_MAX_TOKENS: '499' })).toThrow();
    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_MAX_TOKENS: '200001' })).toThrow();
    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '999' })).toThrow();
    expect(() => loadWorkerEnv({ AI_MULTI_AGENT_STAGE_TIMEOUT_MS: '120001' })).toThrow();
    expect(() => loadWorkerEnv({ SEMANTIC_SEARCH_MAX_CANDIDATES: '99' })).toThrow();
    expect(() => loadWorkerEnv({ SEMANTIC_SEARCH_MAX_CANDIDATES: '20001' })).toThrow();
  });
});
