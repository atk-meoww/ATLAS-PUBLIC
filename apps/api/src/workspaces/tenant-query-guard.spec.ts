import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  ALL_PRISMA_MODELS,
  NON_TENANT_OR_HYBRID_MODELS,
  TENANT_SCOPED_MODELS,
} from '@atlas/database';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'packages/database/prisma/schema.prisma');
const SOURCE_ROOTS = ['apps/api/src', 'apps/worker/src'] as const;

const DELEGATE_TO_MODEL = new Map<string, string>(
  TENANT_SCOPED_MODELS.map((model) => [`${model[0]!.toLowerCase()}${model.slice(1)}`, model]),
);

const GUARDED_QUERY_METHODS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
  'upsert',
  'count',
  'aggregate',
  'groupBy',
]);

/**
 * Narrow, audited pre-workspace / webhook-fanout / lease-reaper / worker-status allowlist.
 * Format: "<repo-relative-path>::<enclosingMethod>::<Model>.<operation>"
 */
const AUDITED_ALLOWLIST = new Set<string>([
  'apps/api/src/workspaces/workspaces.repository.ts::listWorkspacesForUser::WorkspaceMember.findMany',
  'apps/api/src/local-agent/local-agent.repository.ts::consumePairingAndCreateDevice::LocalAgentPairing.findUnique',
  'apps/api/src/local-agent/local-agent.repository.ts::findDeviceByTokenHash::LocalDevice.findUnique',

  'apps/api/src/github/github.repository.ts::findInstallationsByExternalId::GithubInstallation.findMany',
  'apps/api/src/github/github.repository.ts::findEligibleRepositoriesForWebhookPush::GithubRepository.findMany',

  'apps/api/src/jobs/jobs.repository.ts::getQueueDepthCounts::IndexingJob.count',

  'apps/worker/src/workers/bullmq-runner.ts::acquireJobAttempt::IndexingJob.findUnique',
  'apps/worker/src/workers/bullmq-runner.ts::renewJobLease::IndexingJob.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobScheduledRetry::IndexingJob.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobCancelled::IndexingJob.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobCancelled::SyncRun.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobCancelled::IndexingJob.findUnique',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPaused::IndexingJob.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPaused::IndexingJob.findUnique',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPaused::SyncRun.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPermanentFailure::IndexingJob.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPermanentFailure::SyncRun.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPermanentFailure::IndexingJob.findUnique',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPermanentFailure::BugReport.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::markJobPermanentFailure::DriveItem.updateMany',
  'apps/worker/src/workers/bullmq-runner.ts::listExpiredProcessingJobs::IndexingJob.findMany',
  'apps/worker/src/workers/bullmq-runner.ts::reclaimJobForRetry::IndexingJob.updateMany',

  'apps/worker/src/indexing/incremental-indexer.ts::appendJobLog::IndexingJob.findFirst',
  'apps/worker/src/indexing/incremental-indexer.ts::markSyncRunProcessing::SyncRun.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::recordSyncDiscoveryStats::SyncRun.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::completeRepoSyncJob::IndexingJob.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::completeRepoSyncJob::IndexingJob.findFirst',
  'apps/worker/src/indexing/incremental-indexer.ts::markJobCancelled::IndexingJob.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::markJobCancelled::SyncRun.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::markJobPaused::IndexingJob.updateMany',
  'apps/worker/src/indexing/incremental-indexer.ts::markJobPaused::SyncRun.updateMany',
  'apps/worker/src/drive/drive-sync-runner.ts::appendJobLog::IndexingJob.findFirst',
  'apps/worker/src/bug-intelligence/bug-analysis-runner.ts::markJobCancelled::IndexingJob.updateMany',
  'apps/worker/src/bug-intelligence/bug-analysis-runner.ts::markJobCancelled::IndexingJob.findFirst',
  'apps/worker/src/bug-intelligence/bug-analysis-runner.ts::markJobPaused::IndexingJob.updateMany',
]);

