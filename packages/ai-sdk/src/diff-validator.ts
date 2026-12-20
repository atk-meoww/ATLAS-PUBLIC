import {
  hasDisallowedControlChar,
  validateRelativeRepoPath,
  type RelativeRepoPathValidationResult,
} from '@atlas/contracts';
import { REDACTED } from '@atlas/logger';
import { redactSensitiveContent } from './redaction';

export { validateRelativeRepoPath, type RelativeRepoPathValidationResult };

export interface UnifiedDiffValidResult {
  valid: true;
  affectedFiles: string[];
  normalizedDiff: string;
}

export interface UnifiedDiffInvalidResult {
  valid: false;
  reason: string;
}

export type UnifiedDiffValidationResult = UnifiedDiffValidResult | UnifiedDiffInvalidResult;

export class InvalidUnifiedDiffError extends Error {
  constructor(reason: string) {
    super(`Invalid unified diff: ${reason}`);
    this.name = 'InvalidUnifiedDiffError';
  }
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const GIT_EXTENDED_HEADER_PREFIXES = ['similarity index ', 'dissimilarity index '];
const GIT_INDEX_HEADER_PATTERN = /^index\s+[0-9a-f]+\.\.[0-9a-f]+(?:\s+([0-7]{6}))?$/i;
const GIT_INDEX_WITH_TRAILING_PATTERN = /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+(.+)$/i;
const GIT_MODE_HEADER_PREFIXES = ['old mode ', 'new mode ', 'new file mode ', 'deleted file mode '];
const GIT_MODE_HEADER_PATTERN =
  /^(?:old mode|new mode|new file mode|deleted file mode)\s+([0-7]{6})$/;
const ALLOWED_GIT_FILE_MODES = new Set(['100644', '100755']);
const GIT_PATH_HEADER_PREFIXES = ['rename from ', 'rename to ', 'copy from ', 'copy to '];

const PEM_BEGIN_LINE_PATTERN = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*)-----/;
const PEM_END_LINE_PATTERN = /-----END ([A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*)-----/;
const PGP_BEGIN_LINE_PATTERN = /-----BEGIN PGP PRIVATE KEY BLOCK-----/;
const PGP_END_LINE_PATTERN = /-----END PGP PRIVATE KEY BLOCK-----/;

type ParsedHeaderTarget =
  | { ok: true; isDevNull: true }
  | { ok: true; isDevNull: false; path: string }
  | { ok: false; reason: string };

function unquotePath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1);
  }
  return raw;
}

function validateAndNormalizeDiffPath(
  rawSegment: string,
  expectedPrefix?: 'a/' | 'b/',
  allowDevNull = false,
): ParsedHeaderTarget {
  const withoutTimestamp = (rawSegment.split('\t')[0] ?? '').trimEnd();
  const candidate = unquotePath(withoutTimestamp).trim();

  if (!candidate) {
    return { ok: false, reason: 'Diff file header is missing a file path' };
  }

  if (candidate.includes('\0') || hasDisallowedControlChar(candidate, false)) {
    return { ok: false, reason: 'Diff file path contains null byte or control characters' };
  }

  if (candidate === '/dev/null') {
    if (!allowDevNull) {
      return { ok: false, reason: '/dev/null is not permitted in this diff header' };
    }
    return { ok: true, isDevNull: true };
  }

  const slashNormalized = candidate.replace(/\\/g, '/');
  let pathToValidate = candidate;
  if (expectedPrefix && slashNormalized.startsWith(expectedPrefix)) {
    pathToValidate = slashNormalized.slice(expectedPrefix.length);
  }

  const validation = validateRelativeRepoPath(pathToValidate);
  if (!validation.valid) {
    return { ok: false, reason: validation.reason };
  }

  return { ok: true, isDevNull: false, path: validation.normalizedPath };
}

function parseDiffGitLine(
  line: string,
): { ok: true; line: string } | { ok: false; reason: string } {
  const rest = line.slice('diff --git '.length).trim();
  const match = /^("a\/[^"]+"|a\/\S+)\s+("b\/[^"]+"|b\/\S+)$/.exec(rest);
  if (!match?.[1] || !match[2]) {
    return { ok: false, reason: `Malformed 'diff --git' header: ${line}` };
  }

  const left = validateAndNormalizeDiffPath(match[1], 'a/', false);
  if (!left.ok) {
    return left;
  }
  const right = validateAndNormalizeDiffPath(match[2], 'b/', false);
  if (!right.ok) {
    return right;
  }

  if (left.isDevNull || right.isDevNull) {
    return { ok: false, reason: '/dev/null is not permitted in diff --git header' };
  }

  return { ok: true, line: `diff --git a/${left.path} b/${right.path}` };
}

