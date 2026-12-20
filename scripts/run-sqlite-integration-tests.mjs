import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const nodeRequire = createRequire(import.meta.url);
const vitestCliPath = nodeRequire.resolve('vitest/vitest.mjs');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sqlite-integration-'));
const tempDbPath = path.join(tempDir, 'atlas-sqlite-integration.db');
const databaseUrl = `file:${tempDbPath.replace(/\\/g, '/')}`;

try {
  const result = spawnSync(
    process.execPath,
    [
      vitestCliPath,
      'run',
      '--config',
      'tests/integration/vitest.config.ts',
      'tests/integration/database.integration.test.ts',
      'tests/integration/sqlite-http-tenancy.integration.test.ts',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        ATLAS_INTEGRATION: '1',
        ATLAS_INTEGRATION_SQLITE_ONLY: '1',
        DATABASE_URL: databaseUrl,
      },
    },
  );

  if (result.error) {
    console.error(result.error);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
} finally {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${tempDbPath}${suffix}`, { force: true, maxRetries: 5, retryDelay: 50 });
  }
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
