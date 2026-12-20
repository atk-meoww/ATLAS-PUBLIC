import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

export interface SqlitePragmaClient {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
  $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
}

export interface SqliteConfigureOptions {
  busyTimeoutMs?: number;
  enableWal?: boolean;
}

export interface SqliteBusyRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
}

export interface SqliteClientOptions extends SqliteConfigureOptions {
  retry?: SqliteBusyRetryOptions;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS = 10_000;
export const DEFAULT_INTERACTIVE_TX_TIMEOUT_MS = 15_000;
export const DEFAULT_SQLITE_CONNECTION_LIMIT = 1;
export const DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS = 20;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 25;
const DEFAULT_MAX_DELAY_MS = 400;

const activeTransactionStorage = new AsyncLocalStorage<boolean>();
const clientInitializerMap = new WeakMap<object, () => Promise<void>>();

function isPlaceholderDatabaseUrl(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes('placeholder') ||
    lower.includes('<change-me') ||
    value.includes('<') ||
    value.includes('>')
  );
}

export function isInMemorySqliteUrl(databaseUrl: string | undefined): boolean {
  if (!databaseUrl) {
    return false;
  }
  const lower = databaseUrl.trim().toLowerCase();
  return lower.includes(':memory:') || /[?&]mode=memory(?:&|$)/i.test(lower);
}

/**
 * Resolves SQLite `file:` URLs consistently across CLI and runtime packages.
 * Relative `file:` paths are resolved relative to `packages/database/prisma/`
 * to match `prisma` CLI behavior regardless of `process.cwd()`.
 */
export function resolveSqliteDatabaseUrl(databaseUrl: string): string {
  const trimmed = databaseUrl.trim();
  if (trimmed.length === 0 || !trimmed.startsWith('file:')) {
    return databaseUrl;
  }

  if (isInMemorySqliteUrl(trimmed) || isPlaceholderDatabaseUrl(trimmed)) {
    return trimmed;
  }

  const withoutScheme = trimmed.slice('file:'.length);
  const queryIndex = withoutScheme.indexOf('?');
  const rawPathPart = queryIndex === -1 ? withoutScheme : withoutScheme.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? '' : withoutScheme.slice(queryIndex);

  let filePath = rawPathPart.replace(/^\/\/localhost(?=\/)/i, '');
  if (filePath.startsWith('///')) {
    filePath = filePath.slice(2);
  } else if (filePath.startsWith('//')) {
    filePath = filePath.slice(2);
  }

  filePath = filePath.replace(/^\/([A-Za-z]:[\\/])/, '$1');

  if (filePath.length === 0) {
    return trimmed;
  }

  const isWindowsDriveAbsolute = /^[A-Za-z]:[\\/]/.test(filePath);
  const isAbsolute = isWindowsDriveAbsolute || path.isAbsolute(filePath);
  const prismaDir = path.resolve(__dirname, '../prisma');
  const absolutePath = isAbsolute ? path.normalize(filePath) : path.resolve(prismaDir, filePath);

  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

  const normalizedUriPath = absolutePath.replace(/\\/g, '/');
  return `file:${normalizedUriPath}${queryPart}`;
}

/**
 * Ensures non-memory, non-placeholder SQLite `file:` URLs default to a single pooled
 * connection (`connection_limit=1&pool_timeout=20`) so all queries and interactive
 * transactions share the single PRAGMA-configured connection without intra-process
 * lock contention. Preserves any caller-provided query parameters.
 */
export function applySqlitePoolParams(databaseUrl: string): string {
  const trimmed = databaseUrl.trim();
  if (
    trimmed.length === 0 ||
    !trimmed.startsWith('file:') ||
    isInMemorySqliteUrl(trimmed) ||
    isPlaceholderDatabaseUrl(trimmed)
  ) {
    return databaseUrl;
  }

  const queryIndex = trimmed.indexOf('?');
  const pathPart = queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? '' : trimmed.slice(queryIndex + 1);
  const params = new URLSearchParams(queryPart);

  if (!params.has('connection_limit')) {
    params.set('connection_limit', String(DEFAULT_SQLITE_CONNECTION_LIMIT));
  }
  if (!params.has('pool_timeout')) {
    params.set('pool_timeout', String(DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS));
  }

  return `${pathPart}?${params.toString()}`;
}

