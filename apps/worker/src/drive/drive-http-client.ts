export class DriveConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveConfigurationError';
  }
}

export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export class DriveRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'DriveRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class DriveNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveNotFoundError';
  }
}

export class DriveTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveTransientError';
  }
}

export interface DriveRefreshedAccessToken {
  accessToken: string;
  expiresInSeconds: number;
  expiresAt: Date;
  scopes: string[];
}

export type DriveDownloadResult =
  | {
      exceededMaxBytes: false;
      buffer: Buffer;
      byteSize: number;
      contentType: string | null;
    }
  | {
      exceededMaxBytes: true;
      byteSize: number;
      contentType: string | null;
    };

export interface DriveDownloadOptions {
  maxBytes: number;
  abortSignal?: AbortSignal;
}

/**
 * Worker-side Google Drive v3 + OAuth2 refresh port.
 */
export interface WorkerDrivePort {
  refreshAccessToken(
    refreshToken: string,
    abortSignal?: AbortSignal,
  ): Promise<DriveRefreshedAccessToken>;
  exportFileText(
    accessToken: string,
    externalFileId: string,
    exportMimeType: string,
    options: DriveDownloadOptions,
  ): Promise<DriveDownloadResult>;
  downloadFileMedia(
    accessToken: string,
    externalFileId: string,
    options: DriveDownloadOptions,
  ): Promise<DriveDownloadResult>;
}

export interface WorkerDriveHttpClientOptions {
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

function parseRetryAfterSeconds(headers: Headers, nowMs: number): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.ceil(numeric);
    }
    const parsedDateMs = Date.parse(trimmed);
    if (Number.isFinite(parsedDateMs)) {
      const deltaSeconds = Math.ceil((parsedDateMs - nowMs) / 1000);
      if (deltaSeconds > 0) {
        return deltaSeconds;
      }
    }
  }
  return 60;
}

function rethrowIfAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    if (abortSignal.reason instanceof Error) {
      throw abortSignal.reason;
    }
    throw new Error('Google Drive request aborted');
  }
}

/**
 * Production Google Drive v3 & OAuth2 HTTP client using Node 22 fetch with bounded streaming.
 */
