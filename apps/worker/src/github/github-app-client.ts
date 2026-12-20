import { createSign } from 'node:crypto';

export class GithubConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubConfigurationError';
  }
}

export class GithubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubAuthError';
  }
}

export class GithubRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'GithubRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class GithubNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubNotFoundError';
  }
}

export class GithubTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubTransientError';
  }
}

export interface GithubInstallationToken {
  token: string;
  expiresAt: string;
  permissions: Record<string, unknown>;
}

export type GithubCompareFileStatus =
  'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';

export interface GithubCompareFile {
  filename: string;
  previousFilename?: string;
  status: GithubCompareFileStatus;
  sha?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

export interface GithubCompareResult {
  status: string;
  totalCommits: number;
  truncated: boolean;
  files: GithubCompareFile[];
}

export interface GithubTreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size?: number;
}

export interface GithubTreeResult {
  sha: string;
  truncated: boolean;
  entries: GithubTreeEntry[];
}

export interface GithubBlobContent {
  sha: string;
  size: number;
  encoding: string;
  buffer: Buffer;
}

/**
 * Worker-side GitHub App API port. Uses short-lived installation access tokens only (never user OAuth tokens).
 */
export interface WorkerGithubPort {
  createInstallationAccessToken(installationId: string): Promise<GithubInstallationToken>;
  compareCommits(
    installationToken: string,
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<GithubCompareResult>;
  getCommitTree(
    installationToken: string,
    owner: string,
    repo: string,
    treeSha: string,
  ): Promise<GithubTreeResult>;
  getBlobContent(
    installationToken: string,
    owner: string,
    repo: string,
    blobSha: string,
  ): Promise<GithubBlobContent>;
}

export interface WorkerGithubAppClientOptions {
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubApiBaseUrl?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

function parseRetryAfterSeconds(headers: Headers, nowMs: number): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const parsed = Number(retryAfter);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed);
    }
  }

  const rateLimitReset = headers.get('x-ratelimit-reset');
  if (rateLimitReset) {
    const resetEpochSeconds = Number(rateLimitReset);
    if (Number.isFinite(resetEpochSeconds) && resetEpochSeconds > 0) {
      const delta = Math.ceil(resetEpochSeconds - nowMs / 1000);
      if (delta > 0) {
        return delta;
      }
    }
  }

  return 60;
}

