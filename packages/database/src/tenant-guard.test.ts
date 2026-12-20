import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ALL_PRISMA_MODELS,
  NON_TENANT_OR_HYBRID_MODELS,
  TENANT_SCOPED_MODELS,
  TenantScopeError,
  assertWorkspaceWhere,
  createTenantScopedPrismaClient,
  normalizeStringArray,
} from './tenant-guard';
import type { PrismaClient } from '@prisma/client';

describe('@atlas/database tenant-guard & model classification', () => {
  it('classifies all 34 Prisma models in schema.prisma with zero omissions or duplicates', () => {
    const schemaPath = path.resolve(__dirname, '../prisma/schema.prisma');
    const schemaText = fs.readFileSync(schemaPath, 'utf8');
    const modelMatches = Array.from(schemaText.matchAll(/^model\s+(\w+)\s+\{/gm)).map(
      (match) => match[1]!,
    );

    expect(TENANT_SCOPED_MODELS).toHaveLength(29);
    expect(NON_TENANT_OR_HYBRID_MODELS).toHaveLength(5);
    expect(ALL_PRISMA_MODELS).toHaveLength(34);
    expect(new Set(ALL_PRISMA_MODELS).size).toBe(34);

    for (const modelName of modelMatches) {
      expect(ALL_PRISMA_MODELS).toContain(modelName);
    }
    expect(modelMatches).toHaveLength(ALL_PRISMA_MODELS.length);
  });

  it('normalizes Json array columns safely into string[]', () => {
    expect(normalizeStringArray(['a', 'b'])).toEqual(['a', 'b']);
    expect(normalizeStringArray(['a', 123, null, 'b', { x: 1 }])).toEqual(['a', 'b']);
    expect(normalizeStringArray(null)).toEqual([]);
    expect(normalizeStringArray(undefined)).toEqual([]);
    expect(normalizeStringArray('not-an-array')).toEqual([]);
  });

  it('rejects un-scoped queries and mutations on tenant-scoped models', () => {
    expect(() => assertWorkspaceWhere('Project', 'findMany', { where: { slug: 'demo' } })).toThrow(
      TenantScopeError,
    );

    expect(() =>
      assertWorkspaceWhere('CodeChunk', 'update', { where: { id: 'chunk-1' }, data: {} }),
    ).toThrow(TenantScopeError);

    expect(() =>
      assertWorkspaceWhere('BugReport', 'create', { data: { title: 'Missing ws' } }),
    ).toThrow(TenantScopeError);

    expect(() =>
      assertWorkspaceWhere('WorkspaceMember', 'upsert', {
        where: { id: 'wm-1' },
        create: { userId: 'u-1', role: 'OWNER' },
        update: {},
      }),
    ).toThrow(TenantScopeError);
  });

  it('accepts properly workspaceId-scoped queries, compound keys, AND clauses, and global models', () => {
    expect(() =>
      assertWorkspaceWhere('Project', 'findMany', { where: { workspaceId: 'ws-1' } }),
    ).not.toThrow();

    expect(() =>
      assertWorkspaceWhere('Project', 'findUnique', {
        where: { workspaceId_slug: { workspaceId: 'ws-1', slug: 'demo' } },
      }),
    ).not.toThrow();

    expect(() =>
      assertWorkspaceWhere('CodeChunk', 'findMany', {
        where: { AND: [{ workspaceId: { equals: 'ws-1' } }, { filePath: 'a.ts' }] },
      }),
    ).not.toThrow();

    expect(() =>
      assertWorkspaceWhere('BugReport', 'create', {
        data: { workspaceId: 'ws-1', title: 'Scoped bug' },
      }),
    ).not.toThrow();

    expect(() =>
      assertWorkspaceWhere('User', 'findMany', { where: { email: 'a@b.com' } }),
    ).not.toThrow();

    expect(() =>
      assertWorkspaceWhere('AuditLog', 'findMany', { where: { actorUserId: 'u-1' } }),
    ).not.toThrow();
  });

  it('wraps PrismaClient with runtime tenant scope enforcement via createTenantScopedPrismaClient', async () => {
    const querySpy = vi.fn(async () => []);
    const fakeClient = {
      $extends: (ext: {
        query: {
          $allModels: {
            $allOperations: (ctx: {
              model?: string;
              operation: string;
              args: unknown;
              query: (args: unknown) => Promise<unknown>;
            }) => Promise<unknown>;
          };
        };
      }) => ({
        project: {
          findMany: (args: unknown) =>
            ext.query.$allModels.$allOperations({
              model: 'Project',
              operation: 'findMany',
              args,
              query: querySpy,
            }),
        },
        user: {
          findMany: (args: unknown) =>
            ext.query.$allModels.$allOperations({
              model: 'User',
              operation: 'findMany',
              args,
              query: querySpy,
            }),
        },
      }),
    } as unknown as PrismaClient;

    const guarded = createTenantScopedPrismaClient(fakeClient);

    await expect(guarded.project.findMany({ where: { slug: 'demo' } })).rejects.toThrow(
      TenantScopeError,
    );
    expect(querySpy).not.toHaveBeenCalled();

    await guarded.project.findMany({ where: { workspaceId: 'ws-1' } });
    await guarded.user.findMany({ where: { email: 'demo@atlas.local' } });
    expect(querySpy).toHaveBeenCalledTimes(2);
  });
});
