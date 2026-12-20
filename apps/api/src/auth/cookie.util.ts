const SAFE_COOKIE_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SessionCookieOptions {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
}

export interface ClearSessionCookieOptions {
  name: string;
  secure: boolean;
}

function assertValidCookieName(name: string): void {
  if (!SAFE_COOKIE_NAME_RE.test(name)) {
    throw new Error('Invalid cookie name');
  }
}

function safeDecodeCookieValue(rawValue: string): string {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

/**
 * Parses an HTTP Cookie header safely without throwing on malformed percent encoding
 * or exposing prototype-polluting keys.
 */
export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!cookieHeader || cookieHeader.trim().length === 0) {
    return cookies;
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const separatorIndex = pair.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }

    const rawName = pair.slice(0, separatorIndex).trim();
    const rawValue = pair.slice(separatorIndex + 1).trim();
    if (!rawName || FORBIDDEN_KEYS.has(rawName) || !SAFE_COOKIE_NAME_RE.test(rawName)) {
      continue;
    }

    const unwrappedValue =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;

    cookies[rawName] = safeDecodeCookieValue(unwrappedValue);
  }

  return cookies;
}

/**
 * Builds a hardened Set-Cookie header value for session authentication.
 */
export function buildSessionCookie(options: SessionCookieOptions): string {
  assertValidCookieName(options.name);
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds));
  const parts = [
    `${options.name}=${encodeURIComponent(options.value)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];

  if (options.secure) {
    parts.push('Secure');
  }

  return parts.join('; ');
}

/**
 * Builds a Set-Cookie header value that immediately expires the session cookie.
 */
export function buildClearSessionCookie(options: ClearSessionCookieOptions): string {
  assertValidCookieName(options.name);
  const parts = [
    `${options.name}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];

  if (options.secure) {
    parts.push('Secure');
  }

  return parts.join('; ');
}
