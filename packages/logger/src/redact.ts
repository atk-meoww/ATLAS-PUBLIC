export const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'installationtoken',
  'apikey',
  'authorization',
  'cookie',
  'setcookie',
  'privatekey',
  'accesskey',
  'secretkey',
  'sessionsecret',
  'webhooksecret',
  'clientsecret',
  'connectionstring',
  'databaseurl',
  'redisurl',
  'sourcecontent',
  'codecontent',
  'filecontent',
  'rawsource',
  'diffcontent',
]);

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g;
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const GENERIC_SK_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const URL_CREDENTIALS_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]*:)([^\s/@]+)(@)/g;

const SENSITIVE_KEY_SUFFIXES = [
  'secret',
  'token',
  'password',
  'passwd',
  'privatekey',
  'apikey',
  'accesskey',
  'secretkey',
  'credential',
  'credentials',
] as const;

const SENSITIVE_KEY_SUBSTRINGS = [
  'apikey',
  'privatekey',
  'secretkey',
  'accesskey',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessionsecret',
] as const;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Checks whether an object key represents a secret, credential, or raw source code field.
 */
export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEYS.has(normalized)) {
    return true;
  }
  if (SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return true;
  }
  return SENSITIVE_KEY_SUBSTRINGS.some((substring) => normalized.includes(substring));
}

/**
 * Scrubs known credential, token, private key, and URL password patterns from a string.
 */
export function redactString(input: string): string {
  return input
    .replace(PEM_PRIVATE_KEY_PATTERN, REDACTED)
    .replace(GITHUB_TOKEN_PATTERN, REDACTED)
    .replace(AUTH_SCHEME_PATTERN, (_, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(AWS_ACCESS_KEY_PATTERN, REDACTED)
    .replace(GENERIC_SK_PATTERN, REDACTED)
    .replace(URL_CREDENTIALS_PATTERN, `$1${REDACTED}$3`);
}

/**
 * Recursively clones and redacts sensitive fields and credential patterns from structured log data.
 */
export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = isSensitiveKey(key) ? REDACTED : redactValue(entry, seen);
  }
  return output;
}
