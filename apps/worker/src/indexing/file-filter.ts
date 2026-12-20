import { posix as pathPosix } from 'node:path';
import type { QueueLimitsConfig } from '@atlas/shared-types';

const EXCLUDED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  'target',
  'vendor',
]);

const SECRET_FILENAMES = new Set(['.npmrc', '.pypirc', '.netrc', '.htpasswd']);

const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore']);

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
  'pipfile.lock',
  'go.sum',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tiff',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.dat',
  '.class',
  '.jar',
  '.war',
  '.ear',
  '.pyc',
  '.pyo',
  '.o',
  '.a',
  '.lib',
  '.obj',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.mp3',
  '.mp4',
  '.wav',
  '.avi',
  '.mov',
  '.mkv',
  '.webm',
  '.sqlite',
  '.db',
  '.skill',
]);

export interface FileExclusionResult {
  excluded: boolean;
  reason?: string;
}

export interface FileBudgetConfig {
  maxFileSizeBytes: number;
  maxFilesPerJob: number;
  maxTotalBytesPerJob: number;
}

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

/**
 * Checks whether raw file bytes contain null bytes indicating binary content.
 */
export function containsBinaryNullBytes(buffer: Buffer): boolean {
  return buffer.includes(0);
}

/**
 * Deterministic path-level exclusion filter for repository indexing.
 */
export function isPathExcluded(rawPath: string): FileExclusionResult {
  const normalized = normalizeRepoPath(rawPath);
  if (!normalized || normalized.endsWith('/')) {
    return { excluded: true, reason: 'empty_or_directory_path' };
  }

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '..')) {
    return { excluded: true, reason: 'path_traversal' };
  }

  for (const segment of segments.slice(0, -1)) {
    const lowerSegment = segment.toLowerCase();
    if (EXCLUDED_DIR_SEGMENTS.has(lowerSegment)) {
      return { excluded: true, reason: `excluded_directory:${lowerSegment}` };
    }
  }

  const basename = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!basename) {
    return { excluded: true, reason: 'empty_basename' };
  }

  if (EXCLUDED_DIR_SEGMENTS.has(basename)) {
    return { excluded: true, reason: `excluded_directory:${basename}` };
  }

  if (basename.startsWith('.env')) {
    return { excluded: true, reason: 'secret_file:dotenv' };
  }
  if (SECRET_FILENAMES.has(basename)) {
    return { excluded: true, reason: `secret_file:${basename}` };
  }
  if (basename.startsWith('id_rsa') || basename.startsWith('id_ed25519')) {
    return { excluded: true, reason: 'secret_file:ssh_key' };
  }
  const ext = pathPosix.extname(basename);
  if (SECRET_EXTENSIONS.has(ext)) {
    return { excluded: true, reason: `secret_file:${ext}` };
  }

  if (LOCKFILE_NAMES.has(basename)) {
    return { excluded: true, reason: `lockfile:${basename}` };
  }
  if (
    basename.endsWith('.min.js') ||
    basename.endsWith('.min.css') ||
    basename.endsWith('.map') ||
    basename.endsWith('.tsbuildinfo')
  ) {
    return { excluded: true, reason: 'minified_or_sourcemap' };
  }

  if (BINARY_EXTENSIONS.has(ext)) {
    return { excluded: true, reason: `binary_extension:${ext}` };
  }

  return { excluded: false };
}

/**
 * Evaluates path, byte size, and optional binary buffer against indexing exclusion rules.
 */
export function evaluateFileCandidate(
  candidate: { filePath: string; byteSize?: number; buffer?: Buffer },
  limits: Pick<QueueLimitsConfig, 'maxFileSizeBytes'>,
): FileExclusionResult {
  const pathCheck = isPathExcluded(candidate.filePath);
  if (pathCheck.excluded) {
    return pathCheck;
  }

  const effectiveSize = candidate.buffer?.byteLength ?? candidate.byteSize;
  if (effectiveSize !== undefined && effectiveSize > limits.maxFileSizeBytes) {
    return { excluded: true, reason: 'exceeds_max_file_size_bytes' };
  }

  if (candidate.buffer && containsBinaryNullBytes(candidate.buffer)) {
    return { excluded: true, reason: 'binary_null_bytes' };
  }

  return { excluded: false };
}

/**
 * Tracks per-job file count and byte budgets deterministically.
 */
export class IndexBudgetTracker {
  filesProcessed = 0;
  filesSkipped = 0;
  bytesProcessed = 0;

  constructor(private readonly limits: FileBudgetConfig) {}

  canAccept(byteSize = 0): { allowed: boolean; reason?: string } {
    if (this.filesProcessed >= this.limits.maxFilesPerJob) {
      return { allowed: false, reason: 'max_files_per_job_reached' };
    }
    if (byteSize > this.limits.maxFileSizeBytes) {
      return { allowed: false, reason: 'exceeds_max_file_size_bytes' };
    }
    if (this.bytesProcessed + byteSize > this.limits.maxTotalBytesPerJob) {
      return { allowed: false, reason: 'max_total_bytes_per_job_reached' };
    }
    return { allowed: true };
  }

  recordProcessed(byteSize: number): void {
    this.filesProcessed += 1;
    this.bytesProcessed += Math.max(0, byteSize);
  }

  recordSkipped(count = 1): void {
    this.filesSkipped += count;
  }
}
