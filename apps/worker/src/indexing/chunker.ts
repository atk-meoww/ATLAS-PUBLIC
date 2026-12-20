import { createHash } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import { extractStructuralMetadata, redactSensitiveContent } from '@atlas/ai-sdk';

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.rb': 'ruby',
  '.php': 'php',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.hpp': 'cpp',
  '.sql': 'sql',
  '.prisma': 'prisma',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.sh': 'shell',
  '.bash': 'shell',
  '.ps1': 'powershell',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
};

export interface ChunkedCodeSegment {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  content: string;
  contentHash: string;
  symbols: string[];
  imports: string[];
  references: string[];
  indexVersion: string;
  embeddingModel?: string | null;
  embeddingDimension?: number | null;
  embedding?: number[] | null;
}

export interface ChunkedCodeFileResult {
  contentHash: string;
  language: string | null;
  byteSize: number;
  lineCount: number;
  chunks: ChunkedCodeSegment[];
}

export interface ChunkCodeFileParams {
  filePath: string;
  rawContent: string;
  indexVersion: string;
  maxLinesPerChunk?: number;
  overlapLines?: number;
  maxCharsPerChunk?: number;
}

/**
 * Normalizes line endings to LF for deterministic hashing and line-range chunking.
 */
export function normalizeLineEndings(input: string): string {
  return input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Computes SHA-256 hex digest of normalized content.
 */
export function computeContentHash(content: string): string {
  return createHash('sha256').update(normalizeLineEndings(content), 'utf8').digest('hex');
}

/**
 * Scrubs credentials, PEM private keys, API keys, JWTs, URL passwords, and env-style secrets from code text.
 */
export function redactCodeContent(input: string): string {
  return redactSensitiveContent(input);
}

/**
 * Infers language identifier from a repository file path.
 */
export function detectLanguage(filePath: string): string | null {
  const ext = pathPosix.extname(filePath.toLowerCase());
  return EXTENSION_LANGUAGE_MAP[ext] ?? null;
}

/**
 * Deterministically chunks normalized source code into bounded, overlapping line ranges with secret redaction.
 */
export function chunkCodeFile(params: ChunkCodeFileParams): ChunkedCodeFileResult {
  const normalizedRaw = normalizeLineEndings(params.rawContent);
  const contentHash = computeContentHash(normalizedRaw);
  const byteSize = Buffer.byteLength(normalizedRaw, 'utf8');
  const language = detectLanguage(params.filePath);

  if (normalizedRaw.trim().length === 0) {
    return {
      contentHash,
      language,
      byteSize,
      lineCount: normalizedRaw.length === 0 ? 0 : normalizedRaw.split('\n').length,
      chunks: [],
    };
  }

  const redactedFull = redactCodeContent(normalizedRaw);
  const lines = redactedFull.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const lineCount = lines.length;
  const maxLinesPerChunk = Math.max(1, params.maxLinesPerChunk ?? 120);
  const overlapLines = Math.max(0, Math.min(maxLinesPerChunk - 1, params.overlapLines ?? 20));
  const maxCharsPerChunk = Math.max(500, params.maxCharsPerChunk ?? 8_000);

  const chunks: ChunkedCodeSegment[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    let endExclusive = cursor;
    let charCount = 0;

    while (endExclusive < lines.length && endExclusive - cursor < maxLinesPerChunk) {
      const line = lines[endExclusive] ?? '';
      const nextCharCount = charCount + line.length + (endExclusive > cursor ? 1 : 0);
      if (endExclusive > cursor && nextCharCount > maxCharsPerChunk) {
        break;
      }
      charCount = nextCharCount;
      endExclusive += 1;
    }

    if (endExclusive === cursor) {
      endExclusive = cursor + 1;
    }

    const slice = lines.slice(cursor, endExclusive).join('\n');
    const safeChunkContent = redactCodeContent(slice);
    const metadata = extractStructuralMetadata(params.filePath, safeChunkContent);
    const startLine = cursor + 1;
    const endLine = endExclusive;

    chunks.push({
      chunkIndex: chunks.length,
      startLine,
      endLine,
      content: safeChunkContent,
      contentHash: computeContentHash(safeChunkContent),
      symbols: metadata.symbols,
      imports: metadata.imports,
      references: metadata.references,
      indexVersion: params.indexVersion,
    });

    if (endExclusive >= lines.length) {
      break;
    }

    const nextCursor = endExclusive - overlapLines;
    cursor = nextCursor > cursor ? nextCursor : endExclusive;
  }

  return {
    contentHash,
    language,
    byteSize,
    lineCount,
    chunks,
  };
}
