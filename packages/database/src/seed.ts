import { randomBytes, scrypt as scryptCallback } from 'node:crypto';
import {
  createPrismaClient,
  initializeSqliteDatabase,
  isInMemorySqliteUrl,
  type SqlitePragmaClient,
} from './index';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;
const HASH_PREFIX = 'scrypt';

export const DEV_SEED_USER_EMAIL = 'demo@atlas.local';
export const DEV_SEED_USER_NAME = 'ATLAS Demo User';
export const DEV_SEED_WORKSPACE_SLUG = 'atlas-demo';
export const DEV_SEED_WORKSPACE_NAME = 'ATLAS Demo Workspace';
export const DEV_SEED_PROJECT_SLUG = 'demo-project';
export const DEV_SEED_PROJECT_NAME = 'Demo Project';

export interface SeedPrismaClient {
  user: {
    upsert: (args: {
      where: { email: string };
      update: { displayName: string; passwordHash: string };
      create: { email: string; displayName: string; passwordHash: string };
    }) => Promise<{ id: string; email: string; displayName: string }>;
  };
  workspace: {
    upsert: (args: {
      where: { slug: string };
      update: { name: string };
      create: { slug: string; name: string };
    }) => Promise<{ id: string; slug: string; name: string }>;
  };
  workspaceMember: {
    upsert: (args: {
      where: { workspaceId_userId: { workspaceId: string; userId: string } };
      update: { role: 'OWNER' };
      create: { workspaceId: string; userId: string; role: 'OWNER' };
    }) => Promise<{ id: string; workspaceId: string; userId: string; role: string }>;
  };
  project: {
    upsert: (args: {
      where: { workspaceId_slug: { workspaceId: string; slug: string } };
      update: { name: string };
      create: { workspaceId: string; slug: string; name: string; description: string };
    }) => Promise<{ id: string; workspaceId: string; slug: string; name: string }>;
  };
  $queryRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  $disconnect: () => Promise<void>;
}

export interface RunDevSeedOptions {
  env?: NodeJS.ProcessEnv;
  createClient?: (databaseUrl: string) => SeedPrismaClient;
  log?: (message: string) => void;
}

export interface RunDevSeedResult {
  userId: string;
  userEmail: string;
  workspaceId: string;
  workspaceSlug: string;
  projectId: string;
  projectSlug: string;
  generatedPassword: boolean;
}

function deriveScryptKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function isPlaceholderOrEmpty(value: string | undefined): boolean {
  if (typeof value !== 'string') {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  return (
    lower.includes('placeholder') ||
    lower.includes('<change-me') ||
    trimmed.includes('<') ||
    trimmed.includes('>')
  );
}

/**
 * Ensures dev seeding never runs in production or against an unconfigured/placeholder/in-memory DATABASE_URL.
 */
export function assertSafeDevSeedEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    throw new Error('Refusing to run dev seed when NODE_ENV=production');
  }

  const databaseUrl = env.DATABASE_URL;
  if (isPlaceholderOrEmpty(databaseUrl)) {
    throw new Error(
      'Refusing to run dev seed: DATABASE_URL is missing or contains a placeholder value',
    );
  }

  const trimmed = (databaseUrl as string).trim();
  if (isInMemorySqliteUrl(trimmed)) {
    throw new Error(
      'Refusing to run dev seed against an in-memory SQLite database (:memory: or mode=memory)',
    );
  }

  return trimmed;
}

/**
 * Hashes a dev seed password identically to apps/api PasswordService:
 * scrypt$16384$8$1$<saltHex>$<hashHex>
 */
export async function hashDevSeedPassword(password: string): Promise<string> {
  if (password.length === 0) {
    throw new Error('Password must not be empty');
  }

  const salt = randomBytes(SALT_BYTES);
  const derived = await deriveScryptKey(password, salt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  return [
    HASH_PREFIX,
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('hex'),
    derived.toString('hex'),
  ].join('$');
}

/**
 * Uses ATLAS_DEV_SEED_PASSWORD when explicitly configured, or generates an ephemeral random password.
 */
export function resolveDevSeedPassword(env: NodeJS.ProcessEnv = process.env): {
  password: string;
  generated: boolean;
} {
  const configured = env.ATLAS_DEV_SEED_PASSWORD;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return { password: configured, generated: false };
  }

  return {
    password: randomBytes(12).toString('base64url'),
    generated: true,
  };
}

/**
 * Idempotently seeds a demo user, workspace, OWNER membership, and sample project in dev environments.
 */
export async function runDevSeed(options: RunDevSeedOptions = {}): Promise<RunDevSeedResult> {
  const env = options.env ?? process.env;
  const databaseUrl = assertSafeDevSeedEnvironment(env);
  const log = options.log ?? ((message: string) => console.log(message));
  const createClient =
    options.createClient ?? ((url: string): SeedPrismaClient => createPrismaClient(url));

  const { password, generated } = resolveDevSeedPassword(env);
  const passwordHash = await hashDevSeedPassword(password);

  const client = createClient(databaseUrl);
  try {
    if (
      typeof client.$queryRawUnsafe === 'function' &&
      typeof client.$executeRawUnsafe === 'function'
    ) {
      await initializeSqliteDatabase(client as SqlitePragmaClient);
    }

    const user = await client.user.upsert({
      where: { email: DEV_SEED_USER_EMAIL },
      update: {
        displayName: DEV_SEED_USER_NAME,
        passwordHash,
      },
      create: {
        email: DEV_SEED_USER_EMAIL,
        displayName: DEV_SEED_USER_NAME,
        passwordHash,
      },
    });

    const workspace = await client.workspace.upsert({
      where: { slug: DEV_SEED_WORKSPACE_SLUG },
      update: {
        name: DEV_SEED_WORKSPACE_NAME,
      },
      create: {
        slug: DEV_SEED_WORKSPACE_SLUG,
        name: DEV_SEED_WORKSPACE_NAME,
      },
    });

    await client.workspaceMember.upsert({
      where: {
        workspaceId_userId: {
          workspaceId: workspace.id,
          userId: user.id,
        },
      },
      update: {
        role: 'OWNER',
      },
      create: {
        workspaceId: workspace.id,
        userId: user.id,
        role: 'OWNER',
      },
    });

    const project = await client.project.upsert({
      where: {
        workspaceId_slug: {
          workspaceId: workspace.id,
          slug: DEV_SEED_PROJECT_SLUG,
        },
      },
      update: {
        name: DEV_SEED_PROJECT_NAME,
      },
      create: {
        workspaceId: workspace.id,
        slug: DEV_SEED_PROJECT_SLUG,
        name: DEV_SEED_PROJECT_NAME,
        description: 'Optional development seed project',
      },
    });

    log(
      `[DEV SEED ONLY] Seeded user ${user.email} (${user.id}), workspace ${workspace.slug} (${workspace.id}), OWNER membership, and project ${project.slug} (${project.id}).`,
    );
    if (generated) {
      log('============================================================');
      log('[DEV SEED ONLY] Ephemeral local dev password generated once:');
      log(`  Email:    ${user.email}`);
      log(`  Password: ${password}`);
      log('============================================================');
    } else {
      log('[DEV SEED ONLY] Using password provided via ATLAS_DEV_SEED_PASSWORD.');
    }

    return {
      userId: user.id,
      userEmail: user.email,
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      projectId: project.id,
      projectSlug: project.slug,
      generatedPassword: generated,
    };
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  runDevSeed()
    .then(() => {
      process.exit(0);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[DEV SEED ERROR] ${message}`);
      process.exit(1);
    });
}
