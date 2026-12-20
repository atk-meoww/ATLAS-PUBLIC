import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createPrismaClient, type PrismaClient } from '@atlas/database';

export const repoRoot = path.resolve(__dirname, '../../..');
const nodeRequire = createRequire(path.join(__dirname, 'runtime.ts'));
const apiPackageDir = path.join(repoRoot, 'apps', 'api');
const workerPackageDir = path.join(repoRoot, 'apps', 'worker');
const webPackageDir = path.join(repoRoot, 'apps', 'web');
const databasePackageDir = path.join(repoRoot, 'packages', 'database');

nodeRequire(nodeRequire.resolve('reflect-metadata', { paths: [apiPackageDir] }));

export interface DatabaseIntegrationEnv {
  databaseUrl: string;
}

export interface IntegrationEnv extends DatabaseIntegrationEnv {
  redisUrl: string;
}

export interface RedisClientLike {
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  scard(key: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
  keys(pattern: string): Promise<string[]>;
  quit(): Promise<string>;
  disconnect(): void;
}

export interface BullMqQueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<{ id?: string }>;
  getJob(jobId: string): Promise<{ id?: string; data?: unknown } | undefined>;
  obliterate(opts?: { force?: boolean }): Promise<void>;
  close(): Promise<void>;
  disconnect(): Promise<void> | void;
}

export interface SocketClientLike {
  connected: boolean;
  id?: string;
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  off(event: string, listener?: (...args: unknown[]) => void): this;
  emit(event: string, ...args: unknown[]): this;
  disconnect(): this;
}

export interface NestApplicationLike {
  useWebSocketAdapter(adapter: unknown): void;
  useGlobalFilters(...filters: unknown[]): void;
  enableCors(options: unknown): void;
  listen(port: number, hostname?: string): Promise<unknown>;
  getHttpServer(): { address(): { port: number } | string | null };
  get<T = unknown>(token: unknown): T;
  close(): Promise<void>;
}

interface NestFactoryStatic {
  create(module: unknown, options?: Record<string, unknown>): Promise<NestApplicationLike>;
}

type RedisConstructor = new (url: string, options?: Record<string, unknown>) => RedisClientLike;
type BullMqQueueConstructor = new (
  name: string,
  options: Record<string, unknown>,
) => BullMqQueueLike;
type SocketIoClientFactory = (uri: string, opts?: Record<string, unknown>) => SocketClientLike;

export function requireDatabaseIntegrationEnv(): DatabaseIntegrationEnv {
  const databaseUrl = process.env.DATABASE_URL?.trim();

  if (!databaseUrl) {
    throw new Error('DATABASE_URL must be configured for database integration tests');
  }

  return { databaseUrl };
}

export function requireIntegrationEnv(): IntegrationEnv {
  const { databaseUrl } = requireDatabaseIntegrationEnv();
  const redisUrl = process.env.REDIS_URL?.trim();

  if (!redisUrl) {
    throw new Error('DATABASE_URL and REDIS_URL must be configured for integration tests');
  }

  return { databaseUrl, redisUrl };
}

export function createRunId(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

export function createIntegrationPrisma(databaseUrl: string): PrismaClient {
  nodeRequire(nodeRequire.resolve('@prisma/client', { paths: [databasePackageDir] }));
  return createPrismaClient(databaseUrl);
}

export function getNestFactory(): NestFactoryStatic {
  const nestCore = nodeRequire(nodeRequire.resolve('@nestjs/core', { paths: [apiPackageDir] })) as {
    NestFactory: NestFactoryStatic;
  };
  return nestCore.NestFactory;
}

export function createRedisClient(redisUrl: string): RedisClientLike {
  const RedisCtor = nodeRequire(
    nodeRequire.resolve('ioredis', { paths: [workerPackageDir] }),
  ) as RedisConstructor;
  return new RedisCtor(redisUrl, {
    maxRetriesPerRequest: 3,
    connectTimeout: 5000,
  });
}

export function createBullMqQueue(queueName: string, redisUrl: string): BullMqQueueLike {
  const bullmq = nodeRequire(nodeRequire.resolve('bullmq', { paths: [workerPackageDir] })) as {
    Queue: BullMqQueueConstructor;
  };
  return new bullmq.Queue(queueName, {
    connection: {
      url: redisUrl,
      maxRetriesPerRequest: null,
      connectTimeout: 5000,
    },
  });
}

export function connectSocketClient(uri: string, opts?: Record<string, unknown>): SocketClientLike {
  const socketClientModule = nodeRequire(
    nodeRequire.resolve('socket.io-client', { paths: [webPackageDir] }),
  ) as { io: SocketIoClientFactory };
  return socketClientModule.io(uri, opts);
}

export function runPrismaMigrateDeploy(): { status: number; output: string } {
  const prismaCliPath = nodeRequire.resolve('prisma/build/index.js', {
    paths: [databasePackageDir],
  });
  const schemaPath = path.join(databasePackageDir, 'prisma', 'schema.prisma');
  const result = spawnSync(
    process.execPath,
    [prismaCliPath, 'migrate', 'deploy', '--schema', schemaPath],
    {
      cwd: databasePackageDir,
      env: process.env,
      encoding: 'utf8',
    },
  );
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim(),
  };
}

export function extractSqliteConstraintCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const errObj = error as {
    code?: unknown;
    meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } };
    message?: unknown;
  };
  if (typeof errObj.meta?.code === 'string' && errObj.meta.code.length > 0) {
    return errObj.meta.code;
  }
  if (
    typeof errObj.meta?.driverAdapterError?.cause?.originalCode === 'string' &&
    errObj.meta.driverAdapterError.cause.originalCode.length > 0
  ) {
    return errObj.meta.driverAdapterError.cause.originalCode;
  }
  if (typeof errObj.code === 'string' && errObj.code.length > 0) {
    return errObj.code;
  }
  if (typeof errObj.message === 'string') {
    const match = /\b(P2002|P2010|2067|1555|2579|275|1811|SQLITE_CONSTRAINT_[A-Z_]+)\b/.exec(
      errObj.message,
    );
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

export async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; description?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined && value !== false) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for ${options.description ?? 'condition'}`);
}

export function waitForConnect(socket: SocketClientLike, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.connected) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for socket connect'));
    }, timeoutMs);

    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };

    socket.once('connect', onConnect);
    socket.once('connect_error', onError);
  });
}

export function waitForDisconnect(socket: SocketClientLike, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!socket.connected) {
      resolve('already_disconnected');
      return;
    }
    const timer = setTimeout(() => {
      socket.off('disconnect', onDisconnect);
      reject(new Error('Timed out waiting for socket disconnect'));
    }, timeoutMs);

    const onDisconnect = (reason: unknown) => {
      clearTimeout(timer);
      resolve(typeof reason === 'string' ? reason : 'disconnected');
    };

    socket.once('disconnect', onDisconnect);
  });
}

export function emitWithAck<T = Record<string, unknown>>(
  socket: SocketClientLike,
  event: string,
  payload: unknown,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${event}`)), timeoutMs);
    socket.emit(event, payload, (response: T) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

export function waitForEvent<T>(
  socket: SocketClientLike,
  event: string,
  predicate: (data: T) => boolean = () => true,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for event ${event}`));
    }, timeoutMs);

    const handler = (raw: unknown) => {
      const data = raw as T;
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };

    socket.on(event, handler);
  });
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