/**
 * Validates that an AI-generated or user-supplied unified diff is syntactically sound and
 * touches only safe relative repository paths (blocking traversal, absolute/UNC/drive paths, and `.git`).
 */
export function validateUnifiedDiff(unifiedDiff: string): UnifiedDiffValidationResult {
  if (typeof unifiedDiff !== 'string' || unifiedDiff.trim().length === 0) {
    return { valid: false, reason: 'Unified diff must be a non-empty string' };
  }

  if (unifiedDiff.includes('\0') || hasDisallowedControlChar(unifiedDiff, true)) {
    return { valid: false, reason: 'Unified diff contains null byte or control characters' };
  }

  const rawLines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');
  for (const line of rawLines) {
    if (line.includes('\r')) {
      return {
        valid: false,
        reason: 'Unified diff contains unexpected carriage return characters',
      };
    }
  }

  let startIdx = 0;
  let endIdx = rawLines.length - 1;
  while (startIdx <= endIdx && rawLines[startIdx] === '') {
    startIdx += 1;
  }
  while (endIdx >= startIdx && rawLines[endIdx] === '') {
    endIdx -= 1;
  }

  if (startIdx > endIdx) {
    return { valid: false, reason: 'Unified diff must be non-empty' };
  }

  const lines = rawLines.slice(startIdx, endIdx + 1);
  const normalizedLines: string[] = [];
  const affectedFileSet = new Set<string>();

  let i = 0;
  let totalFileSections = 0;
  let totalHunks = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line === '') {
      i += 1;
      continue;
    }

    if (line.startsWith('diff --git ')) {
      const parsedGitLine = parseDiffGitLine(line);
      if (!parsedGitLine.ok) {
        return { valid: false, reason: parsedGitLine.reason };
      }
      normalizedLines.push(parsedGitLine.line);
      i += 1;

      while (i < lines.length) {
        const metaLine = lines[i] ?? '';
        if (GIT_MODE_HEADER_PREFIXES.some((prefix) => metaLine.startsWith(prefix))) {
          const modeMatch = GIT_MODE_HEADER_PATTERN.exec(metaLine);
          if (!modeMatch?.[1]) {
            const rawMode = metaLine
              .replace(/^(?:old mode|new mode|new file mode|deleted file mode)\s*/, '')
              .trim();
            return {
              valid: false,
              reason: `Unsupported git file mode "${rawMode}" (only regular file modes 100644 and 100755 are permitted).`,
            };
          }
          const mode = modeMatch[1];
          if (!ALLOWED_GIT_FILE_MODES.has(mode)) {
            return {
              valid: false,
              reason: `Unsupported git file mode "${mode}" (only regular file modes 100644 and 100755 are permitted).`,
            };
          }
          normalizedLines.push(metaLine);
          i += 1;
          continue;
        }
        if (metaLine.startsWith('index ')) {
          const indexMatch = GIT_INDEX_HEADER_PATTERN.exec(metaLine);
          if (!indexMatch) {
            const trailingMatch = GIT_INDEX_WITH_TRAILING_PATTERN.exec(metaLine);
            if (trailingMatch?.[1]) {
              return {
                valid: false,
                reason: `Unsupported git file mode "${trailingMatch[1].trim()}" (only regular file modes 100644 and 100755 are permitted).`,
              };
            }
            return {
              valid: false,
              reason: `Malformed 'index' header: ${metaLine}`,
            };
          }
          const indexMode = indexMatch[1];
          if (indexMode !== undefined && !ALLOWED_GIT_FILE_MODES.has(indexMode)) {
            return {
              valid: false,
              reason: `Unsupported git file mode "${indexMode}" (only regular file modes 100644 and 100755 are permitted).`,
            };
          }
          normalizedLines.push(metaLine);
          i += 1;
          continue;
        }
        if (GIT_EXTENDED_HEADER_PREFIXES.some((prefix) => metaLine.startsWith(prefix))) {
          normalizedLines.push(metaLine);
          i += 1;
          continue;
        }
        const pathPrefix = GIT_PATH_HEADER_PREFIXES.find((prefix) => metaLine.startsWith(prefix));
        if (pathPrefix) {
          const parsedMetaPath = validateAndNormalizeDiffPath(
            metaLine.slice(pathPrefix.length),
            undefined,
            false,
          );
          if (!parsedMetaPath.ok) {
            return { valid: false, reason: parsedMetaPath.reason };
          }
          if (!parsedMetaPath.isDevNull) {
            normalizedLines.push(`${pathPrefix}${parsedMetaPath.path}`);
          }
          i += 1;
          continue;
        }
        break;
      }
    }

    const oldHeaderLine = lines[i];
    if (!oldHeaderLine || !oldHeaderLine.startsWith('--- ')) {
      return {
        valid: false,
        reason: `Expected '--- ' file header at line ${i + 1}`,
      };
    }

    const newHeaderLine = lines[i + 1];
    if (!newHeaderLine || !newHeaderLine.startsWith('+++ ')) {
      return {
        valid: false,
        reason: `Expected '+++ ' file header following '--- ' at line ${i + 2}`,
      };
    }

    const oldTarget = validateAndNormalizeDiffPath(oldHeaderLine.slice(4), 'a/', true);
    if (!oldTarget.ok) {
      return { valid: false, reason: oldTarget.reason };
    }

    const newTarget = validateAndNormalizeDiffPath(newHeaderLine.slice(4), 'b/', true);
    if (!newTarget.ok) {
      return { valid: false, reason: newTarget.reason };
    }

    if (oldTarget.isDevNull && newTarget.isDevNull) {
      return {
        valid: false,
        reason: 'Both old (---) and new (+++) headers cannot be /dev/null',
      };
    }

    normalizedLines.push(oldTarget.isDevNull ? '--- /dev/null' : `--- a/${oldTarget.path}`);
    normalizedLines.push(newTarget.isDevNull ? '+++ /dev/null' : `+++ b/${newTarget.path}`);

    if (!oldTarget.isDevNull) {
      affectedFileSet.add(oldTarget.path);
    }
    if (!newTarget.isDevNull) {
      affectedFileSet.add(newTarget.path);
    }

    totalFileSections += 1;
    i += 2;

    let fileHunkCount = 0;
    while (i < lines.length) {
      const hunkLine = lines[i] ?? '';
      if (hunkLine === '') {
        i += 1;
        continue;
      }
      if (hunkLine.startsWith('diff --git ')) {
        break;
      }
      if (hunkLine.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
        break;
      }

      const hunkMatch = HUNK_HEADER_PATTERN.exec(hunkLine);
      if (!hunkMatch?.[1] || !hunkMatch[3]) {
        return {
          valid: false,
          reason: `Expected '@@ -start,count +start,count @@' hunk header at line ${i + 1}`,
        };
      }

      let remainingOld = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      let remainingNew = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      if (remainingOld === 0 && remainingNew === 0) {
        return {
          valid: false,
          reason: `Hunk header at line ${i + 1} has zero old and new line counts`,
        };
      }

      normalizedLines.push(hunkLine);
      fileHunkCount += 1;
      totalHunks += 1;
      i += 1;

      let hunkBodyLines = 0;
      while (i < lines.length && (remainingOld > 0 || remainingNew > 0)) {
        const bodyLine = lines[i] ?? '';
        if (bodyLine.startsWith(' ')) {
          if (remainingOld <= 0 || remainingNew <= 0) {
            return {
              valid: false,
              reason: `Unexpected context line exceeding hunk bounds at line ${i + 1}`,
            };
          }
          remainingOld -= 1;
          remainingNew -= 1;
          normalizedLines.push(bodyLine);
          hunkBodyLines += 1;
          i += 1;
        } else if (bodyLine === '') {
          if (remainingOld > 0 && remainingNew > 0) {
            remainingOld -= 1;
            remainingNew -= 1;
            normalizedLines.push(' ');
            hunkBodyLines += 1;
            i += 1;
          } else {
            break;
          }
        } else if (bodyLine.startsWith('-')) {
          if (remainingOld <= 0) {
            return {
              valid: false,
              reason: `Unexpected deletion line exceeding hunk bounds at line ${i + 1}`,
            };
          }
          remainingOld -= 1;
          normalizedLines.push(bodyLine);
          hunkBodyLines += 1;
          i += 1;
        } else if (bodyLine.startsWith('+')) {
          if (remainingNew <= 0) {
            return {
              valid: false,
              reason: `Unexpected addition line exceeding hunk bounds at line ${i + 1}`,
            };
          }
          remainingNew -= 1;
          normalizedLines.push(bodyLine);
          hunkBodyLines += 1;
          i += 1;
        } else if (bodyLine === '\\ No newline at end of file') {
          normalizedLines.push(bodyLine);
          i += 1;
        } else {
          return {
            valid: false,
            reason: `Invalid hunk body line at line ${i + 1}`,
          };
        }
      }

      if (hunkBodyLines === 0 || remainingOld !== 0 || remainingNew !== 0) {
        return {
          valid: false,
          reason: `Hunk ending near line ${i} does not match declared @@ line counts`,
        };
      }

      if (i < lines.length && lines[i] === '\\ No newline at end of file') {
        normalizedLines.push('\\ No newline at end of file');
        i += 1;
      }
    }

    if (fileHunkCount === 0) {
      return {
        valid: false,
        reason: 'Each file diff header pair must include at least one @@ hunk header',
      };
    }
  }

  if (totalFileSections === 0 || totalHunks === 0 || affectedFileSet.size === 0) {
    return {
      valid: false,
      reason: 'Unified diff must contain at least one file header pair and one @@ hunk',
    };
  }

  return {
    valid: true,
    affectedFiles: Array.from(affectedFileSet),
    normalizedDiff: normalizedLines.join('\n'),
  };
}

