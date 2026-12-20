import { scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEV_SEED_PROJECT_NAME,
  DEV_SEED_PROJECT_SLUG,
  DEV_SEED_USER_EMAIL,
  DEV_SEED_USER_NAME,
  DEV_SEED_WORKSPACE_NAME,
  DEV_SEED_WORKSPACE_SLUG,
  assertSafeDevSeedEnvironment,
  hashDevSeedPassword,
  runDevSeed,
  type SeedPrismaClient,
} from './seed';

function verifyScryptHash(password: string, storedHash: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') {
      resolve(false);
      return;
    }

    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const saltHex = parts[4];
    const hashHex = parts[5];

    if (!saltHex || !hashHex) {
      resolve(false);
      return;
    }

    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');

    scryptCallback(password, salt, expected.length, { N: n, r, p }, (error, derived) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derived.length === expected.length && timingSafeEqual(derived, expected));
    });
  });
}

function createFakeSeedClient(): {
  client: SeedPrismaClient;
  state: {
    users: Map<string, { id: string; email: string; displayName: string; passwordHash: string }>;
    workspaces: Map<string, { id: string; slug: string; name: string }>;
    members: Map<string, { id: string; workspaceId: string; userId: string; role: string }>;
    projects: Map<string, { id: string; workspaceId: string; slug: string; name: string }>;
  };
  disconnectSpy: ReturnType<typeof vi.fn>;
} {
  const users = new Map<
    string,
    { id: string; email: string; displayName: string; passwordHash: string }
  >();
  const workspaces = new Map<string, { id: string; slug: string; name: string }>();
  const members = new Map<
    string,
    { id: string; workspaceId: string; userId: string; role: string }
  >();
  const projects = new Map<
    string,
    { id: string; workspaceId: string; slug: string; name: string }
  >();
  const disconnectSpy = vi.fn(async () => undefined);

  const client: SeedPrismaClient = {
    user: {
      upsert: async ({ where, update, create }) => {
        const existing = users.get(where.email);
        const record = existing
          ? { ...existing, displayName: update.displayName, passwordHash: update.passwordHash }
          : { id: 'user_demo_1', ...create };
        users.set(where.email, record);
        return { id: record.id, email: record.email, displayName: record.displayName };
      },
    },
    workspace: {
      upsert: async ({ where, update, create }) => {
        const existing = workspaces.get(where.slug);
        const record = existing
          ? { ...existing, name: update.name }
          : { id: 'ws_demo_1', ...create };
        workspaces.set(where.slug, record);
        return record;
      },
    },
    workspaceMember: {
      upsert: async ({ where, update, create }) => {
        const key = `${where.workspaceId_userId.workspaceId}:${where.workspaceId_userId.userId}`;
        const existing = members.get(key);
        const record = existing
          ? { ...existing, role: update.role }
          : { id: 'member_demo_1', ...create };
        members.set(key, record);
        return record;
      },
    },
    project: {
      upsert: async ({ where, update, create }) => {
        const key = `${where.workspaceId_slug.workspaceId}:${where.workspaceId_slug.slug}`;
        const existing = projects.get(key);
        const record = existing
          ? { ...existing, name: update.name }
          : {
              id: 'proj_demo_1',
              workspaceId: create.workspaceId,
              slug: create.slug,
              name: create.name,
            };
        projects.set(key, record);
        return record;
      },
    },
    $disconnect: disconnectSpy,
  };

  return {
    client,
    state: { users, workspaces, members, projects },
    disconnectSpy,
  };
}