interface ScopeFrame {
  vars: Map<string, ts.Expression[]>;
  aliasedDelegates: Map<string, string>;
  parent: ScopeFrame | null;
}

interface SourceAnalysisResult {
  totalTenantQueriesChecked: number;
  violations: string[];
  seenAllowlistKeys: Set<string>;
}

function collectNonTestTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectNonTestTsFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.test.ts')
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function getPropertyKeyName(nameNode: ts.PropertyName): string | null {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function unwrapPropertyAccess(expr: ts.Expression): ts.PropertyAccessExpression | null {
  const unwrapped = unwrapExpr(expr);
  return ts.isPropertyAccessExpression(unwrapped) ? unwrapped : null;
}

function isScopeBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isPrismaClientExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isIdentifier(unwrapped)) {
    return (
      /^(prisma|prismaClient|tx|db|client)$/i.test(unwrapped.text) || /prisma/i.test(unwrapped.text)
    );
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return (
      /^(prisma|prismaClient|tx|db|client)$/i.test(unwrapped.name.text) ||
      /prisma/i.test(unwrapped.name.text)
    );
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpr(unwrapped.expression);
    if (ts.isIdentifier(callee)) {
      return /prisma/i.test(callee.text);
    }
    if (ts.isPropertyAccessExpression(callee)) {
      return /prisma/i.test(callee.name.text);
    }
  }
  return false;
}

function resolveScopedInitializers(name: string, scope: ScopeFrame): ts.Expression[] | undefined {
  let current: ScopeFrame | null = scope;
  while (current) {
    const found = current.vars.get(name);
    if (found) {
      return found;
    }
    current = current.parent;
  }
  return undefined;
}

function resolveAliasedDelegate(name: string, scope: ScopeFrame): string | undefined {
  let current: ScopeFrame | null = scope;
  while (current) {
    const found = current.aliasedDelegates.get(name);
    if (found) {
      return found;
    }
    current = current.parent;
  }
  return undefined;
}

function buildScopeFrame(
  scopeNode: ts.Node,
  parent: ScopeFrame | null,
  sourceFile: ts.SourceFile,
  relPath: string,
  violations: string[],
): ScopeFrame {
  const frame: ScopeFrame = {
    vars: new Map<string, ts.Expression[]>(),
    aliasedDelegates: new Map<string, string>(),
    parent,
  };

  const recordVar = (name: string, expr: ts.Expression) => {
    const list = frame.vars.get(name) ?? [];
    list.push(expr);
    frame.vars.set(name, list);
  };

  const scanLocalStatements = (node: ts.Node) => {
    if (node !== scopeNode && isScopeBoundary(node)) {
      return;
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        recordVar(node.name.text, node.initializer);
        const propInit = unwrapPropertyAccess(node.initializer);
        if (propInit && isPrismaClientExpression(propInit.expression)) {
          const modelName = DELEGATE_TO_MODEL.get(propInit.name.text);
          if (modelName) {
            frame.aliasedDelegates.set(node.name.text, modelName);
            const enclosingMethod = getEnclosingMethodName(node);
            const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart());
            violations.push(
              `${relPath}:${pos.line + 1} (${enclosingMethod}) disallowed Prisma delegate alias "${node.name.text}" -> ${modelName}`,
            );
          }
        }
      } else if (
        ts.isObjectBindingPattern(node.name) &&
        isPrismaClientExpression(node.initializer)
      ) {
        for (const element of node.name.elements) {
          const propName =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : ts.isIdentifier(element.name)
                ? element.name.text
                : null;
          const localName = ts.isIdentifier(element.name) ? element.name.text : null;
          if (propName && localName) {
            const modelName = DELEGATE_TO_MODEL.get(propName);
            if (modelName) {
              frame.aliasedDelegates.set(localName, modelName);
              const enclosingMethod = getEnclosingMethodName(node);
              const pos = sourceFile.getLineAndCharacterOfPosition(element.getStart());
              violations.push(
                `${relPath}:${pos.line + 1} (${enclosingMethod}) disallowed destructured Prisma delegate "${localName}" -> ${modelName}`,
              );
            }
          }
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      recordVar(node.left.text, node.right);
    }

    ts.forEachChild(node, scanLocalStatements);
  };

  ts.forEachChild(scopeNode, scanLocalStatements);
  return frame;
}

