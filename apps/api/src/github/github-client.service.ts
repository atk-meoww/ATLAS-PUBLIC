import { createSign } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { API_ENV_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';

export const GITHUB_CLIENT_PORT = Symbol('GITHUB_CLIENT_PORT');

export class GithubConfigurationError extends ServiceUnavailableException {
  constructor(message: string) {
    super(message);
    this.name = 'GithubConfigurationError';
  }
}

export class GithubAuthError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.BAD_GATEWAY);
    this.name = 'GithubAuthError';
  }
}

export class GithubRateLimitError extends HttpException {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
    this.name = 'GithubRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class GithubNotFoundError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.NOT_FOUND);
    this.name = 'GithubNotFoundError';
  }
}

export class GithubTransientError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.SERVICE_UNAVAILABLE);
    this.name = 'GithubTransientError';
  }
}

export interface GithubOAuthTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshTokenExpiresIn?: number;
  scopes: string[];
}

export interface GithubUserProfile {
  id: string;
  login: string;
}

export interface GithubUserInstallationInfo {
  installationId: string;
  accountLogin: string;
  accountType: string;
  targetId: string;
  permissions: Record<string, unknown>;
  suspendedAt: string | null;
}

export interface GithubInstallationTokenResponse {
  token: string;
  expiresAt: string;
  permissions: Record<string, unknown>;
}

export interface GithubRemoteRepository {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface GithubInstallationRepositoriesPage {
  totalCount: number;
  repositories: GithubRemoteRepository[];
}

export interface GithubClientPort {
  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string;
  exchangeOAuthCode(code: string, redirectUri?: string): Promise<GithubOAuthTokenResponse>;
  getAuthenticatedUser(accessToken: string): Promise<GithubUserProfile>;
  listUserInstallations(accessToken: string): Promise<GithubUserInstallationInfo[]>;
  createAppJwt(): string;
  getInstallation(installationId: string): Promise<GithubUserInstallationInfo>;
  createInstallationAccessToken(installationId: string): Promise<GithubInstallationTokenResponse>;
  listInstallationRepositories(
    installationToken: string,
    page?: number,
    perPage?: number,
  ): Promise<GithubInstallationRepositoriesPage>;
  getBranchHeadCommit(
    installationToken: string,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string>;
  revokeOAuthToken(accessToken: string): Promise<void>;
}

function parseRetryAfterSeconds(headers: Headers): number {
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
      const delta = Math.ceil(resetEpochSeconds - Date.now() / 1000);
      if (delta > 0) {
        return delta;
      }
    }
  }

  return 60;
}

function mapInstallationRecord(raw: Record<string, unknown>): GithubUserInstallationInfo {
  const account = (raw.account ?? {}) as Record<string, unknown>;
  const permissions =
    typeof raw.permissions === 'object' &&
    raw.permissions !== null &&
    !Array.isArray(raw.permissions)
      ? (raw.permissions as Record<string, unknown>)
      : {};

  return {
    installationId: String(raw.id),
    accountLogin: typeof account.login === 'string' ? account.login : 'unknown',
    accountType: typeof account.type === 'string' ? account.type : 'User',
    targetId: String(raw.target_id ?? account.id ?? raw.id),
    permissions,
    suspendedAt: typeof raw.suspended_at === 'string' ? raw.suspended_at : null,
  };
}

