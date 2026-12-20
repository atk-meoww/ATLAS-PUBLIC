import { createAtlasApiClient, type AtlasApiClient } from '@atlas/api-client';
import { DEFAULT_LOCAL_AGENT_PORT, validateRelativeRepoPath } from '@atlas/contracts';
import type { LocalActionType } from '@atlas/shared-types';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

export interface LocalAgentHealthResponse {
  status: 'ok' | 'degraded' | 'error';
  service: string;
  version: string;
  bindHost: string;
  port: number;
}

export interface LocalAgentListDirectoryInput {
  repositoryId: string;
  path?: string;
}

export interface LocalAgentDirectoryEntry {
  name: string;
  kind: 'file' | 'directory' | 'other';
  sizeBytes: number;
}

export interface LocalAgentListDirectoryResponse {
  repositoryId: string;
  path: string;
  entries: LocalAgentDirectoryEntry[];
}

export interface LocalAgentReadFileInput {
  repositoryId: string;
  path: string;
}

export interface LocalAgentReadFileResponse {
  repositoryId: string;
  path: string;
  sizeBytes: number;
  content: string;
}

export interface LocalAgentGitStatusInput {
  repositoryId: string;
  path?: string;
}

export interface LocalAgentGitStatusResponse {
  repositoryId: string;
  path: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type LocalAgentMutatingActionType = Extract<
  LocalActionType,
  'FILE_WRITE' | 'RUN_TESTS' | 'INSTALL_PACKAGE' | 'SHELL_COMMAND'
>;

export interface LocalAgentExecuteActionInput {
  actionId: string;
  consentToken: string;
  repositoryId: string;
  actionType: LocalAgentMutatingActionType;
  targetPath: string;
  previewSha256: string;
  commandArgs?: string[];
  writeContent?: string;
}

export interface LocalAgentExecuteActionResponse {
  actionId: string;
  actionType: LocalAgentMutatingActionType;
  targetPath: string;
  bytesWritten?: number;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  previewSha256: string;
  reportSynced: boolean;
}

export class LocalAgentBridgeError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'LocalAgentBridgeError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function normalizeHostname(rawHostname: string): string {
  const lower = rawHostname.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname));
}

/**
 * Validates that a Local Agent base URL uses plain HTTP on a strict loopback host
 * (`127.0.0.1`, `localhost`, or `[::1]`) with no credentials, query, fragment, or path.
 */
export function assertLoopbackAgentUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LocalAgentBridgeError(
      'Local Agent URL must be a non-empty string',
      400,
      'INVALID_URL',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LocalAgentBridgeError(`Invalid Local Agent URL: ${rawUrl}`, 400, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:') {
    throw new LocalAgentBridgeError(
      `Local Agent URL must use http:// on loopback (received ${parsed.protocol})`,
      400,
      'INVALID_SCHEME',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LocalAgentBridgeError(
      'Local Agent URL must not contain embedded credentials',
      400,
      'EMBEDDED_CREDENTIALS',
    );
  }

  if (!isLoopbackHostname(parsed.hostname)) {
    throw new LocalAgentBridgeError(
      `Local Agent URL must target loopback only (127.0.0.1, localhost, or [::1]); rejected host "${parsed.hostname}"`,
      400,
      'NON_LOOPBACK_HOST',
    );
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new LocalAgentBridgeError(
      'Local Agent base URL must not include a path prefix',
      400,
      'INVALID_BASE_PATH',
    );
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new LocalAgentBridgeError(
      'Local Agent base URL must not include query parameters or fragments',
      400,
      'INVALID_URL',
    );
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new LocalAgentBridgeError(
        `Local Agent URL port must be between 1 and 65535 (received ${parsed.port})`,
        400,
        'INVALID_PORT',
      );
    }
  }

  return parsed.origin;
}

