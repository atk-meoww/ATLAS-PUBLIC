import { createLogger } from '@atlas/logger';
import { DEFAULT_QUEUE_LIMITS } from '@atlas/contracts';
import type { PrismaClient } from '@atlas/database';
import type { IndexingJobLogEntry } from '@atlas/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { TokenEncryptionConfigError, WorkerTokenEncryption } from '../common/token-encryption';
import {
  classifyJobError,
  DriveAuthError,
  DriveConfigurationError,
  DriveItemDeselectedError,
  DriveNotFoundError,
  DriveRateLimitError,
  DriveTransientError,
  IntegrationDisconnectedError,
  JobCancelledError,
} from '../indexing/backoff';
import { buildBullmqJobId } from '../indexing/incremental-indexer';
import {
  RedisSlotLockManager,
  WorkerJobCoordinator,
  type RedisSlotClient,
  type WorkerLeaseStore,
  type WorkerRequeuePort,
} from '../workers/bullmq-runner';
import { WorkerDriveHttpClient } from './drive-http-client';
import {
  DriveSyncRunner,
  PrismaWorkerDriveSyncStore,
  type CommitDriveDocumentChunksInput,
  type DriveSyncPolicyState,
  type StagedDriveDocumentChunk,
  type WorkerDriveSyncStore,
} from './drive-sync-runner';

const TEST_KEY_V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_KEY_V2 = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

interface InMemoryDriveState {
  policy: DriveSyncPolicyState;
  chunks: Map<string, StagedDriveDocumentChunk[]>;
  logs: Map<string, IndexingJobLogEntry[]>;
  revokedReasons: string[];
  commitCalls: number;
  skipCalls: number;
}

/**
 * Clearly labeled in-memory test double for WorkerDriveSyncStore (used in tests only).
 */
function createInMemoryDriveStore(overrides?: Partial<DriveSyncPolicyState>): {
  store: WorkerDriveSyncStore;
  state: InMemoryDriveState;
  tokenEncryption: WorkerTokenEncryption;
} {
  const tokenEncryption = new WorkerTokenEncryption({
    tokenEncryptionKey: TEST_KEY_V2,
    tokenEncryptionKeyVersion: 'v2',
    tokenEncryptionKeys: { v1: TEST_KEY_V1 },
  });

  const workspaceId = overrides?.workspaceId ?? 'ws-drive-1';
  const defaultPolicy: DriveSyncPolicyState = {
    workspaceId,
    driveItemId: 'drive-item-1',
    integrationId: 'integ-drive-1',
    integrationProvider: 'GOOGLE_DRIVE',
    integrationStatus: 'ACTIVE',
    encryptedAccessToken: tokenEncryption.encrypt('ya29.valid-access-token', workspaceId)
      .ciphertext,
    encryptedRefreshToken: tokenEncryption.encrypt('1//valid-refresh-token', workspaceId)
      .ciphertext,
    tokenExpiresAt: new Date(Date.now() + 3_600_000),
    driveItem: {
      id: 'drive-item-1',
      externalFileId: 'gdoc-file-1',
      name: 'Incident Runbook.md',
      mimeType: 'text/markdown',
      kind: 'FILE',
      selected: true,
      sizeBytes: 512,
      syncStatus: 'PENDING',
    },
    job: {
      id: 'job-drive-1',
      status: 'PROCESSING',
      cancelRequested: false,
      pauseRequested: false,
      leaseOwner: 'worker-1',
    },
    ...overrides,
  };

  const state: InMemoryDriveState = {
    policy: defaultPolicy,
    chunks: new Map(),
    logs: new Map(),
    revokedReasons: [],
    commitCalls: 0,
    skipCalls: 0,
  };

  const store: WorkerDriveSyncStore = {
    getDriveSyncState: async ({ workspaceId: wsId, driveItemId, indexingJobId }) => {
      if (
        wsId !== state.policy.workspaceId ||
        driveItemId !== state.policy.driveItemId ||
        indexingJobId !== state.policy.job.id
      ) {
        return null;
      }
      return {
        ...state.policy,
        driveItem: { ...state.policy.driveItem },
        job: { ...state.policy.job },
      };
    },
    appendJobLog: async (jobId, entry) => {
      const prev = state.logs.get(jobId) ?? [];
      state.logs.set(jobId, [...prev, entry]);
    },
    persistRefreshedAccessToken: async ({ encryptedAccessToken, tokenExpiresAt }) => {
      state.policy.encryptedAccessToken = encryptedAccessToken;
      state.policy.tokenExpiresAt = tokenExpiresAt;
    },
    markDriveIntegrationRevoked: async ({ reason }) => {
      state.revokedReasons.push(reason);
      state.policy.integrationStatus = 'REVOKED';
      state.policy.encryptedAccessToken = null;
      state.policy.encryptedRefreshToken = null;
      state.policy.tokenExpiresAt = null;
      state.policy.driveItem.selected = false;
      state.policy.driveItem.syncStatus = 'DISCONNECTED';
      state.chunks.delete(state.policy.driveItemId);
    },
    completeDriveSyncSkipped: async ({ driveItemId }) => {
      if (state.policy.job.cancelRequested || state.policy.job.status === 'CANCELLED') {
        throw new JobCancelledError('Cancelled before skip commit');
      }
      if (!state.policy.driveItem.selected) {
        throw new DriveItemDeselectedError();
      }
      state.skipCalls += 1;
      state.chunks.delete(driveItemId);
      state.policy.driveItem.syncStatus = 'SKIPPED';
      state.policy.job.status = 'COMPLETED';
    },
    commitDriveDocumentChunks: async (input: CommitDriveDocumentChunksInput) => {
      if (state.policy.job.cancelRequested || state.policy.job.status === 'CANCELLED') {
        throw new JobCancelledError('Cancelled before chunk commit');
      }
      if (!state.policy.driveItem.selected) {
        throw new DriveItemDeselectedError();
      }
      state.commitCalls += 1;
      state.chunks.set(input.driveItemId, input.chunks);
      state.policy.driveItem.syncStatus = 'INDEXED';
      state.policy.job.status = 'COMPLETED';
    },
  };

  return { store, state, tokenEncryption };
}

