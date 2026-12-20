import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

function isConfiguredValue(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('placeholder') ||
    lower.includes('<change-me') ||
    trimmed.includes('<') ||
    trimmed.includes('>')
  ) {
    return false;
  }
  return true;
}

const rawDatabaseUrl = process.env.DATABASE_URL?.trim();
const hasExplicitDatabaseUrl = Boolean(rawDatabaseUrl && rawDatabaseUrl.length > 0);

if (
  process.env.ATLAS_INTEGRATION !== '1' ||
  !isConfiguredValue(process.env.REDIS_URL) ||
  (hasExplicitDatabaseUrl && !isConfiguredValue(rawDatabaseUrl))
) {
  console.error('integration suite not run: services not configured');
  process.exit(1);
}

const nodeRequire = createRequire(import.meta.url);
const vitestCliPath = nodeRequire.resolve('vitest/vitest.mjs');

let tempDir = null;
let tempDbPath = null;
const env = { ...process.env };

try {
  if (!hasExplicitDatabaseUrl) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-integration-'));
    tempDbPath = path.join(tempDir, 'atlas-integration.db');
    env.DATABASE_URL = `file:${tempDbPath.replace(/\\/g, '/')}`;
  }

  const result = spawnSync(
    process.execPath,
    [vitestCliPath, 'run', '--config', 'tests/integration/vitest.config.ts'],
    {
      stdio: 'inherit',
      env,
    },
  );

  if (result.error) {
    console.error(result.error);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
} finally {
  if (tempDbPath) {
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${tempDbPath}${suffix}`, { force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
