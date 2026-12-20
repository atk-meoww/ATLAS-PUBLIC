import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { DriveItemKind } from '@atlas/shared-types';
import { API_ENV_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';

export const DRIVE_CLIENT_PORT = Symbol('DRIVE_CLIENT_PORT');

const GOOGLE_DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const GOOGLE_DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

export class DriveConfigurationError extends ServiceUnavailableException {
  constructor(message: string) {
    super(message);
    this.name = 'DriveConfigurationError';
  }
}

export class DriveAuthError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.BAD_GATEWAY);
    this.name = 'DriveAuthError';
  }
}

export class DriveRateLimitError extends HttpException {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
    this.name = 'DriveRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class DriveNotFoundError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.NOT_FOUND);
    this.name = 'DriveNotFoundError';
  }
}

export class DriveTransientError extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.SERVICE_UNAVAILABLE);
    this.name = 'DriveTransientError';
  }
}

export interface DriveOAuthTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scopes: string[];
}

export interface DriveUserProfile {
  accountId: string;
  email: string;
  displayName: string;
}

export interface DriveRemoteFile {
  externalFileId: string;
  parentExternalId: string | null;
  name: string;
  mimeType: string;
  kind: DriveItemKind;
  webViewLink: string | null;
  modifiedTime: string | null;
  md5Checksum: string | null;
  sizeBytes: number | null;
}

export interface ListDriveRemoteFilesOptions {
  folderId?: string;
  pageToken?: string;
  pageSize: number;
  search?: string;
}

export interface DriveRemoteFilesPage {
  files: DriveRemoteFile[];
  nextPageToken: string | null;
}

export interface DriveClientPort {
  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string;
  exchangeOAuthCode(code: string, redirectUri: string): Promise<DriveOAuthTokenResponse>;
  getAuthenticatedUser(accessToken: string): Promise<DriveUserProfile>;
  refreshAccessToken(refreshToken: string): Promise<DriveOAuthTokenResponse>;
  listFiles(
    accessToken: string,
    options: ListDriveRemoteFilesOptions,
  ): Promise<DriveRemoteFilesPage>;
  revokeToken(token: string): Promise<void>;
}

/**
 * Escapes backslashes and single quotes for Google Drive `q` query string literals.
 */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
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

function parseRetryAfterSeconds(headers: Headers): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const parsed = Number(retryAfter);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed);
    }
  }
  return 60;
}

