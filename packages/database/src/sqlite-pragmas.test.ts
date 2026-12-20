import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS,
  DEFAULT_INTERACTIVE_TX_TIMEOUT_MS,
  DEFAULT_SQLITE_CONNECTION_LIMIT,
  DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS,
  applySqlitePoolParams,
  configureSqliteClient,
  isInMemorySqliteUrl,
  isSqliteBusyError,
  resolveSqliteDatabaseUrl,
  withSqliteBusyRetry,
  wrapSqliteClientProxy,
} from './sqlite-pragmas';

describe('@atlas/database sqlite-pragmas & URL resolution', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips mkdirSync for non-file, :memory:, mode=memory, and placeholder URLs', () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');

    expect(resolveSqliteDatabaseUrl('file::memory:')).toBe('file::memory:');
    expect(resolveSqliteDatabaseUrl('file:memdb1?mode=memory&cache=shared')).toBe(
      'file:memdb1?mode=memory&cache=shared',
    );
    expect(resolveSqliteDatabaseUrl('file:../../../data/placeholder.db')).toBe(
      'file:../../../data/placeholder.db',
    );
    expect(resolveSqliteDatabaseUrl('file:<change-me>/atlas.db')).toBe('file:<change-me>/atlas.db');
    expect(resolveSqliteDatabaseUrl('http://localhost:5432/atlas')).toBe(
      'http://localhost:5432/atlas',
    );

    expect(mkdirSpy).not.toHaveBeenCalled();
  });

  it('detects in-memory SQLite URLs accurately', () => {
    expect(isInMemorySqliteUrl('file::memory:')).toBe(true);
    expect(isInMemorySqliteUrl('file:memdb?mode=memory&cache=shared')).toBe(true);
    expect(isInMemorySqliteUrl('file:../../../data/atlas.db')).toBe(false);
    expect(isInMemorySqliteUrl(undefined)).toBe(false);
  });

  it('resolves relative file: URLs against packages/database/prisma without throwing on Windows paths', () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const resolved = resolveSqliteDatabaseUrl('file:../../../data/atlas.db');

    const expectedPath = path
      .resolve(__dirname, '../prisma', '../../../data/atlas.db')
      .replace(/\\/g, '/');
    expect(resolved).toBe(`file:${expectedPath}`);
    expect(mkdirSpy).toHaveBeenCalledWith(
      path.dirname(path.resolve(__dirname, '../prisma', '../../../data/atlas.db')),
      {
        recursive: true,
      },
    );
  });

  it('normalizes Windows file:///D:/... URLs and preserves query strings', () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const resolved = resolveSqliteDatabaseUrl(
      'file:///D:/Code/ATLAS/data/atlas.db?connection_limit=1',
    );

    expect(resolved).toBe('file:D:/Code/ATLAS/data/atlas.db?connection_limit=1');
    expect(mkdirSpy).toHaveBeenCalledTimes(1);
  });

  it('applies default SQLite pool parameters while preserving overrides and skipping memory/placeholder URLs', () => {
    const expectedDefaults = `connection_limit=${DEFAULT_SQLITE_CONNECTION_LIMIT}&pool_timeout=${DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS}`;
    expect(applySqlitePoolParams('file:/tmp/atlas.db')).toBe(
      `file:/tmp/atlas.db?${expectedDefaults}`,
    );
    expect(applySqlitePoolParams('file:D:/Code/ATLAS/data/atlas.db')).toBe(
      `file:D:/Code/ATLAS/data/atlas.db?${expectedDefaults}`,
    );
    expect(applySqlitePoolParams('file:/tmp/atlas.db?connection_limit=3&socket_timeout=10')).toBe(
      `file:/tmp/atlas.db?connection_limit=3&socket_timeout=10&pool_timeout=${DEFAULT_SQLITE_POOL_TIMEOUT_SECONDS}`,
    );
    expect(applySqlitePoolParams('file:/tmp/atlas.db?connection_limit=2&pool_timeout=45')).toBe(
      'file:/tmp/atlas.db?connection_limit=2&pool_timeout=45',
    );

    expect(applySqlitePoolParams('file::memory:')).toBe('file::memory:');
    expect(applySqlitePoolParams('file:memdb?mode=memory&cache=shared')).toBe(
      'file:memdb?mode=memory&cache=shared',
    );
    expect(applySqlitePoolParams('file:../../../data/placeholder.db')).toBe(
      'file:../../../data/placeholder.db',
    );
    expect(applySqlitePoolParams('file:<change-me>/atlas.db')).toBe('file:<change-me>/atlas.db');
    expect(applySqlitePoolParams('http://localhost:5432/atlas')).toBe(
      'http://localhost:5432/atlas',
    );
  });

  it('creates real parent directory for non-placeholder temp file: URLs', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-url-resolve-'));
    tempDirs.push(tmpRoot);
    const nestedFile = path.join(tmpRoot, 'nested', 'dir', 'atlas.db').replace(/\\/g, '/');

    const resolved = resolveSqliteDatabaseUrl(`file:${nestedFile}`);
    expect(resolved).toBe(`file:${nestedFile}`);
    expect(fs.existsSync(path.dirname(nestedFile))).toBe(true);
  });

  it('executes row-returning PRAGMAs via $queryRawUnsafe and foreign_keys via $executeRawUnsafe', async () => {
    const queryCalls: string[] = [];
    const executeCalls: string[] = [];

    await configureSqliteClient(
      {
        $queryRawUnsafe: async (sql: string) => {
          queryCalls.push(sql);
          return [];
        },
        $executeRawUnsafe: async (sql: string) => {
          executeCalls.push(sql);
          return 0;
        },
      },
      { busyTimeoutMs: 7500, enableWal: true },
    );

    expect(queryCalls).toEqual([
      'PRAGMA busy_timeout = 7500;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
    ]);
    expect(executeCalls).toEqual(['PRAGMA foreign_keys = ON;']);
  });

  it('recognizes SQLITE_BUSY/SQLITE_LOCKED and lock-induced Prisma error codes, excluding closed tx', () => {
    expect(isSqliteBusyError(new Error('SQLITE_BUSY: database is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('Error code 6: SQLITE_LOCKED'))).toBe(true);
    expect(isSqliteBusyError({ code: 'P2010', meta: { code: '5' }, message: 'raw error' })).toBe(
      true,
    );
    expect(isSqliteBusyError({ code: 'P1008', message: 'Operations timed out' })).toBe(true);
    expect(isSqliteBusyError({ code: 'P2034', message: 'Write conflict' })).toBe(true);
    expect(
      isSqliteBusyError({
        code: 'P2028',
        message: 'Transaction API error: Unable to start a transaction in the given time.',
      }),
    ).toBe(true);

    expect(
      isSqliteBusyError({
        code: 'P2028',
        message:
          'Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5007 ms passed since the start of the transaction. Consider increasing the interactive transaction timeout or doing less work in the transaction.',
      }),
    ).toBe(true);

    expect(
      isSqliteBusyError({
        code: 'P2028',
        message:
          'Transaction already closed: A query cannot be executed on a rolled back transaction.',
      }),
    ).toBe(false);
    expect(
      isSqliteBusyError({
        code: 'P2028',
        message:
          'Transaction already closed: A query cannot be executed on a committed transaction.',
      }),
    ).toBe(false);
    expect(isSqliteBusyError({ code: 'P2002', message: 'Unique constraint failed' })).toBe(false);
  });

  it('applies interactive transaction timeout defaults, respects overrides, and leaves batch arrays untouched', async () => {
    const calls: Array<{ arg: unknown; options: unknown }> = [];
    const fakeClient = {
      $transaction: async (arg: unknown, options?: unknown) => {
        calls.push({ arg, options });
        return 'ok';
      },
    };
    const wrapped = wrapSqliteClientProxy(fakeClient, async () => undefined, { maxRetries: 0 });

    const fn = async () => 'done';
    await wrapped.$transaction(fn);
    await wrapped.$transaction(fn, { timeout: 25_000 });
    await wrapped.$transaction(['batch-op'], { isolationLevel: 'Serializable' });

    expect(calls[0]?.options).toEqual({
      maxWait: DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS,
      timeout: DEFAULT_INTERACTIVE_TX_TIMEOUT_MS,
    });
    expect(calls[1]?.options).toEqual({
      maxWait: DEFAULT_INTERACTIVE_TX_MAX_WAIT_MS,
      timeout: 25_000,
    });
    expect(calls[2]?.options).toEqual({ isolationLevel: 'Serializable' });
  });

  it('retries transient SQLITE_BUSY errors with bounded backoff and fails immediately on non-busy errors', async () => {
    let attempts = 0;
    const result = await withSqliteBusyRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return 'ok';
      },
      { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 5, jitter: false },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);

    let nonBusyAttempts = 0;
    await expect(
      withSqliteBusyRetry(
        async () => {
          nonBusyAttempts += 1;
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        },
        { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 5, jitter: false },
      ),
    ).rejects.toThrow('Unique constraint failed');
    expect(nonBusyAttempts).toBe(1);
  });
});