export function assertAtlasApiUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LocalAgentBridgeError('ATLAS API URL must be a non-empty string', 400, 'INVALID_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LocalAgentBridgeError(`Invalid ATLAS API URL: ${rawUrl}`, 400, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalAgentBridgeError(
      `ATLAS API URL must use http:// or https:// (received ${parsed.protocol})`,
      400,
      'INVALID_SCHEME',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LocalAgentBridgeError(
      'ATLAS API URL must not contain embedded credentials',
      400,
      'EMBEDDED_CREDENTIALS',
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export interface LocalAgentClientOptions {
  agentBaseUrl?: string;
  deviceToken?: string;
  fetchImpl?: typeof fetch;
}

function parseJsonSafe(rawText: string): unknown {
  if (!rawText) {
    return undefined;
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return { message: rawText };
  }
}

function extractBridgeError(
  payload: unknown,
  status: number,
  statusText: string,
): { message: string; code?: string } {
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    const code =
      typeof record.code === 'string'
        ? record.code
        : typeof record.error === 'string'
          ? record.error
          : undefined;
    if (typeof record.message === 'string' && record.message.length > 0) {
      return { message: record.message, code };
    }
  }
  return { message: statusText || `Local Agent request failed with status ${status}` };
}

function assertNonEmptyField(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LocalAgentBridgeError(`${fieldName} is required`, 400, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function normalizeOptionalDirectoryPath(rawPath?: string): string {
  const pathValue = rawPath?.trim() || '.';
  if (pathValue !== '.') {
    const pathCheck = validateRelativeRepoPath(pathValue);
    if (!pathCheck.valid) {
      throw new LocalAgentBridgeError(pathCheck.reason, 400, 'INVALID_PATH');
    }
    return pathCheck.normalizedPath;
  }
  return '.';
}

/**
 * Creates a typed client communicating exclusively with the loopback-bound Python Local Agent.
 */
export function createLocalAgentClient(options: LocalAgentClientOptions = {}) {
  const normalizedAgentUrl = assertLoopbackAgentUrl(
    options.agentBaseUrl ?? `http://127.0.0.1:${DEFAULT_LOCAL_AGENT_PORT}`,
  );
  const fetcher: typeof fetch =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  let activeDeviceToken = options.deviceToken?.trim() ?? '';

  function setDeviceToken(token: string): void {
    activeDeviceToken = token.trim();
  }

  async function requestAgent<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; requireAuth: boolean },
  ): Promise<T> {
    if (init.requireAuth && !activeDeviceToken) {
      throw new LocalAgentBridgeError(
        'Paired Local Agent device token is required',
        401,
        'MISSING_DEVICE_TOKEN',
      );
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (activeDeviceToken) {
      headers.Authorization = `Bearer ${activeDeviceToken}`;
    }

    let serializedBody: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(init.body);
    }

    const response = await fetcher(`${normalizedAgentUrl}${path}`, {
      method: init.method,
      headers,
      body: serializedBody,
    });

    const rawText = await response.text();
    const payload = parseJsonSafe(rawText);

    if (!response.ok) {
      const { message, code } = extractBridgeError(payload, response.status, response.statusText);
      throw new LocalAgentBridgeError(message, response.status, code, payload);
    }

    return payload as T;
  }

  return {
    agentBaseUrl: normalizedAgentUrl,
    setDeviceToken,

    async health(): Promise<LocalAgentHealthResponse> {
      const health = await requestAgent<LocalAgentHealthResponse>('/health', {
        method: 'GET',
        requireAuth: false,
      });
      if (
        typeof health.bindHost !== 'string' ||
        (health.bindHost !== '127.0.0.1' && health.bindHost !== '::1')
      ) {
        throw new LocalAgentBridgeError(
          `Local Agent reported non-loopback bindHost "${String(health.bindHost)}"`,
          400,
          'NON_LOOPBACK_HOST',
        );
      }
      return health;
    },

    async listDirectory(
      input: LocalAgentListDirectoryInput,
    ): Promise<LocalAgentListDirectoryResponse> {
      const repositoryId = assertNonEmptyField(input.repositoryId, 'repositoryId');
      const path = normalizeOptionalDirectoryPath(input.path);

      return requestAgent<LocalAgentListDirectoryResponse>('/v1/fs/list', {
        method: 'POST',
        requireAuth: true,
        body: {
          repositoryId,
          path,
        },
      });
    },

    async readFile(input: LocalAgentReadFileInput): Promise<LocalAgentReadFileResponse> {
      const repositoryId = assertNonEmptyField(input.repositoryId, 'repositoryId');
      const path = assertNonEmptyField(input.path, 'path');
      const pathCheck = validateRelativeRepoPath(path);
      if (!pathCheck.valid) {
        throw new LocalAgentBridgeError(pathCheck.reason, 400, 'INVALID_PATH');
      }

      return requestAgent<LocalAgentReadFileResponse>('/v1/fs/read', {
        method: 'POST',
        requireAuth: true,
        body: {
          repositoryId,
          path: pathCheck.normalizedPath,
        },
      });
    },

    async gitStatus(input: LocalAgentGitStatusInput): Promise<LocalAgentGitStatusResponse> {
      const repositoryId = assertNonEmptyField(input.repositoryId, 'repositoryId');
      const path = normalizeOptionalDirectoryPath(input.path);

      return requestAgent<LocalAgentGitStatusResponse>('/v1/git/status', {
        method: 'POST',
        requireAuth: true,
        body: {
          repositoryId,
          path,
        },
      });
    },

    async executeAction(
      input: LocalAgentExecuteActionInput,
    ): Promise<LocalAgentExecuteActionResponse> {
      const actionId = assertNonEmptyField(input.actionId, 'actionId');
      const consentToken = assertNonEmptyField(input.consentToken, 'consentToken');
      const previewSha256 = assertNonEmptyField(input.previewSha256, 'previewSha256');
      const repositoryId = assertNonEmptyField(input.repositoryId, 'repositoryId');
      const targetPath = assertNonEmptyField(input.targetPath, 'targetPath');

      if (!SHA256_HEX_PATTERN.test(previewSha256)) {
        throw new LocalAgentBridgeError(
          'previewSha256 must be a 64-character SHA-256 hex digest',
          400,
          'INVALID_PREVIEW_SHA256',
        );
      }

      let normalizedTargetPath = targetPath;
      if (input.actionType === 'FILE_WRITE') {
        const pathCheck = validateRelativeRepoPath(targetPath);
        if (!pathCheck.valid) {
          throw new LocalAgentBridgeError(pathCheck.reason, 400, 'INVALID_PATH');
        }
        normalizedTargetPath = pathCheck.normalizedPath;
        if (typeof input.writeContent !== 'string') {
          throw new LocalAgentBridgeError(
            'writeContent is required for FILE_WRITE actions',
            400,
            'MISSING_WRITE_CONTENT',
          );
        }
      } else if (targetPath !== '.') {
        const pathCheck = validateRelativeRepoPath(targetPath);
        if (!pathCheck.valid) {
          throw new LocalAgentBridgeError(pathCheck.reason, 400, 'INVALID_PATH');
        }
        normalizedTargetPath = pathCheck.normalizedPath;
      }

      return requestAgent<LocalAgentExecuteActionResponse>('/v1/actions/execute', {
        method: 'POST',
        requireAuth: true,
        body: {
          actionId,
          consentToken,
          repositoryId,
          actionType: input.actionType,
          targetPath: normalizedTargetPath,
          previewSha256,
          commandArgs: input.commandArgs ?? [],
          ...(input.writeContent !== undefined ? { writeContent: input.writeContent } : {}),
        },
      });
    },
  };
}

export type LocalAgentClient = ReturnType<typeof createLocalAgentClient>;

export interface AtlasDesktopBridgeOptions {
  apiBaseUrl: string;
  agentBaseUrl?: string;
  deviceToken?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Unified desktop bridge pairing the shared ATLAS backend API client with the loopback Local Agent client.
 */
export function createAtlasDesktopBridge(options: AtlasDesktopBridgeOptions): {
  apiBaseUrl: string;
  agentBaseUrl: string;
  api: AtlasApiClient;
  agent: LocalAgentClient;
} {
  const apiBaseUrl = assertAtlasApiUrl(options.apiBaseUrl);
  const agent = createLocalAgentClient({
    agentBaseUrl: options.agentBaseUrl,
    deviceToken: options.deviceToken,
    fetchImpl: options.fetchImpl,
  });
  const api = createAtlasApiClient({
    baseUrl: apiBaseUrl,
    fetchImpl: options.fetchImpl,
  });

  return {
    apiBaseUrl,
    agentBaseUrl: agent.agentBaseUrl,
    api,
    agent,
  };
}