function parseOAuthScopes(scopeValue: unknown): string[] {
  if (typeof scopeValue !== 'string' || scopeValue.trim().length === 0) {
    return [];
  }
  return scopeValue
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Production GitHub App and OAuth HTTP client built on Node 22 fetch and node:crypto RS256 JWT signing.
 */
@Injectable()
export class HttpGithubClient implements GithubClientPort {
  constructor(@Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig) {}

  private requireOAuthClientId(): string {
    if (!this.env.githubClientId) {
      throw new GithubConfigurationError('GITHUB_CLIENT_ID is not configured');
    }
    return this.env.githubClientId;
  }

  private requireOAuthClientCredentials(): { clientId: string; clientSecret: string } {
    if (!this.env.githubClientId || !this.env.githubClientSecret) {
      throw new GithubConfigurationError(
        'GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured',
      );
    }
    return {
      clientId: this.env.githubClientId,
      clientSecret: this.env.githubClientSecret,
    };
  }

  private requireAppCredentials(): { appId: string; privateKeyPem: string } {
    if (!this.env.githubAppId || !this.env.githubAppPrivateKey) {
      throw new GithubConfigurationError(
        'GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured',
      );
    }
    return {
      appId: this.env.githubAppId,
      privateKeyPem: this.env.githubAppPrivateKey.replace(/\\n/g, '\n'),
    };
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, init);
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
      return (text ? JSON.parse(text) : undefined) as T;
    }

    const rateLimitRemaining = response.headers.get('x-ratelimit-remaining');
    if (response.status === 429 || (response.status === 403 && rateLimitRemaining === '0')) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers);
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

  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    const clientId = this.requireOAuthClientId();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
    });
    return `${this.env.githubOauthBaseUrl}/login/oauth/authorize?${params.toString()}`;
  }

  async exchangeOAuthCode(code: string, redirectUri?: string): Promise<GithubOAuthTokenResponse> {
    const { clientId, clientSecret } = this.requireOAuthClientCredentials();

    const payload = await this.requestJson<Record<string, unknown>>(
      `${this.env.githubOauthBaseUrl}/login/oauth/access_token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'ATLAS-API',
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        }),
      },
    );

    if (typeof payload.error === 'string' && payload.error.length > 0) {
      const description =
        typeof payload.error_description === 'string' ? payload.error_description : payload.error;
      throw new GithubAuthError(`GitHub OAuth exchange failed: ${description}`);
    }

    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new GithubAuthError('GitHub OAuth exchange did not return an access token');
    }

    return {
      accessToken: payload.access_token,
      refreshToken:
        typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0
          ? payload.refresh_token
          : undefined,
      expiresIn: typeof payload.expires_in === 'number' ? payload.expires_in : undefined,
      refreshTokenExpiresIn:
        typeof payload.refresh_token_expires_in === 'number'
          ? payload.refresh_token_expires_in
          : undefined,
      scopes: parseOAuthScopes(payload.scope),
    };
  }

  async getAuthenticatedUser(accessToken: string): Promise<GithubUserProfile> {
    const data = await this.requestJson<Record<string, unknown>>(
      `${this.env.githubApiBaseUrl}/user`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    if (data.id === undefined || typeof data.login !== 'string') {
      throw new GithubTransientError('GitHub /user response is missing required identity fields');
    }

    return {
      id: String(data.id),
      login: data.login,
    };
  }

  async listUserInstallations(accessToken: string): Promise<GithubUserInstallationInfo[]> {
    const installations: GithubUserInstallationInfo[] = [];
    const perPage = 100;

    for (let page = 1; page <= 50; page += 1) {
      const data = await this.requestJson<{
        total_count?: number;
        installations?: Array<Record<string, unknown>>;
      }>(`${this.env.githubApiBaseUrl}/user/installations?per_page=${perPage}&page=${page}`, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      });

      const items = Array.isArray(data.installations) ? data.installations : [];
      for (const item of items) {
        installations.push(mapInstallationRecord(item));
      }

      if (items.length < perPage) {
        break;
      }
      if (typeof data.total_count === 'number' && installations.length >= data.total_count) {
        break;
      }
    }

    return installations;
  }

  createAppJwt(): string {
    const { appId, privateKeyPem } = this.requireAppCredentials();
    const nowSeconds = Math.floor(Date.now() / 1000);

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

  async getInstallation(installationId: string): Promise<GithubUserInstallationInfo> {
    const jwt = this.createAppJwt();
    const raw = await this.requestJson<Record<string, unknown>>(
      `${this.env.githubApiBaseUrl}/app/installations/${encodeURIComponent(installationId)}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    return mapInstallationRecord(raw);
  }

  async createInstallationAccessToken(
    installationId: string,
  ): Promise<GithubInstallationTokenResponse> {
    const jwt = this.createAppJwt();
    const raw = await this.requestJson<{
      token?: string;
      expires_at?: string;
      permissions?: Record<string, unknown>;
    }>(
      `${this.env.githubApiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    if (!raw.token || !raw.expires_at) {
      throw new GithubTransientError('GitHub installation token response is incomplete');
    }

    return {
      token: raw.token,
      expiresAt: raw.expires_at,
      permissions:
        typeof raw.permissions === 'object' && raw.permissions !== null ? raw.permissions : {},
    };
  }

  async listInstallationRepositories(
    installationToken: string,
    page = 1,
    perPage = 100,
  ): Promise<GithubInstallationRepositoriesPage> {
    const boundedPerPage = Math.min(100, Math.max(1, perPage));
    const boundedPage = Math.max(1, page);

    const raw = await this.requestJson<{
      total_count?: number;
      repositories?: Array<Record<string, unknown>>;
    }>(
      `${this.env.githubApiBaseUrl}/installation/repositories?per_page=${boundedPerPage}&page=${boundedPage}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${installationToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    const items = Array.isArray(raw.repositories) ? raw.repositories : [];
    const repositories: GithubRemoteRepository[] = items.map((repo) => {
      const ownerObj = (repo.owner ?? {}) as Record<string, unknown>;
      const owner = typeof ownerObj.login === 'string' ? ownerObj.login : 'unknown';
      const name = typeof repo.name === 'string' ? repo.name : 'unknown';
      const fullName = typeof repo.full_name === 'string' ? repo.full_name : `${owner}/${name}`;
      return {
        id: String(repo.id),
        owner,
        name,
        fullName,
        defaultBranch:
          typeof repo.default_branch === 'string' && repo.default_branch.length > 0
            ? repo.default_branch
            : 'main',
        isPrivate: Boolean(repo.private),
      };
    });

    return {
      totalCount: typeof raw.total_count === 'number' ? raw.total_count : repositories.length,
      repositories,
    };
  }

  async getBranchHeadCommit(
    installationToken: string,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string> {
    const encodedBranch = branch
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');

    const data = await this.requestJson<{
      commit?: { sha?: unknown };
    }>(
      `${this.env.githubApiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodedBranch}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${installationToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    if (typeof data?.commit?.sha !== 'string' || data.commit.sha.trim().length === 0) {
      throw new GithubTransientError('GitHub branch response is missing commit SHA');
    }

    return data.commit.sha.trim();
  }

  async revokeOAuthToken(accessToken: string): Promise<void> {
    const { clientId, clientSecret } = this.requireOAuthClientCredentials();
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');

    try {
      await this.requestJson<void>(
        `${this.env.githubApiBaseUrl}/applications/${encodeURIComponent(clientId)}/token`,
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'ATLAS-API',
          },
          body: JSON.stringify({ access_token: accessToken }),
        },
      );
    } catch (error) {
      if (error instanceof GithubNotFoundError) {
        return;
      }
      throw error;
    }
  }
}