function getErrorDetails(error: unknown): {
  codes: string[];
  messages: string[];
} {
  const codes: string[] = [];
  const messages: string[] = [];
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (current && typeof current === 'object' && !visited.has(current) && depth < 5) {
    visited.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      meta?: { code?: unknown };
      cause?: unknown;
    };

    if (typeof record.code === 'string') {
      codes.push(record.code);
    }
    if (record.meta && typeof record.meta.code === 'string') {
      codes.push(record.meta.code);
    }
    if (typeof record.message === 'string') {
      messages.push(record.message);
    }
    current = record.cause;
    depth += 1;
  }

  if (typeof error === 'string') {
    messages.push(error);
  }

  return { codes, messages };
}

export function isSqliteBusyError(error: unknown): boolean {
  const { codes, messages } = getErrorDetails(error);
  const combinedMessage = messages.join(' ').toLowerCase();

  if (
    combinedMessage.includes('sqlite_busy') ||
    combinedMessage.includes('sqlite_locked') ||
    combinedMessage.includes('database is locked') ||
    combinedMessage.includes('database table is locked') ||
    combinedMessage.includes('database schema is locked')
  ) {
    return true;
  }

  if (codes.includes('5') || codes.includes('6')) {
    return true;
  }

  if (codes.includes('P1008') || codes.includes('P2034')) {
    return true;
  }

  if (codes.includes('P2028')) {
    if (
      combinedMessage.includes('expired transaction') ||
      combinedMessage.includes('timeout for this transaction')
    ) {
      return true;
    }
    if (combinedMessage.includes('transaction already closed')) {
      return false;
    }
    return (
      combinedMessage.includes('unable to start a transaction') ||
      combinedMessage.includes('given time') ||
      combinedMessage.includes('timed out') ||
      combinedMessage.includes('timeout') ||
      combinedMessage.includes('locked') ||
      combinedMessage.includes('busy')
    );
  }

  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withSqliteBusyRetry<T>(
  fn: () => Promise<T>,
  options: SqliteBusyRetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const useJitter = options.jitter ?? true;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || !isSqliteBusyError(error)) {
        throw error;
      }

      const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delayMs = useJitter
        ? Math.max(1, Math.round(exponentialDelay * (0.5 + Math.random() * 0.5)))
        : exponentialDelay;
      attempt += 1;
      await sleep(delayMs);
    }
  }
}

/**
 * Applies SQLite concurrency and integrity PRAGMAs on the given client.
 * Note: busy_timeout, journal_mode, and synchronous return rows in SQLite
 * and must use $queryRawUnsafe, whereas foreign_keys uses $executeRawUnsafe.
 */