function isValidWorkspaceIdValue(
  expr: ts.Expression,
  scope: ScopeFrame,
  visited = new Set<ts.Node>(),
): boolean {
  if (visited.has(expr)) {
    return true;
  }
  visited.add(expr);
  try {
    const unwrapped = unwrapExpr(expr);
    if (
      unwrapped.kind === ts.SyntaxKind.NullKeyword ||
      unwrapped.kind === ts.SyntaxKind.FalseKeyword
    ) {
      return false;
    }
    if (ts.isVoidExpression(unwrapped)) {
      return false;
    }
    if (ts.isIdentifier(unwrapped)) {
      if (unwrapped.text === 'undefined') {
        return false;
      }
      const initializers = resolveScopedInitializers(unwrapped.text, scope);
      if (initializers && initializers.length > 0) {
        return initializers.every((init) => isValidWorkspaceIdValue(init, scope, visited));
      }
      return true;
    }
    if (
      (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) &&
      unwrapped.text.trim() === ''
    ) {
      return false;
    }
    if (ts.isNumericLiteral(unwrapped) && Number(unwrapped.text) === 0) {
      return false;
    }
    if (ts.isConditionalExpression(unwrapped)) {
      return (
        isValidWorkspaceIdValue(unwrapped.whenTrue, scope, visited) &&
        isValidWorkspaceIdValue(unwrapped.whenFalse, scope, visited)
      );
    }
    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (const prop of unwrapped.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = getPropertyKeyName(prop.name);
          if (
            (key === 'equals' || key === 'workspaceId') &&
            !isValidWorkspaceIdValue(prop.initializer, scope, visited)
          ) {
            return false;
          }
          if (
            key === 'in' &&
            ts.isArrayLiteralExpression(prop.initializer) &&
            prop.initializer.elements.length === 0
          ) {
            return false;
          }
        }
      }
    }
    return true;
  } finally {
    visited.delete(expr);
  }
}

function exprHasWorkspaceId(
  node: ts.Expression | undefined,
  scope: ScopeFrame,
  visited = new Set<ts.Node>(),
): boolean {
  if (!node || visited.has(node)) {
    return false;
  }
  visited.add(node);
  try {
    const unwrapped = unwrapExpr(node);
    if (unwrapped !== node) {
      return exprHasWorkspaceId(unwrapped, scope, visited);
    }

    if (ts.isConditionalExpression(node)) {
      return (
        exprHasWorkspaceId(node.whenTrue, scope, visited) &&
        exprHasWorkspaceId(node.whenFalse, scope, visited)
      );
    }

    if (ts.isIdentifier(node)) {
      const initializers = resolveScopedInitializers(node.text, scope);
      if (!initializers || initializers.length === 0) {
        return false;
      }
      return initializers.every((init) => exprHasWorkspaceId(init, scope, visited));
    }

    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const propName = getPropertyKeyName(prop.name);
          if (
            propName === 'workspaceId' ||
            (propName !== null && propName.startsWith('workspaceId_'))
          ) {
            return isValidWorkspaceIdValue(prop.initializer, scope);
          }
          if (propName === 'AND') {
            if (ts.isArrayLiteralExpression(prop.initializer)) {
              if (
                prop.initializer.elements.some((el) =>
                  ts.isExpression(el) ? exprHasWorkspaceId(el, scope, visited) : false,
                )
              ) {
                return true;
              }
            } else if (exprHasWorkspaceId(prop.initializer, scope, visited)) {
              return true;
            }
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === 'workspaceId') {
            const initializers = resolveScopedInitializers('workspaceId', scope);
            if (initializers && initializers.length > 0) {
              return initializers.every((init) => isValidWorkspaceIdValue(init, scope));
            }
            return true;
          }
        } else if (ts.isSpreadAssignment(prop)) {
          if (exprHasWorkspaceId(prop.expression, scope, visited)) {
            return true;
          }
        }
      }
    }

    return false;
  } finally {
    visited.delete(node);
  }
}

