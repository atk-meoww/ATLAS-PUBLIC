import { REDACTED, redactString } from '@atlas/logger';

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g;
const PGP_PRIVATE_KEY_PATTERN =
  /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?-----END PGP PRIVATE KEY BLOCK-----/g;
const URL_QUERY_SECRET_PATTERN =
  /([?&](?:key|api_key|apikey|token|access_token|secret)=)([^&\s'"`]+)/gi;
const ENV_OR_CODE_SECRET_ASSIGNMENT_PATTERN =
  /(["']?)([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|refresh[_-]?token|session[_-]?secret|password|passwd|secret|token|credential|database[_-]?url|redis[_-]?url))\1(\s*(?::\s*[^=\r\n;{}'"`]+?\s*=(?![=>])\s*|[:=](?![=>])\s*))(?:(`)((?:\\.|[^\\`])+)`|(['"])((?:\\.|(?!\6)[^\\\r\n])+)\6|([^\s'"`\r\n;,)}&]+))/gi;
const JWT_TOKEN_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{30,}\b/g;
const SLACK_TOKEN_PATTERN = /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g;
const STRIPE_SECRET_PATTERN = /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g;

const NON_SECRET_UNQUOTED_VALUES = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'any',
  'null',
  'undefined',
  'void',
  'never',
  'object',
  'true',
  'false',
  REDACTED.toLowerCase(),
]);

/**
 * Redacts credentials, tokens, private keys, and secret assignments before embedding or LLM prompt construction.
 */
export function redactSensitiveContent(input: string): string {
  if (!input) {
    return input;
  }

  return redactString(input)
    .replace(PEM_PRIVATE_KEY_PATTERN, REDACTED)
    .replace(PGP_PRIVATE_KEY_PATTERN, REDACTED)
    .replace(URL_QUERY_SECRET_PATTERN, `$1${REDACTED}`)
    .replace(
      ENV_OR_CODE_SECRET_ASSIGNMENT_PATTERN,
      (
        match,
        keyQuote: string,
        key: string,
        separator: string,
        templateQuote: string | undefined,
        _templateValue: string | undefined,
        quotedValueQuote: string | undefined,
        _quotedValue: string | undefined,
        unquotedValue: string | undefined,
      ) => {
        if (unquotedValue !== undefined) {
          const normalized = unquotedValue.trim().toLowerCase();
          if (
            NON_SECRET_UNQUOTED_VALUES.has(normalized) ||
            normalized.startsWith('process.env.') ||
            normalized.startsWith('import.meta.env.')
          ) {
            return match;
          }
        }
        const quote = templateQuote ?? quotedValueQuote ?? '';
        return `${keyQuote}${key}${keyQuote}${separator}${quote}${REDACTED}${quote}`;
      },
    )
    .replace(JWT_TOKEN_PATTERN, REDACTED)
    .replace(GOOGLE_API_KEY_PATTERN, REDACTED)
    .replace(SLACK_TOKEN_PATTERN, REDACTED)
    .replace(STRIPE_SECRET_PATTERN, REDACTED);
}