describe('@atlas/database dev seed', () => {
  it('refuses to run when NODE_ENV=production before touching the database', async () => {
    const createClientSpy = vi.fn();

    await expect(
      runDevSeed({
        env: {
          NODE_ENV: 'production',
          DATABASE_URL: 'file:../../../data/atlas-dev-test.db',
        },
        createClient: createClientSpy,
      }),
    ).rejects.toThrow('Refusing to run dev seed when NODE_ENV=production');

    expect(createClientSpy).not.toHaveBeenCalled();
  });

  it('rejects missing, placeholder, or in-memory DATABASE_URL values', () => {
    expect(() => assertSafeDevSeedEnvironment({ NODE_ENV: 'development' })).toThrow(
      /DATABASE_URL is missing or contains a placeholder/,
    );
    expect(() =>
      assertSafeDevSeedEnvironment({
        NODE_ENV: 'development',
        DATABASE_URL: 'file:../../../data/placeholder.db',
      }),
    ).toThrow(/DATABASE_URL is missing or contains a placeholder/);
    expect(() =>
      assertSafeDevSeedEnvironment({
        NODE_ENV: 'development',
        DATABASE_URL: 'file:<change-me-local-only>/atlas.db',
      }),
    ).toThrow(/DATABASE_URL is missing or contains a placeholder/);
    expect(() =>
      assertSafeDevSeedEnvironment({
        NODE_ENV: 'development',
        DATABASE_URL: 'file::memory:',
      }),
    ).toThrow(/in-memory SQLite database/);
    expect(() =>
      assertSafeDevSeedEnvironment({
        NODE_ENV: 'development',
        DATABASE_URL: 'file:memdb1?mode=memory&cache=shared',
      }),
    ).toThrow(/in-memory SQLite database/);
  });

  it('hashDevSeedPassword produces scrypt$16384$8$1$<salt>$<hash> verifiable by timing-safe scrypt', async () => {
    const hash = await hashDevSeedPassword('ephemeral-dev-pass-123');
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);

    await expect(verifyScryptHash('ephemeral-dev-pass-123', hash)).resolves.toBe(true);
    await expect(verifyScryptHash('wrong-password', hash)).resolves.toBe(false);
  });

  it('upserts demo user, workspace, OWNER member, and project idempotently when NODE_ENV=development', async () => {
    const { client, state, disconnectSpy } = createFakeSeedClient();
    const logs: string[] = [];

    const first = await runDevSeed({
      env: {
        NODE_ENV: 'development',
        DATABASE_URL: 'file:../../../data/atlas-dev-test.db',
      },
      createClient: () => client,
      log: (line) => logs.push(line),
    });

    expect(first).toEqual({
      userId: 'user_demo_1',
      userEmail: DEV_SEED_USER_EMAIL,
      workspaceId: 'ws_demo_1',
      workspaceSlug: DEV_SEED_WORKSPACE_SLUG,
      projectId: 'proj_demo_1',
      projectSlug: DEV_SEED_PROJECT_SLUG,
      generatedPassword: true,
    });
    expect(logs.some((line) => line.includes('[DEV SEED ONLY]'))).toBe(true);

    const passwordLine = logs.find((line) => line.includes('Password:'));
    expect(passwordLine).toBeDefined();
    const printedPassword = (passwordLine ?? '').replace(/^\s*Password:\s*/, '').trim();
    const storedUser = state.users.get(DEV_SEED_USER_EMAIL);
    expect(storedUser?.displayName).toBe(DEV_SEED_USER_NAME);
    expect(storedUser?.passwordHash).toBeDefined();
    await expect(verifyScryptHash(printedPassword, storedUser?.passwordHash ?? '')).resolves.toBe(
      true,
    );

    const secondLogs: string[] = [];
    const second = await runDevSeed({
      env: {
        NODE_ENV: 'development',
        DATABASE_URL: 'file:../../../data/atlas-dev-test.db',
        ATLAS_DEV_SEED_PASSWORD: 'custom-dev-password',
      },
      createClient: () => client,
      log: (line) => secondLogs.push(line),
    });

    expect(second.generatedPassword).toBe(false);
    expect(secondLogs.some((line) => line.includes('custom-dev-password'))).toBe(false);
    expect(state.users.size).toBe(1);
    expect(state.workspaces.size).toBe(1);
    expect(state.workspaces.get(DEV_SEED_WORKSPACE_SLUG)?.name).toBe(DEV_SEED_WORKSPACE_NAME);
    expect(state.members.size).toBe(1);
    expect(state.members.get('ws_demo_1:user_demo_1')?.role).toBe('OWNER');
    expect(state.projects.size).toBe(1);
    expect(state.projects.get('ws_demo_1:demo-project')?.name).toBe(DEV_SEED_PROJECT_NAME);
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
  });

  it('initializes SQLite pragmas before upserting when client exposes raw pragma methods', async () => {
    const { client } = createFakeSeedClient();
    const pragmaCalls: string[] = [];
    client.$queryRawUnsafe = async (sql: string) => {
      pragmaCalls.push(sql);
      return [];
    };
    client.$executeRawUnsafe = async (sql: string) => {
      pragmaCalls.push(sql);
      return 0;
    };

    await runDevSeed({
      env: {
        NODE_ENV: 'development',
        DATABASE_URL: 'file:../../../data/atlas-dev-test.db',
      },
      createClient: () => client,
      log: () => undefined,
    });

    expect(pragmaCalls).toEqual([
      'PRAGMA busy_timeout = 5000;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA foreign_keys = ON;',
    ]);
  });
});