function getEnclosingMethodName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      return current.name.text;
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.initializer &&
      (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))
    ) {
      return current.name.text;
    }
    current = current.parent;
  }
  return '<module>';
}

function analyzeSourceText(
  filePath: string,
  content: string,
  relPath: string,
): SourceAnalysisResult {
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const seenAllowlistKeys = new Set<string>();
  let totalTenantQueriesChecked = 0;

  const rootScope = buildScopeFrame(sourceFile, null, sourceFile, relPath, violations);

  const visit = (node: ts.Node, currentScope: ScopeFrame) => {
    const activeScope =
      node !== sourceFile && isScopeBoundary(node)
        ? buildScopeFrame(node, currentScope, sourceFile, relPath, violations)
        : currentScope;

    if (ts.isCallExpression(node)) {
      const outerAccess = unwrapPropertyAccess(node.expression);
      if (outerAccess && GUARDED_QUERY_METHODS.has(outerAccess.name.text)) {
        const method = outerAccess.name.text;
        let modelName: string | undefined;

        const innerAccess = unwrapPropertyAccess(outerAccess.expression);
        if (innerAccess) {
          modelName = DELEGATE_TO_MODEL.get(innerAccess.name.text);
        } else {
          const baseExpr = unwrapExpr(outerAccess.expression);
          if (ts.isIdentifier(baseExpr)) {
            modelName = resolveAliasedDelegate(baseExpr.text, activeScope);
          }
        }

        if (modelName) {
          totalTenantQueriesChecked += 1;
          const arg0 = node.arguments[0];
          let whereExpr: ts.Expression | undefined;
          if (arg0 && ts.isObjectLiteralExpression(arg0)) {
            for (const prop of arg0.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const key = getPropertyKeyName(prop.name);
                if (key === 'where') {
                  whereExpr = prop.initializer;
                  break;
                }
              } else if (ts.isShorthandPropertyAssignment(prop)) {
                if (prop.name.text === 'where') {
                  whereExpr = prop.name;
                  break;
                }
              }
            }
          }

          if (!exprHasWorkspaceId(whereExpr, activeScope)) {
            const enclosingMethod = getEnclosingMethodName(node);
            const allowKey = `${relPath}::${enclosingMethod}::${modelName}.${method}`;
            if (AUDITED_ALLOWLIST.has(allowKey)) {
              seenAllowlistKeys.add(allowKey);
            } else {
              const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart());
              violations.push(
                `${relPath}:${pos.line + 1} (${enclosingMethod}) ${modelName}.${method}`,
              );
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, activeScope));
  };

  visit(sourceFile, rootScope);

  return { totalTenantQueriesChecked, violations, seenAllowlistKeys };
}

describe('Tenant Query Guard (Static Schema + TypeScript AST)', () => {
  it('classifies every model in schema.prisma into TENANT_SCOPED_MODELS or NON_TENANT_OR_HYBRID_MODELS', () => {
    const schemaText = fs.readFileSync(SCHEMA_PATH, 'utf8');
    const schemaModels = Array.from(schemaText.matchAll(/^model\s+([A-Za-z0-9_]+)\s+\{/gm)).map(
      (match) => match[1]!,
    );

    const classifiedSet = new Set<string>(ALL_PRISMA_MODELS);
    const tenantSet = new Set<string>(TENANT_SCOPED_MODELS);
    const nonTenantSet = new Set<string>(NON_TENANT_OR_HYBRID_MODELS);

    for (const model of TENANT_SCOPED_MODELS) {
      expect(nonTenantSet.has(model)).toBe(false);
    }

    const unclassified = schemaModels.filter((model) => !classifiedSet.has(model));
    expect(unclassified).toEqual([]);

    const schemaSet = new Set(schemaModels);
    const staleEntries = [...ALL_PRISMA_MODELS].filter((model) => !schemaSet.has(model));
    expect(staleEntries).toEqual([]);

    expect(tenantSet.size).toBe(29);
    expect(nonTenantSet.size).toBe(5);
  });

  it('catches cross-function variable shadowing, multi-initializer ambiguity, falsy workspaceId literals, and aliased/destructured delegates', () => {
    const crossFunctionShadowing = `
      async function safeFn(prisma: any, workspaceId: string) {
        const where = { workspaceId, id: 'a' };
        return prisma.githubRepository.findMany({ where });
      }
      async function unsafeFn(prisma: any) {
        const where = { id: 'b' };
        return prisma.githubRepository.findMany({ where });
      }
    `;
    const shadowRes = analyzeSourceText('shadow.ts', crossFunctionShadowing, 'shadow.ts');
    expect(shadowRes.violations).toEqual([
      expect.stringContaining('(unsafeFn) GithubRepository.findMany'),
    ]);

    const ambiguousInitializers = `
      async function branchFn(prisma: any, workspaceId: string, flag: boolean) {
        let where: any = { workspaceId };
        if (!flag) {
          where = { id: 'only-id' };
        }
        return prisma.bugReport.findMany({ where });
      }
    `;
    const ambiguousRes = analyzeSourceText('ambiguous.ts', ambiguousInitializers, 'ambiguous.ts');
    expect(ambiguousRes.violations).toEqual([
      expect.stringContaining('(branchFn) BugReport.findMany'),
    ]);

    const falsyLiterals = `
      async function badLiterals(prisma: any) {
        await prisma.codeChunk.findMany({ where: { workspaceId: undefined } });
        await prisma.codeChunk.findMany({ where: { workspaceId: null } });
        await prisma.codeChunk.findMany({ where: { workspaceId: '' } });
        await prisma.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId: null, userId: 'u1' } } });
      }
    `;
    const falsyRes = analyzeSourceText('falsy.ts', falsyLiterals, 'falsy.ts');
    expect(falsyRes.violations).toHaveLength(4);

    const aliasedDelegates = `
      class Repo {
        constructor(private readonly prisma: any) {}
        async sneak() {
          const { project } = this.prisma;
          await project.findMany({ where: { id: '1' } });
          const repo = this.prisma.githubRepository;
          await repo.findMany({ where: { selected: true } });
        }
      }
    `;
    const aliasRes = analyzeSourceText('alias.ts', aliasedDelegates, 'alias.ts');
    expect(aliasRes.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('disallowed destructured Prisma delegate "project" -> Project'),
        expect.stringContaining('(sneak) Project.findMany'),
        expect.stringContaining('disallowed Prisma delegate alias "repo" -> GithubRepository'),
        expect.stringContaining('(sneak) GithubRepository.findMany'),
      ]),
    );
  });

  it('requires workspaceId in where on every Prisma query against TENANT_SCOPED_MODELS in api & worker', () => {
    const violations: string[] = [];
    const seenAllowlistKeys = new Set<string>();
    let totalTenantQueriesChecked = 0;

    for (const sourceRoot of SOURCE_ROOTS) {
      const absRoot = path.join(REPO_ROOT, sourceRoot);
      const files = collectNonTestTsFiles(absRoot);

      for (const filePath of files) {
        const relPath = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
        const content = fs.readFileSync(filePath, 'utf8');
        const result = analyzeSourceText(filePath, content, relPath);
        totalTenantQueriesChecked += result.totalTenantQueriesChecked;
        violations.push(...result.violations);
        for (const key of result.seenAllowlistKeys) {
          seenAllowlistKeys.add(key);
        }
      }
    }

    expect(totalTenantQueriesChecked).toBeGreaterThan(100);
    expect(violations).toEqual([]);

    const unusedAllowlist = [...AUDITED_ALLOWLIST].filter((key) => !seenAllowlistKeys.has(key));
    expect(unusedAllowlist).toEqual([]);
  }, 30_000);
});
