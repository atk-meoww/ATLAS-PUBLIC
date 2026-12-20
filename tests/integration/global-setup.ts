import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

export default async function setup(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../..');
  const databasePackageDir = path.join(repoRoot, 'packages', 'database');
  const nodeRequire = createRequire(path.join(__dirname, 'global-setup.ts'));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();
  const sqliteOnly = process.env.ATLAS_INTEGRATION_SQLITE_ONLY === '1';

  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for integration globalSetup');
  }

  if (!sqliteOnly && !redisUrl) {
    throw new Error('REDIS_URL is required for full integration globalSetup');
  }

  const prismaCliPath = nodeRequire.resolve('prisma/build/index.js', {
    paths: [databasePackageDir],
  });
  const schemaPath = path.join(databasePackageDir, 'prisma', 'schema.prisma');

  const migrateResult = spawnSync(
    process.execPath,
    [prismaCliPath, 'migrate', 'deploy', '--schema', schemaPath],
    {
      cwd: databasePackageDir,
      env: process.env,
      stdio: 'inherit',
    },
  );

  if (migrateResult.error) {
    throw migrateResult.error;
  }

  if (migrateResult.status !== 0) {
    throw new Error(`prisma migrate deploy failed with exit code ${migrateResult.status ?? 1}`);
  }
}
