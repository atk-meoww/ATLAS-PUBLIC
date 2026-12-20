import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import type { ApiEnvConfig } from './config/env.schema';

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1_048_576;
export const DEFAULT_URLENCODED_BODY_LIMIT = '256kb';

interface HttpParserRequestLike {
  path?: string;
  body?: unknown;
}

type ExpressMiddlewareFn = (
  req: HttpParserRequestLike,
  res: unknown,
  next: (err?: unknown) => void,
) => void;

/**
 * Configures route-scoped HTTP body parsers using @nestjs/platform-express without
 * adding direct express runtime imports.
 * - `/webhooks/github` allows up to `env.githubWebhookMaxBytes` (default 25 MiB) with rawBody capture.
 * - All other routes cap JSON payloads at `1 MiB` (`DEFAULT_JSON_BODY_LIMIT_BYTES`) and urlencoded at `256kb`.
 */
export function configureHttpBodyParsers(
  app: NestExpressApplication,
  env: Pick<ApiEnvConfig, 'githubWebhookMaxBytes'>,
): void {
  const webhookAdapter = new ExpressAdapter();
  webhookAdapter.useBodyParser('json', true, {
    limit: env.githubWebhookMaxBytes,
  });

  const defaultAdapter = new ExpressAdapter();
  defaultAdapter.useBodyParser('json', true, {
    limit: DEFAULT_JSON_BODY_LIMIT_BYTES,
  });
  defaultAdapter.useBodyParser('urlencoded', true, {
    extended: false,
    limit: DEFAULT_URLENCODED_BODY_LIMIT,
  });

  const defaultHandler = defaultAdapter.getInstance() as unknown as ExpressMiddlewareFn;

  app.use('/webhooks/github', webhookAdapter.getInstance());
  app.use((req: HttpParserRequestLike, res: unknown, next: (err?: unknown) => void) => {
    const normalizedPath =
      typeof req.path === 'string' && req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    if (normalizedPath === '/webhooks/github' || req.body !== undefined) {
      next();
      return;
    }
    defaultHandler(req, res, next);
  });
}
