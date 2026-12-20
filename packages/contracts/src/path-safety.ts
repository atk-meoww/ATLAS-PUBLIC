const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

export type RelativeRepoPathValidationResult =
  { valid: true; normalizedPath: string } | { valid: false; reason: string };

/**
 * Checks whether a string contains ASCII control characters (0x00..0x1F or 0x7F).
 * Callers that split multi-line payloads (such as unified diffs) may pass `allowLineControls = true`
 * to allow `\t`, `\n`, and `\r` while still rejecting null bytes and other control codes.
 */
export function hasDisallowedControlChar(value: string, allowLineControls = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowLineControls) {
      if (
        (code >= 0 && code <= 8) ||
        code === 11 ||
        code === 12 ||
        (code >= 14 && code <= 31) ||
        code === 127
      ) {
        return true;
      }
    } else if ((code >= 0 && code <= 31) || code === 127) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a repository-relative file path is safe and normalized.
 * Rejects empty strings, `..` traversal, POSIX `/...` absolute paths, Windows drive paths (`C:\` / `C:/`),
 * UNC paths (`\\...` / `//...`), `.git` / `.git/...` metadata paths, control characters, and null bytes.
 */
export function validateRelativeRepoPath(path: string): RelativeRepoPathValidationResult {
  if (typeof path !== 'string') {
    return { valid: false, reason: 'File path must be a non-empty string' };
  }

  if (path.includes('\0') || hasDisallowedControlChar(path, false)) {
    return { valid: false, reason: 'File path contains null byte or control characters' };
  }

  const trimmed = path.trim();
  if (!trimmed) {
    return { valid: false, reason: 'File path must not be empty' };
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return { valid: false, reason: `UNC paths are not permitted: ${trimmed}` };
  }

  if (WINDOWS_DRIVE_PATTERN.test(trimmed)) {
    return { valid: false, reason: `Windows drive paths are not permitted: ${trimmed}` };
  }

  const slashNormalized = trimmed.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/')) {
    return { valid: false, reason: `Absolute paths are not permitted: ${trimmed}` };
  }

  const segments = slashNormalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.') {
      return {
        valid: false,
        reason: `File path contains empty or relative dot segment: ${trimmed}`,
      };
    }
    if (segment === '..') {
      return {
        valid: false,
        reason: `Path traversal segment '..' is not permitted: ${trimmed}`,
      };
    }
    if (segment.toLowerCase() === '.git') {
      return {
        valid: false,
        reason: `Modifications to .git metadata paths are not permitted: ${trimmed}`,
      };
    }
  }

  return { valid: true, normalizedPath: segments.join('/') };
}
