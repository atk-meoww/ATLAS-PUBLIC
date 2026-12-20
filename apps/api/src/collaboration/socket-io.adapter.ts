import type { IncomingMessage } from 'node:http';
import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';
import type { AtlasLogger } from '@atlas/logger';
import { parseAllowedCorsOrigins, type ApiEnvConfig } from '../config/env.schema';

function normalizeOrigin(rawOrigin: string): string {
  return rawOrigin.trim().replace(/\/+$/, '');
}

function extractRequestOrigin(req: IncomingMessage): string | undefined {
  const raw = req.headers.origin;
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Hardened Socket.IO adapter enforcing strict Origin / CORS validation from API_ENV_TOKEN
 * on both Engine.IO HTTP polling and WebSocket upgrade handshakes before connection handlers run.
 */
export class AtlasSocketIoAdapter extends IoAdapter {
  private readonly allowedOrigins: Set<string>;

  constructor(
    app: INestApplicationContext,
    private readonly env: ApiEnvConfig,
    private readonly atlasLogger?: AtlasLogger,
  ) {
    super(app);
    this.allowedOrigins = new Set(parseAllowedCorsOrigins(env.corsOrigin));
  }

  isOriginAllowed(rawOrigin: string | undefined): boolean {
    if (rawOrigin === undefined) {
      return true;
    }
    const normalized = normalizeOrigin(rawOrigin);
    if (!normalized) {
      return false;
    }
    return this.allowedOrigins.has(normalized);
  }

  override createIOServer(port: number | undefined, options?: Partial<ServerOptions>): Server {
    const existingAllowRequest = options?.allowRequest;

    const mergedOptions: Partial<ServerOptions> = {
      ...options,
      cors: {
        origin: (
          requestOrigin: string | undefined,
          callback: (error: Error | null, allow?: boolean) => void,
        ) => {
          if (this.isOriginAllowed(requestOrigin)) {
            callback(null, true);
            return;
          }
          callback(new Error('Origin not allowed by Socket.IO CORS policy'), false);
        },
        credentials: true,
        methods: ['GET', 'POST'],
      },
      allowRequest: (
        req: IncomingMessage,
        callback: (err: string | null | undefined, success: boolean) => void,
      ) => {
        const origin = extractRequestOrigin(req);
        if (!this.isOriginAllowed(origin)) {
          this.atlasLogger?.warn(
            {
              origin: origin ?? null,
              url: req.url ?? null,
            },
            'Rejected Socket.IO handshake due to disallowed Origin header',
          );
          callback('Origin not allowed', false);
          return;
        }

        if (existingAllowRequest) {
          existingAllowRequest(req, callback);
          return;
        }
        callback(null, true);
      },
    };

    return super.createIOServer(port, mergedOptions) as Server;
  }
}