class InMemoryRedisSlotClient implements RedisSlotClient {
  private readonly store = new Map<string, string>();

  async set(key: string, value: string): Promise<'OK' | null> {
    if (this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return 'OK';
  }

  async eval(script: string, _numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    const key = String(args[0]);
    const owner = String(args[1]);
    if (this.store.get(key) !== owner) {
      return 0;
    }
    if (script.includes('DEL')) {
      this.store.delete(key);
    }
    return 1;
  }
}

describe('Phase 7 Worker Google Drive Document Integration', () => {
  describe('WorkerTokenEncryption', () => {
    it('encrypts/decrypts with workspace AAD and supports keyVersion fallback via TOKEN_ENCRYPTION_KEYS_JSON', () => {
      const legacyEncryptor = new WorkerTokenEncryption({
        tokenEncryptionKey: TEST_KEY_V1,
        tokenEncryptionKeyVersion: 'v1',
      });
      const legacyCipher = legacyEncryptor.encrypt('refresh-token-secret', 'ws-a');
      expect(legacyCipher.ciphertext.startsWith('enc:v1:v1:')).toBe(true);

      const rotatedEncryptor = new WorkerTokenEncryption({
        tokenEncryptionKey: TEST_KEY_V2,
        tokenEncryptionKeyVersion: 'v2',
        tokenEncryptionKeys: { v1: TEST_KEY_V1 },
      });

      expect(rotatedEncryptor.decrypt(legacyCipher.ciphertext, 'ws-a')).toBe(
        'refresh-token-secret',
      );
      expect(() => rotatedEncryptor.decrypt(legacyCipher.ciphertext, 'ws-b')).toThrow();
    });

    it('fails closed with TokenEncryptionConfigError when encryption key is missing', () => {
      const unconfigured = new WorkerTokenEncryption({});
      expect(() => unconfigured.encrypt('secret', 'ws-a')).toThrow(TokenEncryptionConfigError);
    });
  });

  describe('backoff.ts Drive error classification', () => {
    it('classifies permanent vs retryable Drive errors cleanly', () => {
      const permanentErrors = [
        new DriveAuthError('invalid_grant'),
        new DriveNotFoundError('missing file'),
        new DriveConfigurationError('missing client id'),
        new DriveItemDeselectedError(),
        new TokenEncryptionConfigError('missing key'),
      ];

      for (const err of permanentErrors) {
        expect(classifyJobError(err).kind).toBe('permanent');
      }

      const rateLimited = classifyJobError(new DriveRateLimitError('rate limited', 42));
      expect(rateLimited.kind).toBe('retryable');
      expect(rateLimited.code).toBe('DRIVE_RATE_LIMIT');
      expect(rateLimited.retryAfterMs).toBe(42_000);

      const transient = classifyJobError(new DriveTransientError('503 upstream'));
      expect(transient.kind).toBe('retryable');
      expect(transient.code).toBe('DRIVE_TRANSIENT_ERROR');
    });
  });

  describe('WorkerDriveHttpClient (mocked fetch)', () => {
    it('refreshes OAuth access token and maps invalid_grant/401/403 to permanent DriveAuthError', async () => {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              access_token: 'ya29.refreshed-token',
              expires_in: 3600,
              scope: 'https://www.googleapis.com/auth/drive.readonly',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Token has been expired or revoked.',
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '17' } }),
        );

      const client = new WorkerDriveHttpClient({
        clientId: 'client-id-1',
        clientSecret: 'client-secret-1',
        tokenUrl: 'https://oauth2.example.test/token',
        apiBaseUrl: 'https://drive.example.test/drive/v3',
        fetchFn: mockFetch,
        nowFn: () => 1_700_000_000_000,
      });

      const refreshed = await client.refreshAccessToken('1//refresh-1');
      expect(refreshed.accessToken).toBe('ya29.refreshed-token');
      expect(refreshed.expiresInSeconds).toBe(3600);
      expect(mockFetch.mock.calls[0]?.[0]).toBe('https://oauth2.example.test/token');

      await expect(client.refreshAccessToken('1//revoked-refresh')).rejects.toBeInstanceOf(
        DriveAuthError,
      );

      try {
        await client.downloadFileMedia('ya29.tok', 'file-1', { maxBytes: 1024 });
        expect.unreachable('Expected DriveRateLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(DriveRateLimitError);
        expect((error as DriveRateLimitError).retryAfterSeconds).toBe(17);
      }
    });

    it('enforces streaming byte cap on media downloads', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600).fill(0x61));
          controller.enqueue(new Uint8Array(600).fill(0x62));
          controller.close();
        },
      });
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      );

      const client = new WorkerDriveHttpClient({ fetchFn: mockFetch });
      const res = await client.downloadFileMedia('ya29.tok', 'big-file', { maxBytes: 1000 });
      expect(res.exceededMaxBytes).toBe(true);
    });
  });

  describe('DriveSyncRunner extraction, redaction, policy & source-isolation proofs', () => {
    it('redacts secrets (sk-, Bearer, PEM, API_KEY=), truncates, chunks, and tags every chunk sourceTag=document', async () => {
      const { store, state, tokenEncryption } = createInMemoryDriveStore();

      const rawDoc = [
        '# Service Credentials Note',
        'OPENAI_KEY=sk-' + 'proj1234567890abcdef1234567890',
        'Authorization: Bearer super_secret_bearer_token_987654',
        'API_KEY="my-literal-api-key-value-999"',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY-----',
        'Safe operational documentation line for engineers.',
      ].join('\n');

      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(rawDoc, {
          status: 200,
          headers: { 'content-type': 'text/markdown' },
        }),
      );

      const runner = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 500,
        chunkMaxChars: 120,
        logger: createLogger({ service: 'worker-test', level: 'silent' }),
      });

      const result = await runner.processDriveSync({
        indexingJobId: 'job-drive-1',
        workspaceId: 'ws-drive-1',
        driveItemId: 'drive-item-1',
        actorUserId: 'user-1',
      });

      expect(result.outcome).toBe('indexed');
      expect(result.syncStatus).toBe('INDEXED');
      expect(result.chunksWritten).toBeGreaterThanOrEqual(2);

      const storedChunks = state.chunks.get('drive-item-1') ?? [];
      expect(storedChunks.length).toBe(result.chunksWritten);

      for (const chunk of storedChunks) {
        expect(chunk.sourceTag).toBe('document');
        expect(chunk.content.length).toBeLessThanOrEqual(120);
        expect(chunk.content).not.toContain('sk-' + 'proj1234567890abcdef1234567890');
        expect(chunk.content).not.toContain('super_secret_bearer_token_987654');
        expect(chunk.content).not.toContain('my-literal-api-key-value-999');
        expect(chunk.content).not.toContain('MIIEowIBAAKCAQEAsecret');
      }
      expect(storedChunks.map((c) => c.content).join('')).toContain(
        'Safe operational documentation line',
      );
    });

    it('exports Google Docs as text/plain and Google Sheets as text/csv', async () => {
      const { store, state, tokenEncryption } = createInMemoryDriveStore({
        driveItem: {
          id: 'drive-item-1',
          externalFileId: 'gsheet-99',
          name: 'Q4 Errors',
          mimeType: 'application/vnd.google-apps.spreadsheet',
          kind: 'FILE',
          selected: true,
          sizeBytes: null,
          syncStatus: 'PENDING',
        },
      });

      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response('service,count\napi,42\n', {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        }),
      );

      const runner = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          apiBaseUrl: 'https://drive.test/drive/v3',
          fetchFn: mockFetch,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      const res = await runner.processDriveSync({
        indexingJobId: 'job-drive-1',
        workspaceId: 'ws-drive-1',
        driveItemId: 'drive-item-1',
        actorUserId: 'user-1',
      });

      expect(res.syncStatus).toBe('INDEXED');
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'https://drive.test/drive/v3/files/gsheet-99/export?mimeType=text%2Fcsv',
      );
      expect(state.chunks.get('drive-item-1')?.[0]?.content).toContain('service,count');
    });

    it('marks folders, oversized files, and unsupported binaries as SKIPPED without failing', async () => {
      const cases = [
        {
          name: 'folder',
          driveItem: {
            id: 'drive-item-1',
            externalFileId: 'folder-1',
            name: 'Architecture Docs',
            mimeType: 'application/vnd.google-apps.folder',
            kind: 'FOLDER' as const,
            selected: true,
            sizeBytes: null,
            syncStatus: 'PENDING' as const,
          },
          fetchResponse: null,
        },
        {
          name: 'oversized',
          driveItem: {
            id: 'drive-item-1',
            externalFileId: 'large-log-1',
            name: 'huge.log',
            mimeType: 'text/plain',
            kind: 'FILE' as const,
            selected: true,
            sizeBytes: 5_000_000,
            syncStatus: 'PENDING' as const,
          },
          fetchResponse: null,
        },
        {
          name: 'unsupported binary mime',
          driveItem: {
            id: 'drive-item-1',
            externalFileId: 'bin-1',
            name: 'archive.zip',
            mimeType: 'application/zip',
            kind: 'FILE' as const,
            selected: true,
            sizeBytes: 1200,
            syncStatus: 'PENDING' as const,
          },
          fetchResponse: null,
        },
        {
          name: 'null-byte binary payload',
          driveItem: {
            id: 'drive-item-1',
            externalFileId: 'disguised-bin',
            name: 'weird.txt',
            mimeType: 'text/plain',
            kind: 'FILE' as const,
            selected: true,
            sizeBytes: 16,
            syncStatus: 'PENDING' as const,
          },
          fetchResponse: new Response(Buffer.from([0x61, 0x62, 0x00, 0x63]), { status: 200 }),
        },
      ];

      for (const testCase of cases) {
        const { store, state, tokenEncryption } = createInMemoryDriveStore({
          driveItem: testCase.driveItem,
        });
        const mockFetch = vi.fn<typeof fetch>();
        if (testCase.fetchResponse) {
          mockFetch.mockResolvedValueOnce(testCase.fetchResponse);
        }

        const runner = new DriveSyncRunner({
          store,
          driveClient: new WorkerDriveHttpClient({
            clientId: 'cid',
            clientSecret: 'csec',
            fetchFn: mockFetch,
          }),
          tokenEncryption,
          maxFileSizeBytes: 1024 * 1024,
          maxExtractedChars: 50_000,
          chunkMaxChars: 2_000,
        });

        const result = await runner.processDriveSync({
          indexingJobId: 'job-drive-1',
          workspaceId: 'ws-drive-1',
          driveItemId: 'drive-item-1',
          actorUserId: 'user-1',
        });

        expect(result.outcome, testCase.name).toBe('skipped');
        expect(result.syncStatus, testCase.name).toBe('SKIPPED');
        expect(state.policy.driveItem.syncStatus, testCase.name).toBe('SKIPPED');
        expect(state.chunks.get('drive-item-1'), testCase.name).toBeUndefined();
        if (!testCase.fetchResponse) {
          expect(mockFetch).not.toHaveBeenCalled();
        }
      }
    });

    it('refreshes expired access token and persists re-encrypted token; marks REVOKED on invalid_grant', async () => {
      const { store, state, tokenEncryption } = createInMemoryDriveStore({
        tokenExpiresAt: new Date(Date.now() - 10_000),
      });
      const initialEncrypted = state.policy.encryptedAccessToken;

      const mockFetchSuccess = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: 'ya29.brand-new-token', expires_in: 3600 }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(new Response('Updated runbook content', { status: 200 }));

      const runnerSuccess = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetchSuccess,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      const okRes = await runnerSuccess.processDriveSync({
        indexingJobId: 'job-drive-1',
        workspaceId: 'ws-drive-1',
        driveItemId: 'drive-item-1',
        actorUserId: 'user-1',
      });
      expect(okRes.syncStatus).toBe('INDEXED');
      expect(state.policy.encryptedAccessToken).not.toBe(initialEncrypted);
      expect(tokenEncryption.decrypt(state.policy.encryptedAccessToken!, 'ws-drive-1')).toBe(
        'ya29.brand-new-token',
      );

      const revoked = createInMemoryDriveStore({
        tokenExpiresAt: new Date(Date.now() - 10_000),
      });
      const mockFetchRevoked = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
        );

      const runnerRevoked = new DriveSyncRunner({
        store: revoked.store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetchRevoked,
        }),
        tokenEncryption: revoked.tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      await expect(
        runnerRevoked.processDriveSync({
          indexingJobId: 'job-drive-1',
          workspaceId: 'ws-drive-1',
          driveItemId: 'drive-item-1',
          actorUserId: 'user-1',
        }),
      ).rejects.toBeInstanceOf(DriveAuthError);

      expect(revoked.state.policy.integrationStatus).toBe('REVOKED');
      expect(revoked.state.policy.encryptedAccessToken).toBeNull();
      expect(revoked.state.policy.encryptedRefreshToken).toBeNull();
      expect(revoked.state.policy.driveItem.syncStatus).toBe('DISCONNECTED');
    });

    it('aborts permanently when item is deselected or integration is disconnected', async () => {
      const deselected = createInMemoryDriveStore();
      deselected.state.policy.driveItem.selected = false;

      const mockFetch = vi.fn<typeof fetch>();
      const runnerDeselected = new DriveSyncRunner({
        store: deselected.store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption: deselected.tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      await expect(
        runnerDeselected.processDriveSync({
          indexingJobId: 'job-drive-1',
          workspaceId: 'ws-drive-1',
          driveItemId: 'drive-item-1',
          actorUserId: 'user-1',
        }),
      ).rejects.toBeInstanceOf(DriveItemDeselectedError);
      expect(mockFetch).not.toHaveBeenCalled();

      const disconnected = createInMemoryDriveStore({ integrationStatus: 'DISCONNECTED' });
      const runnerDisconnected = new DriveSyncRunner({
        store: disconnected.store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption: disconnected.tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      await expect(
        runnerDisconnected.processDriveSync({
          indexingJobId: 'job-drive-1',
          workspaceId: 'ws-drive-1',
          driveItemId: 'drive-item-1',
          actorUserId: 'user-1',
        }),
      ).rejects.toBeInstanceOf(IntegrationDisconnectedError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('honors abortSignal cancellation safe-point so cancelled jobs leave no half-written chunks', async () => {
      const { store, state, tokenEncryption } = createInMemoryDriveStore();
      state.chunks.set('drive-item-1', [
        {
          sourceTag: 'document',
          chunkIndex: 0,
          content: 'Prior committed chunk',
          contentHash: 'prior-hash',
          byteSize: 21,
        },
      ]);

      const abortController = new AbortController();
      const mockFetch = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
        abortController.abort(new JobCancelledError('Cancelled during extraction'));
        return new Response('Line 1\nLine 2\nLine 3\n', { status: 200 });
      });

      const runner = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 100,
      });

      await expect(
        runner.processDriveSync(
          {
            indexingJobId: 'job-drive-1',
            workspaceId: 'ws-drive-1',
            driveItemId: 'drive-item-1',
            actorUserId: 'user-1',
          },
          { abortSignal: abortController.signal, leaseOwner: 'worker-1' },
        ),
      ).rejects.toBeInstanceOf(JobCancelledError);

      expect(state.commitCalls).toBe(0);
      expect(state.chunks.get('drive-item-1')).toHaveLength(1);
      expect(state.chunks.get('drive-item-1')?.[0]?.content).toBe('Prior committed chunk');
    });

    it('proves DriveSyncRunner + PrismaWorkerDriveSyncStore never write codeFile or codeChunk and tag every chunk sourceTag=document', async () => {
      const tokenEncryption = new WorkerTokenEncryption({
        tokenEncryptionKey: TEST_KEY_V1,
        tokenEncryptionKeyVersion: 'v1',
      });
      const encryptedAccessToken = tokenEncryption.encrypt('ya29.drive-token', 'ws-iso').ciphertext;

      const codeFileSpy = vi.fn();
      const codeChunkSpy = vi.fn();
      const createdDriveChunks: Array<Record<string, unknown>> = [];
      const updatedDriveItems: Array<Record<string, unknown>> = [];

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          findFirst: async () => ({
            id: 'job-iso-1',
            status: 'PROCESSING',
            cancelRequested: false,
            pauseRequested: false,
            leaseOwner: 'worker-iso',
          }),
          findUnique: async () => ({ logs: [] }),
          update: async () => ({}),
          updateMany: async () => ({ count: 1 }),
        },
        driveItem: {
          findFirst: async () => ({
            id: 'di-iso-1',
            externalFileId: 'gfile-iso-1',
            name: 'postmortem.txt',
            mimeType: 'text/plain',
            kind: 'FILE',
            selected: true,
            sizeBytes: 120,
            syncStatus: 'PENDING',
            integration: {
              id: 'int-iso-1',
              provider: 'GOOGLE_DRIVE',
              status: 'ACTIVE',
              encryptedAccessToken,
              encryptedRefreshToken: null,
              tokenExpiresAt: new Date(Date.now() + 600_000),
            },
          }),
          updateMany: async ({ data }: { data: Record<string, unknown> }) => {
            updatedDriveItems.push(data);
            return { count: 1 };
          },
        },
        driveDocumentChunk: {
          deleteMany: async () => ({ count: 0 }),
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            createdDriveChunks.push(...data);
            return { count: data.length };
          },
        },
        codeFile: {
          create: codeFileSpy,
          createMany: codeFileSpy,
          upsert: codeFileSpy,
          update: codeFileSpy,
          updateMany: codeFileSpy,
        },
        codeChunk: {
          create: codeChunkSpy,
          createMany: codeChunkSpy,
          upsert: codeChunkSpy,
          update: codeChunkSpy,
          updateMany: codeChunkSpy,
        },
      } as unknown as PrismaClient;

      const store = new PrismaWorkerDriveSyncStore(fakePrisma);
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response('Postmortem summary with API_KEY="secret-value-123".\n', { status: 200 }),
        );

      const runner = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 2_000,
      });

      const res = await runner.processDriveSync(
        {
          indexingJobId: 'job-iso-1',
          workspaceId: 'ws-iso',
          driveItemId: 'di-iso-1',
          actorUserId: 'user-iso',
        },
        { leaseOwner: 'worker-iso' },
      );

      expect(res.syncStatus).toBe('INDEXED');
      expect(codeFileSpy).not.toHaveBeenCalled();
      expect(codeChunkSpy).not.toHaveBeenCalled();
      expect(createdDriveChunks.length).toBeGreaterThan(0);
      for (const chunk of createdDriveChunks) {
        expect(chunk.sourceTag).toBe('document');
        expect(String(chunk.content)).not.toContain('secret-value-123');
      }
      expect(updatedDriveItems[0]?.sourceTag).toBe('document');
      expect(updatedDriveItems[0]?.syncStatus).toBe('INDEXED');
    });

    it('regression: enforces chunkMaxChars strict upper bound when newline sits at index chunkMaxChars', async () => {
      const { store, state, tokenEncryption } = createInMemoryDriveStore();
      const docText = `${'a'.repeat(100)}\n${'b'.repeat(50)}`;
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(docText, { status: 200 }));

      const runner = new DriveSyncRunner({
        store,
        driveClient: new WorkerDriveHttpClient({
          clientId: 'cid',
          clientSecret: 'csec',
          fetchFn: mockFetch,
        }),
        tokenEncryption,
        maxFileSizeBytes: 100_000,
        maxExtractedChars: 50_000,
        chunkMaxChars: 100,
      });

      const res = await runner.processDriveSync({
        indexingJobId: 'job-drive-1',
        workspaceId: 'ws-drive-1',
        driveItemId: 'drive-item-1',
        actorUserId: 'user-1',
      });

      expect(res.syncStatus).toBe('INDEXED');
      const chunks = state.chunks.get('drive-item-1') ?? [];
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      for (const chunk of chunks) {
        expect(chunk.content.length).toBeLessThanOrEqual(100);
      }
    });

    it('regression: PrismaWorkerDriveSyncStore.commitDriveDocumentChunks fails atomically without writing chunks on concurrent deselection', async () => {
      const dbState = {
        job: {
          id: 'job-race-1',
          workspaceId: 'ws-race',
          status: 'PROCESSING',
          leaseOwner: 'w-race',
          cancelRequested: false,
          pauseRequested: false,
        },
        driveItem: {
          id: 'di-race-1',
          workspaceId: 'ws-race',
          selected: true,
          syncStatus: 'PENDING',
          integration: { provider: 'GOOGLE_DRIVE', status: 'ACTIVE' },
        },
        chunks: [] as Array<Record<string, unknown>>,
      };

      let concurrentDeselectSimulated = false;
      const fakePrisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
        indexingJob: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            if (
              dbState.job.id === where.id &&
              dbState.job.status === where.status &&
              dbState.job.leaseOwner === where.leaseOwner &&
              dbState.job.cancelRequested === where.cancelRequested &&
              dbState.job.pauseRequested === where.pauseRequested
            ) {
              Object.assign(dbState.job, data);
              return { count: 1 };
            }
            return { count: 0 };
          },
        },
        driveItem: {
          findFirst: async () => ({
            selected: dbState.driveItem.selected,
            integration: dbState.driveItem.integration,
          }),
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            if (where.selected !== undefined && dbState.driveItem.selected !== where.selected) {
              return { count: 0 };
            }
            Object.assign(dbState.driveItem, data);
            return { count: 1 };
          },
        },
        driveDocumentChunk: {
          deleteMany: async () => {
            if (!concurrentDeselectSimulated) {
              concurrentDeselectSimulated = true;
              dbState.driveItem.selected = false;
              dbState.chunks.length = 0;
            }
            return { count: 0 };
          },
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            dbState.chunks.push(...data);
            return { count: data.length };
          },
        },
      } as unknown as PrismaClient;

      const store = new PrismaWorkerDriveSyncStore(fakePrisma);
      await expect(
        store.commitDriveDocumentChunks({
          workspaceId: 'ws-race',
          driveItemId: 'di-race-1',
          indexingJobId: 'job-race-1',
          contentHash: 'hash-race',
          extractedTextPreview: 'preview',
          chunks: [
            {
              sourceTag: 'document',
              chunkIndex: 0,
              content: 'chunk content',
              contentHash: 'c-hash',
              byteSize: 13,
            },
          ],
          leaseOwner: 'w-race',
        }),
      ).rejects.toBeInstanceOf(DriveItemDeselectedError);

      expect(dbState.chunks).toHaveLength(0);
      expect(dbState.driveItem.syncStatus).not.toBe('INDEXED');
    });
  });

  describe('bullmq-runner.ts DRIVE_SYNC lease reclaim payload reconstruction', () => {
    it('reclaims expired DRIVE_SYNC leases with DRIVE_SYNC payload (never falling into AI_ANALYSIS)', async () => {
      const redis = new InMemoryRedisSlotClient();
      const slotLocks = new RedisSlotLockManager(redis);
      const logger = createLogger({ service: 'worker-test', level: 'silent' });
      const requeued: Array<{ jobType: string; nextBullmqJobId: string; payload: unknown }> = [];

      const leaseStore: WorkerLeaseStore = {
        acquireJobAttempt: async () => ({ allowed: true, attempts: 1, maxAttempts: 4 }),
        renewJobLease: async () => {},
        markJobScheduledRetry: async () => {},
        markJobCancelled: async () => {},
        markJobPaused: async () => {},
        markJobPermanentFailure: async () => {},
        listExpiredProcessingJobs: async () => [
          {
            id: 'drive-job-expired-1',
            jobType: 'DRIVE_SYNC',
            workspaceId: 'ws-drive-1',
            repositoryId: null,
            syncRunId: null,
            driveItemId: 'drive-item-99',
            commitSha: null,
            branch: null,
            attempts: 1,
            maxAttempts: 4,
            dispatchGeneration: 0,
            bullmqJobId: buildBullmqJobId('drive-job-expired-1', 0),
            driveItem: {
              selectedByUserId: 'user-selector-7',
              integration: {
                connectedByUserId: 'user-admin-1',
              },
            },
            syncRun: null,
          },
        ],
        reclaimJobForRetry: async () => true,
      };

      const coordinator = new WorkerJobCoordinator({
        leaseStore,
        slotLocks,
        limits: DEFAULT_QUEUE_LIMITS,
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        logger,
      });

      const requeuePort: WorkerRequeuePort = {
        resolvePayload: async ({ fallbackPayload }) => fallbackPayload,
        requeueJob: async (params) => {
          requeued.push({
            jobType: params.jobType,
            nextBullmqJobId: params.nextBullmqJobId,
            payload: params.resolvedPayload,
          });
        },
      };

      const result = await coordinator.reclaimExpiredLeases(requeuePort);
      expect(result).toEqual({ reclaimed: 1, failedExhausted: 0 });
      expect(requeued).toEqual([
        {
          jobType: 'DRIVE_SYNC',
          nextBullmqJobId: buildBullmqJobId('drive-job-expired-1', 1),
          payload: {
            indexingJobId: 'drive-job-expired-1',
            workspaceId: 'ws-drive-1',
            driveItemId: 'drive-item-99',
            actorUserId: 'user-selector-7',
          },
        },
      ]);
    });
  });
});