function parseSizeBytes(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function mapRemoteDriveFile(raw: Record<string, unknown>): DriveRemoteFile | null {
  const externalFileId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const mimeType =
    typeof raw.mimeType === 'string' && raw.mimeType.trim().length > 0
      ? raw.mimeType.trim()
      : 'application/octet-stream';

  if (!externalFileId || !name) {
    return null;
  }

  const parents = Array.isArray(raw.parents) ? raw.parents : [];
  const parentExternalId =
    typeof parents[0] === 'string' && parents[0].trim().length > 0 ? parents[0].trim() : null;

  return {
    externalFileId,
    parentExternalId,
    name,
    mimeType,
    kind: mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE ? 'FOLDER' : 'FILE',
    webViewLink:
      typeof raw.webViewLink === 'string' && raw.webViewLink.trim().length > 0
        ? raw.webViewLink.trim()
        : null,
    modifiedTime:
      typeof raw.modifiedTime === 'string' && raw.modifiedTime.trim().length > 0
        ? raw.modifiedTime.trim()
        : null,
    md5Checksum:
      typeof raw.md5Checksum === 'string' && raw.md5Checksum.trim().length > 0
        ? raw.md5Checksum.trim()
        : null,
    sizeBytes: parseSizeBytes(raw.size),
  };
}

/**
 * Production Google OAuth2 and Drive v3 REST HTTP client built on Node 22 fetch.
 * Fails closed with DriveConfigurationError (503) when Drive OAuth credentials are missing.
 */
@Injectable()
export class HttpDriveClient implements DriveClientPort {
  constructor(@Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig) {}

  private requireOAuthClientId(): string {
    if (!this.env.googleDriveClientId) {
      throw new DriveConfigurationError('GOOGLE_DRIVE_CLIENT_ID is not configured');
    }
    return this.env.googleDriveClientId;
  }

  private requireOAuthCredentials(): { clientId: string; clientSecret: string } {
    if (!this.env.googleDriveClientId || !this.env.googleDriveClientSecret) {
      throw new DriveConfigurationError(
        'GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET must be configured',
      );
    }
    return {
      clientId: this.env.googleDriveClientId,
      clientSecret: this.env.googleDriveClientSecret,
    };
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new DriveTransientError(
        `Google Drive API network request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    if (response.ok) {
      if (response.status === 204) {
        return undefined as T;
      }
      const text = await response.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers);
      throw new DriveRateLimitError(
        `Google Drive API rate limit exceeded (retry after ${retryAfterSeconds}s)`,
        retryAfterSeconds,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new DriveAuthError(`Google Drive API authentication rejected (${response.status})`);
    }

    if (response.status === 404) {
      throw new DriveNotFoundError('Google Drive resource was not found');
    }

    if (response.status === 400) {
      let errorCode = 'bad_request';
      try {
        const body = (await response.json()) as { error?: unknown; error_description?: unknown };
        if (typeof body.error === 'string' && body.error.length > 0) {
          errorCode = body.error;
        }
      } catch {
      }
      throw new DriveAuthError(`Google Drive request rejected (${errorCode})`);
    }

    if (response.status >= 500) {
      throw new DriveTransientError(
        `Google Drive API returned upstream error (${response.status})`,
      );
    }

    throw new DriveTransientError(`Google Drive API request failed with status ${response.status}`);
  }

  buildOAuthAuthorizeUrl(state: string, redirectUri: string): string {
    const clientId = this.requireOAuthClientId();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_DRIVE_READONLY_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `${this.env.googleDriveOauthBaseUrl}/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeOAuthCode(code: string, redirectUri: string): Promise<DriveOAuthTokenResponse> {
    const { clientId, clientSecret } = this.requireOAuthCredentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });

    const payload = await this.requestJson<Record<string, unknown>>(this.env.googleDriveTokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'ATLAS-API',
      },
      body: body.toString(),
    });

    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new DriveAuthError('Google Drive OAuth exchange did not return an access token');
    }

    return {
      accessToken: payload.access_token,
      refreshToken:
        typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0
          ? payload.refresh_token
          : undefined,
      expiresIn: typeof payload.expires_in === 'number' ? payload.expires_in : undefined,
      scopes: parseOAuthScopes(payload.scope),
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<DriveOAuthTokenResponse> {
    const { clientId, clientSecret } = this.requireOAuthCredentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });

    const payload = await this.requestJson<Record<string, unknown>>(this.env.googleDriveTokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'ATLAS-API',
      },
      body: body.toString(),
    });

    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new DriveAuthError('Google Drive token refresh did not return an access token');
    }

    return {
      accessToken: payload.access_token,
      refreshToken:
        typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0
          ? payload.refresh_token
          : undefined,
      expiresIn: typeof payload.expires_in === 'number' ? payload.expires_in : undefined,
      scopes: parseOAuthScopes(payload.scope),
    };
  }

  async getAuthenticatedUser(accessToken: string): Promise<DriveUserProfile> {
    const data = await this.requestJson<{
      user?: {
        permissionId?: unknown;
        emailAddress?: unknown;
        displayName?: unknown;
      };
    }>(
      `${this.env.googleDriveApiBaseUrl}/about?fields=${encodeURIComponent(
        'user(permissionId,emailAddress,displayName)',
      )}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'ATLAS-API',
        },
      },
    );

    const user = data?.user;
    const email =
      typeof user?.emailAddress === 'string' && user.emailAddress.trim().length > 0
        ? user.emailAddress.trim()
        : '';
    const permissionId =
      typeof user?.permissionId === 'string' && user.permissionId.trim().length > 0
        ? user.permissionId.trim()
        : '';
    const accountId = permissionId || email;

    if (!accountId) {
      throw new DriveTransientError(
        'Google Drive /about response is missing required user identity fields',
      );
    }

    const displayName =
      typeof user?.displayName === 'string' && user.displayName.trim().length > 0
        ? user.displayName.trim()
        : email || accountId;

    return {
      accountId,
      email: email || displayName,
      displayName,
    };
  }

  async listFiles(
    accessToken: string,
    options: ListDriveRemoteFilesOptions,
  ): Promise<DriveRemoteFilesPage> {
    const boundedPageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
    const qParts: string[] = ['trashed = false'];

    if (options.folderId && options.folderId.trim().length > 0) {
      qParts.push(`'${escapeDriveQueryLiteral(options.folderId.trim())}' in parents`);
    }
    if (options.search && options.search.trim().length > 0) {
      qParts.push(`name contains '${escapeDriveQueryLiteral(options.search.trim())}'`);
    }

    const params = new URLSearchParams({
      pageSize: String(boundedPageSize),
      q: qParts.join(' and '),
      fields:
        'nextPageToken,files(id,name,mimeType,parents,webViewLink,modifiedTime,md5Checksum,size)',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      orderBy: 'folder,name',
    });

    if (options.pageToken && options.pageToken.trim().length > 0) {
      params.set('pageToken', options.pageToken.trim());
    }

    const data = await this.requestJson<{
      nextPageToken?: unknown;
      files?: Array<Record<string, unknown>>;
    }>(`${this.env.googleDriveApiBaseUrl}/files?${params.toString()}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'ATLAS-API',
      },
    });

    const rawFiles = Array.isArray(data.files) ? data.files : [];
    const files: DriveRemoteFile[] = [];
    for (const raw of rawFiles) {
      const mapped = mapRemoteDriveFile(raw);
      if (mapped) {
        files.push(mapped);
      }
    }

    return {
      files,
      nextPageToken:
        typeof data.nextPageToken === 'string' && data.nextPageToken.length > 0
          ? data.nextPageToken
          : null,
    };
  }

  async revokeToken(token: string): Promise<void> {
    this.requireOAuthCredentials();
    const body = new URLSearchParams({ token });

    await this.requestJson<void>(this.env.googleDriveRevokeUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'ATLAS-API',
      },
      body: body.toString(),
    });
  }
}