export async function configureSqliteClient(
  client: SqlitePragmaClient,
  options: SqliteConfigureOptions = {},
): Promise<void> {
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
  const enableWal = options.enableWal ?? true;

  await client.$queryRawUnsafe(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  if (enableWal) {
    await client.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
  }
  await client.$queryRawUnsafe('PRAGMA synchronous = NORMAL;');
  await client.$executeRawUnsafe('PRAGMA foreign_keys = ON;');
}

export async function initializeSqliteDatabase(
  client: SqlitePragmaClient,
  options: SqliteConfigureOptions = {},
): Promise<void> {
  const registeredInit = clientInitializerMap.get(client);
  if (registeredInit) {
    await registeredInit();
    return;
  }

  await configureSqliteClient(client, options);
}

export function wrapSqliteClientProxy<T extends object>(
  targetClient: T,
  ensureInitialized: () => Promise<void>,
  retryOptions: SqliteBusyRetryOptions,
): T {
  const proxied = new Proxy(targetClient, {
    get(target, prop) {
      if (prop === '$transaction') {
        const origTx = Reflect.get(target, '$transaction', target) as (
          arg: unknown,
          options?: unknown,
        ) => Promise<unknown>;
        return async (arg: unknown, txOptions?: unknown) => {
          await ensureInitialized();
          const effectiveTxOptions =
            typeof arg === 'function'
              ? {
                  maxWait: DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS,
                  timeout: DEFAULT_INTERACTIVE_TX_TIMEOUT_MS,
                  ...(typeof txOptions === 'object' && txOptions !== null ? txOptions : {}),
                }
              : txOptions;
          if (activeTransactionStorage.getStore()) {
            return origTx.call(target, arg, effectiveTxOptions);
          }
          return withSqliteBusyRetry(
            () =>
              activeTransactionStorage.run(true, () =>
                origTx.call(target, arg, effectiveTxOptions),
              ),
            retryOptions,
          );
        };
      }

      if (prop === '$extends') {
        const origExtends = Reflect.get(target, '$extends', target) as (
          extension: unknown,
        ) => object;
        return (extension: unknown) => {
          const nextClient = origExtends.call(target, extension);
          return wrapSqliteClientProxy(nextClient, ensureInitialized, retryOptions);
        };
      }

      const value = Reflect.get(target, prop, target);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });

  clientInitializerMap.set(proxied, ensureInitialized);
  return proxied;
}

/**
 * Instantiates a PrismaClient configured for SQLite with:
 * - schema-relative `file:` path resolution & directory creation
 * - default `connection_limit=1&pool_timeout=20` on non-memory SQLite `file:` URLs so all
 *   queries/transactions share the single PRAGMA-configured connection without intra-process
 *   lock contention
 * - lazy one-time PRAGMA initialization (`WAL`, `busy_timeout`, `synchronous = NORMAL`, `foreign_keys = ON`)
 * - bounded `SQLITE_BUSY` / `SQLITE_LOCKED` retries on outer queries and `$transaction` calls
 *   (skipping per-operation retries inside active `$transaction` callbacks)
 */
export function createPrismaClient(
  databaseUrl?: string,
  options: SqliteClientOptions = {},
): PrismaClient {
  const rawUrl = databaseUrl ?? process.env.DATABASE_URL;
  const resolvedUrl = rawUrl ? applySqlitePoolParams(resolveSqliteDatabaseUrl(rawUrl)) : undefined;
  const isMemory = isInMemorySqliteUrl(resolvedUrl);
  const enableWal = options.enableWal ?? !isMemory;
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const retryOptions = options.retry ?? {};

  const baseClient = new PrismaClient(
    resolvedUrl
      ? {
          datasources: {
            db: { url: resolvedUrl },
          },
        }
      : undefined,
  );

  let initPromise: Promise<void> | undefined;
  const ensureInitialized = async (): Promise<void> => {
    if (!initPromise) {
      initPromise = configureSqliteClient(baseClient, {
        busyTimeoutMs,
        enableWal,
      }).catch((error) => {
        initPromise = undefined;
        throw error;
      });
    }
    await initPromise;
  };

  const runQueryWithSqliteSafety = async <TResult>(
    execute: () => Promise<TResult>,
  ): Promise<TResult> => {
    await ensureInitialized();
    if (activeTransactionStorage.getStore()) {
      return execute();
    }
    return withSqliteBusyRetry(execute, retryOptions);
  };

  const extendedClient = baseClient.$extends({
    name: 'atlas-sqlite-runtime',
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          return runQueryWithSqliteSafety(() => query(args));
        },
      },
      async $queryRaw({ args, query }) {
        return runQueryWithSqliteSafety(() => query(args));
      },
      async $queryRawUnsafe({ args, query }) {
        return runQueryWithSqliteSafety(() => query(args));
      },
      async $executeRaw({ args, query }) {
        return runQueryWithSqliteSafety(() => query(args));
      },
      async $executeRawUnsafe({ args, query }) {
        return runQueryWithSqliteSafety(() => query(args));
      },
    },
  });

  return wrapSqliteClientProxy(
    extendedClient as unknown as PrismaClient,
    ensureInitialized,
    retryOptions,
  );
}