export class WorkerDriveHttpClient implements WorkerDrivePort {
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly tokenUrl: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  constructor(options: WorkerDriveHttpClientOptions) {
    this.clientId = options.clientId?.trim() || undefined;
    this.clientSecret = options.clientSecret?.trim() || undefined;
    this.tokenUrl = (options.tokenUrl ?? 'https://oauth2.googleapis.com/token').replace(/\/+$/, '');
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://www.googleapis.com/drive/v3').replace(
      /\/+$/,
      '',
    );
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
  }

  private requireOAuthCredentials(): { clientId: string; clientSecret: string } {
    if (!this.clientId || !this.clientSecret) {
      throw new DriveConfigurationError(
        'GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET must be configured for Google Drive token refresh',
      );
    }
    return {
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    };
  }

  async refreshAccessToken(
    refreshToken: string,
    abortSignal?: AbortSignal,
  ): Promise<DriveRefreshedAccessToken> {
    rethrowIfAborted(abortSignal);
    const { clientId, clientSecret } = this.requireOAuthCredentials();

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString();

    let response: Response;
    try {
      response = await this.fetchFn(this.tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'ATLAS-Worker',
        },
        body,
        signal: abortSignal,
      });
    } catch (error) {
      rethrowIfAborted(abortSignal);
      throw new DriveTransientError(
        `Google OAuth2 token refresh network failure: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    const rawText = await response.text();
    let parsedJson: Record<string, unknown> | null = null;
    if (rawText) {
      try {
        const candidate = JSON.parse(rawText) as unknown;
        if (typeof candidate === 'object' && candidate !== null) {
          parsedJson = candidate as Record<string, unknown>;
        }
      } catch {
        parsedJson = null;
      }
    }

    if (!response.ok) {
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers, this.nowFn());
        throw new DriveRateLimitError(
          `Google OAuth2 token refresh rate limited (retry after ${retryAfterSeconds}s)`,
          retryAfterSeconds,
        );
      }

      const oauthError = typeof parsedJson?.error === 'string' ? parsedJson.error : undefined;
      if (
        response.status === 401 ||
        response.status === 403 ||
        oauthError === 'invalid_grant' ||
        oauthError === 'unauthorized_client' ||
        oauthError === 'invalid_client' ||
        oauthError === 'invalid_token'
      ) {
        throw new DriveAuthError(
          `Google OAuth2 token refresh rejected (${oauthError ?? response.status})`,
        );
      }

      if (response.status === 404) {
        throw new DriveNotFoundError('Google OAuth2 token endpoint returned 404');
      }

      if (response.status >= 500) {
        throw new DriveTransientError(
          `Google OAuth2 token endpoint returned upstream error (${response.status})`,
        );
      }

      throw new DriveAuthError(
        `Google OAuth2 token refresh failed permanently with status ${response.status}`,
      );
    }

    const accessToken = typeof parsedJson?.access_token === 'string' ? parsedJson.access_token : '';
    if (!accessToken) {
      throw new DriveTransientError('Google OAuth2 token refresh response is missing access_token');
    }

    const expiresInSeconds =
      typeof parsedJson?.expires_in === 'number' &&
      Number.isFinite(parsedJson.expires_in) &&
      parsedJson.expires_in > 0
        ? Math.floor(parsedJson.expires_in)
        : 3600;

    const scopes =
      typeof parsedJson?.scope === 'string'
        ? parsedJson.scope
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    return {
      accessToken,
      expiresInSeconds,
      expiresAt: new Date(this.nowFn() + expiresInSeconds * 1000),
      scopes,
    };
  }

  async exportFileText(
    accessToken: string,
    externalFileId: string,
    exportMimeType: string,
    options: DriveDownloadOptions,
  ): Promise<DriveDownloadResult> {
    const url = `${this.apiBaseUrl}/files/${encodeURIComponent(externalFileId)}/export?mimeType=${encodeURIComponent(exportMimeType)}`;
    return this.fetchBoundedBytes(url, accessToken, options);
  }

  async downloadFileMedia(
    accessToken: string,
    externalFileId: string,
    options: DriveDownloadOptions,
  ): Promise<DriveDownloadResult> {
    const url = `${this.apiBaseUrl}/files/${encodeURIComponent(externalFileId)}?alt=media`;
    return this.fetchBoundedBytes(url, accessToken, options);
  }

  private async fetchBoundedBytes(
    url: string,
    accessToken: string,
    options: DriveDownloadOptions,
  ): Promise<DriveDownloadResult> {
    rethrowIfAborted(options.abortSignal);
    const maxBytes = Math.max(1, Math.floor(options.maxBytes));

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'ATLAS-Worker',
        },
        signal: options.abortSignal,
      });
    } catch (error) {
      rethrowIfAborted(options.abortSignal);
      throw new DriveTransientError(
        `Google Drive API network failure: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    if (!response.ok) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }

      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers, this.nowFn());
        throw new DriveRateLimitError(
          `Google Drive API rate limit exceeded (retry after ${retryAfterSeconds}s)`,
          retryAfterSeconds,
        );
      }

      if (response.status === 401 || response.status === 403) {
        throw new DriveAuthError(`Google Drive API authentication rejected (${response.status})`);
      }

      if (response.status === 404) {
        throw new DriveNotFoundError('Google Drive file was not found');
      }

      if (response.status >= 500) {
        throw new DriveTransientError(
          `Google Drive API returned upstream error (${response.status})`,
        );
      }

      throw new DriveTransientError(
        `Google Drive API request failed with status ${response.status}`,
      );
    }

    const contentType = response.headers.get('content-type');
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        if (response.body) {
          await response.body.cancel().catch(() => {});
        }
        return {
          exceededMaxBytes: true,
          byteSize: declaredLength,
          contentType,
        };
      }
    }

    if (!response.body) {
      const arrayBuf = await response.arrayBuffer();
      rethrowIfAborted(options.abortSignal);
      const buffer = Buffer.from(arrayBuf);
      if (buffer.byteLength > maxBytes) {
        return {
          exceededMaxBytes: true,
          byteSize: buffer.byteLength,
          contentType,
        };
      }
      return {
        exceededMaxBytes: false,
        buffer,
        byteSize: buffer.byteLength,
        contentType,
      };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        rethrowIfAborted(options.abortSignal);
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return {
              exceededMaxBytes: true,
              byteSize: totalBytes,
              contentType,
            };
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      rethrowIfAborted(options.abortSignal);
      if (
        error instanceof DriveAuthError ||
        error instanceof DriveNotFoundError ||
        error instanceof DriveRateLimitError ||
        error instanceof DriveConfigurationError ||
        error instanceof DriveTransientError
      ) {
        throw error;
      }
      throw new DriveTransientError(
        `Google Drive response stream failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    const buffer = Buffer.concat(chunks, totalBytes);
    return {
      exceededMaxBytes: false,
      buffer,
      byteSize: totalBytes,
      contentType,
    };
  }
}