const VALID_COMPARE_STATUSES = new Set<GithubCompareFileStatus>([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

function normalizeCompareStatus(status: unknown): GithubCompareFileStatus {
  if (typeof status === 'string' && VALID_COMPARE_STATUSES.has(status as GithubCompareFileStatus)) {
    return status as GithubCompareFileStatus;
  }
  return 'modified';
}

/**
 * Production GitHub App HTTP client for the ATLAS worker.
 * Authenticates exclusively via RS256 App JWT -> short-lived installation access tokens.
 */
export class WorkerGithubAppClient implements WorkerGithubPort {
  private readonly githubAppId?: string;
  private readonly githubAppPrivateKey?: string;
  private readonly githubApiBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  constructor(options: WorkerGithubAppClientOptions) {
    this.githubAppId = options.githubAppId;
    this.githubAppPrivateKey = options.githubAppPrivateKey;
    this.githubApiBaseUrl = (options.githubApiBaseUrl ?? 'https://api.github.com').replace(
      /\/+$/,
      '',
    );
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
  }

  private requireAppCredentials(): { appId: string; privateKeyPem: string } {
    if (!this.githubAppId || !this.githubAppPrivateKey) {
      throw new GithubConfigurationError(
        'GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured for worker GitHub operations',
      );
    }
    return {
      appId: this.githubAppId,
      privateKeyPem: this.githubAppPrivateKey.replace(/\\n/g, '\n'),
    };
  }

  createAppJwt(): string {
    const { appId, privateKeyPem } = this.requireAppCredentials();
    const nowSeconds = Math.floor(this.nowFn() / 1000);

    const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString(
      'base64url',
    );
    const payloadB64 = Buffer.from(
      JSON.stringify({
        iss: appId,
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
      }),
      'utf8',
    ).toString('base64url');

    const signingInput = `${headerB64}.${payloadB64}`;
    try {
      const signer = createSign('RSA-SHA256');
      signer.update(signingInput);
      signer.end();
      const signatureB64 = signer.sign(privateKeyPem).toString('base64url');
      return `${signingInput}.${signatureB64}`;
    } catch (error) {
      throw new GithubConfigurationError(
        `Failed to sign GitHub App JWT: ${error instanceof Error ? error.message : 'invalid private key'}`,
      );
    }
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(url, init);
    } catch (error) {
      throw new GithubTransientError(
        `GitHub API network request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    if (response.ok) {
      if (response.status === 204) {
        return undefined as T;
      }
      const text = await response.text();
      if (!text) {
        return undefined as T;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new GithubTransientError('GitHub API returned malformed JSON response');
      }
    }

    const rateLimitRemaining = response.headers.get('x-ratelimit-remaining');
    if (response.status === 429 || (response.status === 403 && rateLimitRemaining === '0')) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers, this.nowFn());
      throw new GithubRateLimitError(
        `GitHub API rate limit exceeded (retry after ${retryAfterSeconds}s)`,
        retryAfterSeconds,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new GithubAuthError(`GitHub API authentication rejected (${response.status})`);
    }

    if (response.status === 404) {
      throw new GithubNotFoundError('GitHub resource was not found');
    }

    if (response.status >= 500) {
      throw new GithubTransientError(`GitHub API returned upstream error (${response.status})`);
    }

    throw new GithubTransientError(`GitHub API request failed with status ${response.status}`);
  }

  private buildHeaders(bearerToken: string): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearerToken}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ATLAS-Worker',
    };
  }

  async createInstallationAccessToken(installationId: string): Promise<GithubInstallationToken> {
    const jwt = this.createAppJwt();
    const raw = await this.requestJson<{
      token?: string;
      expires_at?: string;
      permissions?: Record<string, unknown>;
    }>(
      `${this.githubApiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: this.buildHeaders(jwt),
      },
    );

    if (!raw?.token || !raw?.expires_at) {
      throw new GithubTransientError('GitHub installation token response is incomplete');
    }

    return {
      token: raw.token,
      expiresAt: raw.expires_at,
      permissions:
        typeof raw.permissions === 'object' && raw.permissions !== null ? raw.permissions : {},
    };
  }

  async compareCommits(
    installationToken: string,
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<GithubCompareResult> {
    const url = `${this.githubApiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;

    const raw = await this.requestJson<{
      status?: string;
      total_commits?: number;
      truncated?: boolean;
      files?: Array<Record<string, unknown>>;
    }>(url, {
      method: 'GET',
      headers: this.buildHeaders(installationToken),
    });

    const rawFiles = Array.isArray(raw?.files) ? raw.files : [];
    const files: GithubCompareFile[] = rawFiles
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        filename: typeof item.filename === 'string' ? item.filename : '',
        previousFilename:
          typeof item.previous_filename === 'string' ? item.previous_filename : undefined,
        status: normalizeCompareStatus(item.status),
        sha: typeof item.sha === 'string' ? item.sha : undefined,
        additions: typeof item.additions === 'number' ? item.additions : undefined,
        deletions: typeof item.deletions === 'number' ? item.deletions : undefined,
        changes: typeof item.changes === 'number' ? item.changes : undefined,
      }))
      .filter((entry) => entry.filename.length > 0);

    const totalCommits = typeof raw?.total_commits === 'number' ? raw.total_commits : 0;
    const truncated = Boolean(raw?.truncated) || rawFiles.length >= 300 || totalCommits > 250;

    return {
      status: typeof raw?.status === 'string' ? raw.status : 'unknown',
      totalCommits,
      truncated,
      files,
    };
  }

  async getCommitTree(
    installationToken: string,
    owner: string,
    repo: string,
    treeSha: string,
  ): Promise<GithubTreeResult> {
    const url = `${this.githubApiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`;

    const raw = await this.requestJson<{
      sha?: string;
      truncated?: boolean;
      tree?: Array<Record<string, unknown>>;
    }>(url, {
      method: 'GET',
      headers: this.buildHeaders(installationToken),
    });

    if (!Array.isArray(raw?.tree)) {
      throw new GithubTransientError('GitHub tree response did not contain a valid tree array');
    }

    const entries: GithubTreeEntry[] = [];
    for (const item of raw.tree) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const path = typeof item.path === 'string' ? item.path : '';
      const sha = typeof item.sha === 'string' ? item.sha : '';
      const type = item.type;
      if (!path || !sha || (type !== 'blob' && type !== 'tree' && type !== 'commit')) {
        continue;
      }
      entries.push({
        path,
        mode: typeof item.mode === 'string' ? item.mode : '100644',
        type,
        sha,
        size: typeof item.size === 'number' ? item.size : undefined,
      });
    }

    return {
      sha: typeof raw.sha === 'string' ? raw.sha : treeSha,
      truncated: Boolean(raw.truncated),
      entries,
    };
  }

  async getBlobContent(
    installationToken: string,
    owner: string,
    repo: string,
    blobSha: string,
  ): Promise<GithubBlobContent> {
    const url = `${this.githubApiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/git/blobs/${encodeURIComponent(blobSha)}`;

    const raw = await this.requestJson<{
      sha?: string;
      size?: number;
      encoding?: string;
      content?: string;
    }>(url, {
      method: 'GET',
      headers: this.buildHeaders(installationToken),
    });

    if (typeof raw?.content !== 'string') {
      throw new GithubTransientError('GitHub blob response is missing content');
    }

    const encoding = typeof raw.encoding === 'string' ? raw.encoding : 'base64';
    const buffer =
      encoding === 'base64'
        ? Buffer.from(raw.content.replace(/\s+/g, ''), 'base64')
        : Buffer.from(raw.content, 'utf8');

    return {
      sha: typeof raw.sha === 'string' ? raw.sha : blobSha,
      size: typeof raw.size === 'number' ? raw.size : buffer.byteLength,
      encoding,
      buffer,
    };
  }
}