/**
 * Validates a unified diff and throws `InvalidUnifiedDiffError` if any safety or format check fails.
 */
export function assertValidUnifiedDiff(unifiedDiff: string): {
  affectedFiles: string[];
  normalizedDiff: string;
} {
  const result = validateUnifiedDiff(unifiedDiff);
  if (!result.valid) {
    throw new InvalidUnifiedDiffError(result.reason);
  }
  return {
    affectedFiles: result.affectedFiles,
    normalizedDiff: result.normalizedDiff,
  };
}

function redactHunkLines(hunkLines: readonly string[]): string[] {
  const output: string[] = new Array<string>(hunkLines.length);
  let idx = 0;

  while (idx < hunkLines.length) {
    const line = hunkLines[idx] ?? '';
    if (line === '\\ No newline at end of file') {
      output[idx] = line;
      idx += 1;
      continue;
    }

    const prefix = line[0] ?? ' ';
    const body = line.slice(1);

    const pemBegin = PEM_BEGIN_LINE_PATTERN.exec(body);
    const pgpBegin = PGP_BEGIN_LINE_PATTERN.exec(body);
    const isMultiLinePemStart =
      pemBegin !== null &&
      !PEM_END_LINE_PATTERN.test(body.slice(pemBegin.index + pemBegin[0].length));
    const isMultiLinePgpStart =
      pgpBegin !== null &&
      !PGP_END_LINE_PATTERN.test(body.slice(pgpBegin.index + pgpBegin[0].length));

    if (isMultiLinePemStart || isMultiLinePgpStart) {
      const endPattern = isMultiLinePemStart ? PEM_END_LINE_PATTERN : PGP_END_LINE_PATTERN;
      let endIdx = -1;
      for (let probe = idx + 1; probe < hunkLines.length; probe += 1) {
        const probeLine = hunkLines[probe] ?? '';
        if (probeLine === '\\ No newline at end of file' || probeLine[0] !== prefix) {
          break;
        }
        if (endPattern.test(probeLine.slice(1))) {
          endIdx = probe;
          break;
        }
      }

      if (endIdx !== -1) {
        for (let spanIdx = idx; spanIdx <= endIdx; spanIdx += 1) {
          output[spanIdx] = `${prefix}${REDACTED}`;
        }
        idx = endIdx + 1;
        continue;
      }
    }

    const redactedBody = redactSensitiveContent(body).replace(/[\r\n]+/g, ' ');
    output[idx] = `${prefix}${redactedBody}`;
    idx += 1;
  }

  return output;
}

