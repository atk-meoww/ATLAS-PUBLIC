import { posix as pathPosix } from 'node:path';

export interface StructuralMetadata {
  symbols: string[];
  imports: string[];
  references: string[];
}

type SupportedLanguage = 'ts-js' | 'python' | 'go';

const MAX_EXTRACTED_ITEMS = 200;

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const COMMON_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'break',
  'continue',
  'return',
  'throw',
  'try',
  'catch',
  'finally',
  'new',
  'delete',
  'typeof',
  'instanceof',
  'void',
  'await',
  'async',
  'yield',
  'import',
  'export',
  'from',
  'default',
  'as',
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'const',
  'let',
  'var',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'extends',
  'implements',
  'def',
  'pass',
  'raise',
  'with',
  'lambda',
  'elif',
  'in',
  'is',
  'not',
  'and',
  'or',
  'fn',
  'pub',
  'struct',
  'trait',
  'impl',
  'mod',
  'use',
  'crate',
  'self',
  'super',
  'match',
  'loop',
  'mut',
  'ref',
  'where',
  'func',
  'package',
  'go',
  'defer',
  'select',
  'chan',
  'map',
  'make',
  'len',
  'cap',
  'append',
  'copy',
  'close',
  'panic',
  'recover',
  'print',
  'println',
  'true',
  'false',
  'null',
  'undefined',
  'None',
  'True',
  'False',
  'Some',
  'Ok',
  'Err',
  'string',
  'number',
  'boolean',
  'unknown',
  'never',
  'any',
  'object',
  'Promise',
  'Array',
  'Record',
  'Set',
  'Map',
  'Error',
  'console',
  'Math',
  'JSON',
  'Object',
  'String',
  'Number',
  'Boolean',
  'Date',
]);

function detectStructuralLanguage(filePath: string): SupportedLanguage | null {
  const ext = pathPosix.extname(filePath.toLowerCase());
  if (TS_JS_EXTENSIONS.has(ext)) {
    return 'ts-js';
  }
  if (ext === '.py') {
    return 'python';
  }
  if (ext === '.go') {
    return 'go';
  }
  return null;
}

function addUnique(target: Set<string>, value: string | undefined): void {
  if (!value) {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || target.size >= MAX_EXTRACTED_ITEMS) {
    return;
  }
  target.add(trimmed);
}

function stripLineAndBlockComments(content: string, language: SupportedLanguage): string {
  if (language === 'python') {
    return content
      .replace(/#[^\n]*/g, ' ')
      .replace(/"""[\s\S]*?"""/g, ' ')
      .replace(/'''[\s\S]*?'''/g, ' ')
      .replace(/"(?:\\.|[^"\\\n])*"/g, ' ')
      .replace(/'(?:\\.|[^'\\\n])*'/g, ' ');
  }

  return content
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/"(?:\\.|[^"\\\n])*"/g, ' ')
    .replace(/'(?:\\.|[^'\\\n])*'/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
}

function extractTsJs(content: string): StructuralMetadata {
  const symbols = new Set<string>();
  const imports = new Set<string>();
  const references = new Set<string>();

  const staticImportPattern =
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of content.matchAll(staticImportPattern)) {
    addUnique(imports, match[1]);
  }
  const dynamicImportPattern = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of content.matchAll(dynamicImportPattern)) {
    addUnique(imports, match[1]);
  }

  const cleaned = stripLineAndBlockComments(content, 'ts-js');

  const symbolPatterns = [
    /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^=>\n]+>)?\s*=/g,
    /\b(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g,
  ];
  for (const pattern of symbolPatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      addUnique(symbols, match[1]);
    }
  }

  const referencePatterns = [
    /\bnew\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b(?:extends|implements)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g,
    /\b([A-Z][A-Za-z0-9_$]{2,})\b/g,
  ];
  for (const pattern of referencePatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      const candidate = match[1];
      if (candidate && !COMMON_KEYWORDS.has(candidate) && !symbols.has(candidate)) {
        addUnique(references, candidate);
      }
    }
  }

  return {
    symbols: [...symbols],
    imports: [...imports],
    references: [...references],
  };
}

function extractPython(content: string): StructuralMetadata {
  const symbols = new Set<string>();
  const imports = new Set<string>();
  const references = new Set<string>();

  const fromImportPattern = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/gm;
  for (const match of content.matchAll(fromImportPattern)) {
    addUnique(imports, match[1]);
  }
  const directImportPattern = /^\s*import\s+([A-Za-z0-9_.,\s]+)$/gm;
  for (const match of content.matchAll(directImportPattern)) {
    const rawList = match[1] ?? '';
    for (const part of rawList.split(',')) {
      const moduleName = part.trim().split(/\s+as\s+/)[0];
      addUnique(imports, moduleName);
    }
  }

  const cleaned = stripLineAndBlockComments(content, 'python');

  const symbolPatterns = [
    /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm,
    /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm,
  ];
  for (const pattern of symbolPatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      addUnique(symbols, match[1]);
    }
  }

  const referencePatterns = [/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g, /\b([A-Z][A-Za-z0-9_]{2,})\b/g];
  for (const pattern of referencePatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      const candidate = match[1];
      if (candidate && !COMMON_KEYWORDS.has(candidate) && !symbols.has(candidate)) {
        addUnique(references, candidate);
      }
    }
  }

  return {
    symbols: [...symbols],
    imports: [...imports],
    references: [...references],
  };
}

function extractGo(content: string): StructuralMetadata {
  const symbols = new Set<string>();
  const imports = new Set<string>();
  const references = new Set<string>();

  const singleImportPattern = /^\s*import\s+(?:[A-Za-z_.][A-Za-z0-9_]*\s+)?"([^"]+)"/gm;
  for (const match of content.matchAll(singleImportPattern)) {
    addUnique(imports, match[1]);
  }
  const blockImportPattern = /^\s*import\s*\(([\s\S]*?)\)/gm;
  for (const block of content.matchAll(blockImportPattern)) {
    const body = block[1] ?? '';
    for (const lineMatch of body.matchAll(/"([^"]+)"/g)) {
      addUnique(imports, lineMatch[1]);
    }
  }

  const cleaned = stripLineAndBlockComments(content, 'go');

  const symbolPatterns = [
    /\bfunc\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g,
    /\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface|[A-Za-z_[*])/g,
  ];
  for (const pattern of symbolPatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      addUnique(symbols, match[1]);
    }
  }

  const referencePatterns = [
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g,
    /\b([A-Za-z_][A-Za-z0-9_]*)\.[A-Z][A-Za-z0-9_]*/g,
    /\b([A-Z][A-Za-z0-9_]{2,})\b/g,
  ];
  for (const pattern of referencePatterns) {
    for (const match of cleaned.matchAll(pattern)) {
      const candidate = match[1];
      if (candidate && !COMMON_KEYWORDS.has(candidate) && !symbols.has(candidate)) {
        addUnique(references, candidate);
      }
    }
  }

  return {
    symbols: [...symbols],
    imports: [...imports],
    references: [...references],
  };
}

/**
 * Extracts deterministic symbols, imports, and identifier references for TS/JS, Python, and Go files.
 */
export function extractStructuralMetadata(filePath: string, content: string): StructuralMetadata {
  if (!content || content.trim().length === 0) {
    return { symbols: [], imports: [], references: [] };
  }

  const language = detectStructuralLanguage(filePath);
  switch (language) {
    case 'ts-js':
      return extractTsJs(content);
    case 'python':
      return extractPython(content);
    case 'go':
      return extractGo(content);
    default:
      return { symbols: [], imports: [], references: [] };
  }
}