/**
 * Validates a unified diff and redacts secrets line-by-line inside hunk bodies without
 * altering diff headers, prefixes, or declared hunk line counts.
 */
export function redactUnifiedDiffSafely(unifiedDiff: string): UnifiedDiffValidationResult {
  const initialValidation = validateUnifiedDiff(unifiedDiff);
  if (!initialValidation.valid) {
    return initialValidation;
  }

  const lines = initialValidation.normalizedDiff.split('\n');
  const redactedLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
    if (!hunkMatch?.[1] || !hunkMatch[3]) {
      redactedLines.push(line);
      i += 1;
      continue;
    }

    let remainingOld = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
    let remainingNew = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
    redactedLines.push(line);
    i += 1;

    const hunkBody: string[] = [];
    while (i < lines.length && (remainingOld > 0 || remainingNew > 0)) {
      const bodyLine = lines[i] ?? '';
      if (bodyLine === '\\ No newline at end of file') {
        hunkBody.push(bodyLine);
        i += 1;
        continue;
      }
      if (bodyLine.startsWith(' ')) {
        remainingOld -= 1;
        remainingNew -= 1;
      } else if (bodyLine.startsWith('-')) {
        remainingOld -= 1;
      } else if (bodyLine.startsWith('+')) {
        remainingNew -= 1;
      } else {
        break;
      }
      hunkBody.push(bodyLine);
      i += 1;
    }

    redactedLines.push(...redactHunkLines(hunkBody));
  }

  return validateUnifiedDiff(redactedLines.join('\n'));
}
