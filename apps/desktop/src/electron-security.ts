import {
  LocalAgentBridgeError,
  assertAtlasApiUrl,
  assertLoopbackAgentUrl,
} from './local-agent-bridge';

export const DEFAULT_ATLAS_WEB_URL = 'http://127.0.0.1:3000';
export const DEFAULT_ATLAS_API_URL = 'http://127.0.0.1:4000';
export const DEFAULT_ATLAS_LOCAL_AGENT_URL = 'http://127.0.0.1:4765';

export const DEFAULT_ELECTRON_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  enableRemoteModule: false,
} as const;

export type AtlasElectronWebPreferences = typeof DEFAULT_ELECTRON_WEB_PREFERENCES;

export interface DesktopRendererConfig {
  apiBaseUrl: string;
  agentBaseUrl: string;
  webUrl: string;
}

export interface ElectronRuntimeConfigInput {
  webUrl: string;
  apiUrl: string;
  agentUrl: string;
}

export interface ValidatedElectronRuntimeConfig {
  webUrl: string;
  webOrigin: string;
  apiUrl: string;
  apiOrigin: string;
  agentUrl: string;
  agentOrigin: string;
  csp: string;
  webCsp: string;
  webPreferences: AtlasElectronWebPreferences;
}

export const FAIL_CLOSED_CSP =
  "default-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function dedupeTokens(tokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Validates that the configured ATLAS Web URL uses http:// or https:// without embedded credentials.
 */
export function assertAtlasWebUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LocalAgentBridgeError('ATLAS Web URL must be a non-empty string', 400, 'INVALID_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LocalAgentBridgeError(`Invalid ATLAS Web URL: ${rawUrl}`, 400, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalAgentBridgeError(
      `ATLAS Web URL must use http:// or https:// (received ${parsed.protocol})`,
      400,
      'INVALID_SCHEME',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LocalAgentBridgeError(
      'ATLAS Web URL must not contain embedded credentials',
      400,
      'EMBEDDED_CREDENTIALS',
    );
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new LocalAgentBridgeError(
      'ATLAS Web URL must not include query parameters or fragments',
      400,
      'INVALID_URL',
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Converts a validated HTTP(S) ATLAS API URL into its exact WebSocket origin (`ws:` or `wss:`), without wildcards.
 */
export function toWebSocketApiOrigin(rawApiUrl: string): string {
  const parsed = new URL(assertAtlasApiUrl(rawApiUrl));
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${parsed.host}`;
}

/**
 * Builds a strict Content Security Policy for Electron document responses, scoping connect-src
 * strictly to the configured web/API origins (including exact ws:/wss: Socket.IO origin) and loopback Local Agent origins.
 */
export function buildDesktopCsp(input: {
  apiUrl: string;
  agentUrl: string;
  webUrl: string;
}): string {
  const apiUrl = assertAtlasApiUrl(input.apiUrl);
  const agentUrl = assertLoopbackAgentUrl(input.agentUrl);
  const webUrl = assertAtlasWebUrl(input.webUrl);

  const webOrigin = new URL(webUrl).origin;
  const apiOrigin = new URL(apiUrl).origin;
  const wsApiOrigin = toWebSocketApiOrigin(apiUrl);
  const agentOrigin = new URL(agentUrl).origin;

  const connectSrc = dedupeTokens([
    "'self'",
    webOrigin,
    apiOrigin,
    wsApiOrigin,
    agentOrigin,
    'http://127.0.0.1:*',
    'http://localhost:*',
    'http://[::1]:*',
  ]);

  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(' ')}`,
    `form-action 'self' ${webOrigin}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ];

  const csp = directives.join('; ');
  validateDesktopCsp(csp, { apiUrl, agentUrl, webUrl });
  return csp;
}

/**
 * Builds a Content Security Policy for the configured Next.js App Router web origin (`webOrigin`),
 * permitting inline RSC hydration scripts (`'unsafe-inline'`) while blocking `'unsafe-eval'`,
 * wildcards, and third-party script origins.
 */
export function buildWebOriginDesktopCsp(input: {
  apiUrl: string;
  agentUrl: string;
  webUrl: string;
}): string {
  const apiUrl = assertAtlasApiUrl(input.apiUrl);
  const agentUrl = assertLoopbackAgentUrl(input.agentUrl);
  const webUrl = assertAtlasWebUrl(input.webUrl);

  const webOrigin = new URL(webUrl).origin;
  const apiOrigin = new URL(apiUrl).origin;
  const wsApiOrigin = toWebSocketApiOrigin(apiUrl);
  const agentOrigin = new URL(agentUrl).origin;

  const connectSrc = dedupeTokens([
    "'self'",
    webOrigin,
    apiOrigin,
    wsApiOrigin,
    agentOrigin,
    'http://127.0.0.1:*',
    'http://localhost:*',
    'http://[::1]:*',
  ]);

  const directives = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(' ')}`,
    `form-action 'self' ${webOrigin}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ];

  const csp = directives.join('; ');
  validateWebDesktopCsp(csp, { apiUrl, agentUrl, webUrl });
  return csp;
}

export function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const rawPart of csp.split(';')) {
    const trimmed = rawPart.trim();
    if (!trimmed) {
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0]?.toLowerCase();
    if (name) {
      directives.set(name, tokens.slice(1));
    }
  }
  return directives;
}

const ALLOWED_LOOPBACK_WILDCARD_TOKENS: ReadonlySet<string> = new Set([
  'http://127.0.0.1:*',
  'http://localhost:*',
  'http://[::1]:*',
]);

/**
 * Verifies that a Content Security Policy satisfies ATLAS Electron hardening invariants.
 */
export function validateDesktopCsp(
  csp: string,
  expected?: Partial<ElectronRuntimeConfigInput>,
): void {
  if (typeof csp !== 'string' || csp.trim().length === 0) {
    throw new LocalAgentBridgeError(
      'Desktop CSP must be a non-empty string',
      400,
      'INVALID_ELECTRON_CSP',
    );
  }

  const directives = parseCspDirectives(csp);
  for (const [directiveName, values] of directives.entries()) {
    for (const token of values) {
      const normalized = token.toLowerCase();
      const isAllowedLoopbackWildcard =
        directiveName === 'connect-src' && ALLOWED_LOOPBACK_WILDCARD_TOKENS.has(normalized);
      if (normalized.includes('*') && !isAllowedLoopbackWildcard) {
        throw new LocalAgentBridgeError(
          `Desktop CSP directive "${directiveName}" contains disallowed wildcard "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }

      if (
        normalized === 'http:' ||
        normalized === 'https:' ||
        normalized === 'ws:' ||
        normalized === 'wss:' ||
        normalized === "'unsafe-eval'" ||
        normalized.includes('0.0.0.0') ||
        ((directiveName === 'script-src' || directiveName === 'default-src') &&
          normalized === "'unsafe-inline'")
      ) {
        throw new LocalAgentBridgeError(
          `Desktop CSP directive "${directiveName}" contains overly broad or unsafe token "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }
    }
  }

  const frameAncestors = directives.get('frame-ancestors') ?? [];
  if (!frameAncestors.includes("'none'")) {
    throw new LocalAgentBridgeError(
      "Desktop CSP must enforce frame-ancestors 'none'",
      400,
      'INVALID_CSP',
    );
  }

  const objectSrc = directives.get('object-src') ?? [];
  if (!objectSrc.includes("'none'")) {
    throw new LocalAgentBridgeError(
      "Desktop CSP must enforce object-src 'none'",
      400,
      'INVALID_CSP',
    );
  }

  const baseUri = directives.get('base-uri') ?? [];
  if (!baseUri.includes("'self'")) {
    throw new LocalAgentBridgeError("Desktop CSP must enforce base-uri 'self'", 400, 'INVALID_CSP');
  }

  const styleSrc = directives.get('style-src') ?? [];
  if (!styleSrc.includes("'self'")) {
    throw new LocalAgentBridgeError(
      "Desktop CSP must include style-src 'self'",
      400,
      'INVALID_CSP',
    );
  }

  const connectSrc = directives.get('connect-src') ?? [];
  if (connectSrc.length === 0) {
    throw new LocalAgentBridgeError(
      'Desktop CSP must explicitly define connect-src',
      400,
      'INVALID_CSP',
    );
  }

  const lowerConnectSrc = connectSrc.map((value) => value.toLowerCase());
  const allowsLoopback =
    lowerConnectSrc.includes('http://127.0.0.1:*') &&
    lowerConnectSrc.includes('http://localhost:*') &&
    lowerConnectSrc.includes('http://[::1]:*');
  if (!allowsLoopback) {
    throw new LocalAgentBridgeError(
      'Desktop CSP connect-src must allow loopback Local Agent connections',
      400,
      'INVALID_CSP',
    );
  }

  if (expected?.apiUrl) {
    const validatedApiUrl = assertAtlasApiUrl(expected.apiUrl);
    const apiOrigin = new URL(validatedApiUrl).origin.toLowerCase();
    const wsApiOrigin = toWebSocketApiOrigin(validatedApiUrl).toLowerCase();
    if (!lowerConnectSrc.includes(apiOrigin)) {
      throw new LocalAgentBridgeError(
        `Desktop CSP connect-src must include ATLAS API origin ${apiOrigin}`,
        400,
        'INVALID_CSP',
      );
    }
    if (!lowerConnectSrc.includes(wsApiOrigin)) {
      throw new LocalAgentBridgeError(
        `Desktop CSP connect-src must include ATLAS WebSocket API origin ${wsApiOrigin}`,
        400,
        'INVALID_CSP',
      );
    }
  }

  if (expected?.webUrl) {
    const webOrigin = new URL(assertAtlasWebUrl(expected.webUrl)).origin.toLowerCase();
    if (!lowerConnectSrc.includes(webOrigin)) {
      throw new LocalAgentBridgeError(
        `Desktop CSP connect-src must include ATLAS Web origin ${webOrigin}`,
        400,
        'INVALID_CSP',
      );
    }
  }
}

const ALLOWED_WEB_SCRIPT_HASH_OR_NONCE_RE =
  /^'(?:nonce-[a-z0-9+/=_-]+|sha(?:256|384|512)-[a-z0-9+/=_-]+)'$/i;

const DATA_OR_BLOB_RESTRICTED_DIRECTIVES: ReadonlySet<string> = new Set([
  'default-src',
  'script-src',
  'script-src-elem',
  'script-src-attr',
  'object-src',
  'base-uri',
  'frame-ancestors',
  'worker-src',
  'child-src',
  'frame-src',
]);

function parseStrictSinglePolicyDirectives(csp: string): Map<string, string[]> {
  if (csp.includes(',')) {
    throw new LocalAgentBridgeError(
      'Desktop Web CSP must be a single policy without comma-separated policy lists',
      400,
      'INVALID_ELECTRON_CSP',
    );
  }

  const directives = new Map<string, string[]>();
  for (const rawPart of csp.split(';')) {
    const trimmed = rawPart.trim();
    if (!trimmed) {
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0]?.toLowerCase();
    if (!name) {
      continue;
    }
    if (directives.has(name)) {
      throw new LocalAgentBridgeError(
        `Desktop Web CSP contains duplicate directive "${name}"`,
        400,
        'INVALID_ELECTRON_CSP',
      );
    }
    directives.set(name, tokens.slice(1));
  }
  return directives;
}

/**
 * Validates a Content Security Policy for the configured ATLAS Web origin (`webOrigin`).
 * Allows Next.js App Router hydration (`'self'` + `'unsafe-inline'` in `script-src`) while
 * blocking `'unsafe-eval'`, wildcards, and any remote third-party script origins.
 */
export function validateWebDesktopCsp(
  csp: string,
  expected?: Partial<ElectronRuntimeConfigInput>,
): void {
  if (typeof csp !== 'string' || csp.trim().length === 0) {
    throw new LocalAgentBridgeError(
      'Desktop Web CSP must be a non-empty string',
      400,
      'INVALID_ELECTRON_CSP',
    );
  }

  const directives = parseStrictSinglePolicyDirectives(csp);
  for (const [directiveName, values] of directives.entries()) {
    for (const token of values) {
      const normalized = token.toLowerCase();
      const isAllowedLoopbackWildcard =
        directiveName === 'connect-src' && ALLOWED_LOOPBACK_WILDCARD_TOKENS.has(normalized);
      if (normalized.includes('*') && !isAllowedLoopbackWildcard) {
        throw new LocalAgentBridgeError(
          `Desktop Web CSP directive "${directiveName}" contains disallowed wildcard "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }

      if (
        normalized === 'http:' ||
        normalized === 'https:' ||
        normalized === 'ws:' ||
        normalized === 'wss:' ||
        normalized === "'unsafe-eval'" ||
        normalized === "'wasm-unsafe-eval'" ||
        normalized.includes('0.0.0.0') ||
        (directiveName === 'default-src' && normalized === "'unsafe-inline'")
      ) {
        throw new LocalAgentBridgeError(
          `Desktop Web CSP directive "${directiveName}" contains overly broad or unsafe token "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }

      if (
        (normalized === 'data:' || normalized === 'blob:' || normalized === 'filesystem:') &&
        DATA_OR_BLOB_RESTRICTED_DIRECTIVES.has(directiveName)
      ) {
        throw new LocalAgentBridgeError(
          `Desktop Web CSP directive "${directiveName}" contains disallowed scheme "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }
    }
  }

  const defaultSrc = directives.get('default-src') ?? [];
  if (
    defaultSrc.length === 0 ||
    defaultSrc.some((token) => {
      const normalized = token.toLowerCase();
      return normalized !== "'self'" && normalized !== "'none'";
    })
  ) {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must restrict default-src to 'self' or 'none'",
      400,
      'INVALID_ELECTRON_CSP',
    );
  }

  const expectedWebOrigin = expected?.webUrl
    ? new URL(assertAtlasWebUrl(expected.webUrl)).origin.toLowerCase()
    : null;

  const validateScriptDirectiveTokens = (directiveName: string, values: string[]): void => {
    for (const token of values) {
      const normalized = token.toLowerCase();
      const isAllowed =
        normalized === "'self'" ||
        normalized === "'unsafe-inline'" ||
        ALLOWED_WEB_SCRIPT_HASH_OR_NONCE_RE.test(token) ||
        (expectedWebOrigin !== null && normalized === expectedWebOrigin);
      if (!isAllowed) {
        throw new LocalAgentBridgeError(
          `Desktop Web CSP directive "${directiveName}" contains disallowed script source "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }
    }
  };

  const scriptSrc = directives.get('script-src') ?? [];
  if (!scriptSrc.some((token) => token.toLowerCase() === "'self'")) {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must explicitly include script-src 'self'",
      400,
      'INVALID_ELECTRON_CSP',
    );
  }
  validateScriptDirectiveTokens('script-src', scriptSrc);

  const scriptSrcElem = directives.get('script-src-elem');
  if (scriptSrcElem) {
    if (!scriptSrcElem.some((token) => token.toLowerCase() === "'self'")) {
      throw new LocalAgentBridgeError(
        "Desktop Web CSP script-src-elem must include 'self'",
        400,
        'INVALID_ELECTRON_CSP',
      );
    }
    validateScriptDirectiveTokens('script-src-elem', scriptSrcElem);
  }

  const scriptSrcAttr = directives.get('script-src-attr');
  if (scriptSrcAttr) {
    for (const token of scriptSrcAttr) {
      const normalized = token.toLowerCase();
      if (normalized !== "'none'" && normalized !== "'self'" && normalized !== "'unsafe-inline'") {
        throw new LocalAgentBridgeError(
          `Desktop Web CSP script-src-attr contains disallowed token "${token}"`,
          400,
          'INVALID_ELECTRON_CSP',
        );
      }
    }
  }

  const frameAncestors = directives.get('frame-ancestors') ?? [];
  if (frameAncestors.length !== 1 || frameAncestors[0]?.toLowerCase() !== "'none'") {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must enforce frame-ancestors 'none'",
      400,
      'INVALID_CSP',
    );
  }

  const objectSrc = directives.get('object-src') ?? [];
  if (objectSrc.length !== 1 || objectSrc[0]?.toLowerCase() !== "'none'") {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must enforce object-src 'none'",
      400,
      'INVALID_CSP',
    );
  }

  const baseUri = directives.get('base-uri') ?? [];
  const baseUriToken = baseUri[0]?.toLowerCase();
  if (baseUri.length !== 1 || (baseUriToken !== "'none'" && baseUriToken !== "'self'")) {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must enforce base-uri 'none' or 'self'",
      400,
      'INVALID_CSP',
    );
  }

  const styleSrc = directives.get('style-src') ?? [];
  if (!styleSrc.some((token) => token.toLowerCase() === "'self'")) {
    throw new LocalAgentBridgeError(
      "Desktop Web CSP must include style-src 'self'",
      400,
      'INVALID_CSP',
    );
  }

  const connectSrc = directives.get('connect-src') ?? [];
  if (connectSrc.length === 0) {
    throw new LocalAgentBridgeError(
      'Desktop Web CSP must explicitly define connect-src',
      400,
      'INVALID_CSP',
    );
  }

  const lowerConnectSrc = connectSrc.map((value) => value.toLowerCase());
  const allowsLoopback =
    lowerConnectSrc.includes('http://127.0.0.1:*') &&
    lowerConnectSrc.includes('http://localhost:*') &&
    lowerConnectSrc.includes('http://[::1]:*');
  if (!allowsLoopback) {
    throw new LocalAgentBridgeError(
      'Desktop Web CSP connect-src must allow loopback Local Agent connections',
      400,
      'INVALID_CSP',
    );
  }

  if (expected?.apiUrl) {
    const validatedApiUrl = assertAtlasApiUrl(expected.apiUrl);
    const apiOrigin = new URL(validatedApiUrl).origin.toLowerCase();
    const wsApiOrigin = toWebSocketApiOrigin(validatedApiUrl).toLowerCase();
    if (!lowerConnectSrc.includes(apiOrigin)) {
      throw new LocalAgentBridgeError(
        `Desktop Web CSP connect-src must include ATLAS API origin ${apiOrigin}`,
        400,
        'INVALID_CSP',
      );
    }
    if (!lowerConnectSrc.includes(wsApiOrigin)) {
      throw new LocalAgentBridgeError(
        `Desktop Web CSP connect-src must include ATLAS WebSocket API origin ${wsApiOrigin}`,
        400,
        'INVALID_CSP',
      );
    }
  }

  if (expectedWebOrigin && !lowerConnectSrc.includes(expectedWebOrigin)) {
    throw new LocalAgentBridgeError(
      `Desktop Web CSP connect-src must include ATLAS Web origin ${expectedWebOrigin}`,
      400,
      'INVALID_CSP',
    );
  }
}

/**
 * Validates Electron desktop runtime URLs and constructs hardened BrowserWindow defaults + CSP.
 */
export function validateElectronRuntimeConfig(
  input: ElectronRuntimeConfigInput,
): ValidatedElectronRuntimeConfig {
  const webUrl = assertAtlasWebUrl(input.webUrl);
  const apiUrl = assertAtlasApiUrl(input.apiUrl);
  const agentUrl = assertLoopbackAgentUrl(input.agentUrl);

  const webOrigin = new URL(webUrl).origin;
  const apiOrigin = new URL(apiUrl).origin;
  const agentOrigin = new URL(agentUrl).origin;
  const csp = buildDesktopCsp({ apiUrl, agentUrl, webUrl });
  const webCsp = buildWebOriginDesktopCsp({ apiUrl, agentUrl, webUrl });

  return {
    webUrl,
    webOrigin,
    apiUrl,
    apiOrigin,
    agentUrl,
    agentOrigin,
    csp,
    webCsp,
    webPreferences: DEFAULT_ELECTRON_WEB_PREFERENCES,
  };
}

export function resolveElectronConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ValidatedElectronRuntimeConfig {
  const webUrl = env.ATLAS_WEB_URL?.trim() || DEFAULT_ATLAS_WEB_URL;
  const apiUrl =
    env.ATLAS_API_URL?.trim() || env.NEXT_PUBLIC_API_URL?.trim() || DEFAULT_ATLAS_API_URL;
  const agentUrl = env.ATLAS_LOCAL_AGENT_URL?.trim() || DEFAULT_ATLAS_LOCAL_AGENT_URL;

  return validateElectronRuntimeConfig({
    webUrl,
    apiUrl,
    agentUrl,
  });
}

/**
 * Permits navigation only within the configured ATLAS Web origin or the exact offline fallback HTML file URL.
 */
export function isAllowedNavigationUrl(
  targetUrl: string,
  allowedWebOrigin: string,
  fallbackFileUrl: string,
): boolean {
  if (typeof targetUrl !== 'string' || targetUrl.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  if (parsed.href === fallbackFileUrl) {
    return true;
  }

  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.origin === allowedWebOrigin
  ) {
    return true;
  }

  return false;
}

/**
 * Returns a copy of response headers with any prior Content-Security-Policy replaced by the strict desktop CSP.
 */
export function mergeCspResponseHeader(
  responseHeaders: Record<string, string | string[]> | undefined,
  csp: string,
): Record<string, string | string[]> {
  const nextHeaders: Record<string, string | string[]> = {};
  if (responseHeaders) {
    for (const [key, value] of Object.entries(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') {
        continue;
      }
      nextHeaders[key] = value;
    }
  }
  nextHeaders['Content-Security-Policy'] = [csp];
  return nextHeaders;
}

/**
 * Routes frame response CSP by frame URL:
 * - `file://*` (bundled fallback shell): strict `buildDesktopCsp` (`script-src 'self'`, zero `'unsafe-inline'`).
 * - `runtimeConfig.webOrigin`: preserves a server CSP that passes `validateWebDesktopCsp`,
 *   otherwise injects `buildWebOriginDesktopCsp` (`script-src 'self' 'unsafe-inline'` for Next.js App Router hydration).
 * - Any other URL: fail-closed `FAIL_CLOSED_CSP` (`default-src 'none'`).
 */
export function mergeFrameCspResponseHeaders(
  frameUrl: string,
  responseHeaders: Record<string, string | string[]> | undefined,
  runtimeConfig: Pick<
    ValidatedElectronRuntimeConfig,
    'webUrl' | 'webOrigin' | 'apiUrl' | 'agentUrl' | 'csp' | 'webCsp'
  >,
): Record<string, string | string[]> {
  let parsed: URL;
  try {
    parsed = new URL(frameUrl);
  } catch {
    return mergeCspResponseHeader(responseHeaders, FAIL_CLOSED_CSP);
  }

  if (parsed.protocol === 'file:') {
    return mergeCspResponseHeader(responseHeaders, runtimeConfig.csp);
  }

  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.origin === runtimeConfig.webOrigin
  ) {
    const serverCspHeaders: string[] = [];
    if (responseHeaders) {
      for (const [key, value] of Object.entries(responseHeaders)) {
        if (key.toLowerCase() !== 'content-security-policy') {
          continue;
        }
        if (Array.isArray(value)) {
          for (const item of value) {
            serverCspHeaders.push(item);
          }
        } else if (typeof value === 'string') {
          serverCspHeaders.push(value);
        }
      }
    }

    if (serverCspHeaders.length === 1) {
      const candidateServerCsp = serverCspHeaders[0]?.trim() ?? '';
      if (candidateServerCsp.length > 0) {
        try {
          validateWebDesktopCsp(candidateServerCsp, {
            webUrl: runtimeConfig.webUrl,
            apiUrl: runtimeConfig.apiUrl,
            agentUrl: runtimeConfig.agentUrl,
          });
          return mergeCspResponseHeader(responseHeaders, candidateServerCsp);
        } catch {
        }
      }
    }

    return mergeCspResponseHeader(responseHeaders, runtimeConfig.webCsp);
  }

  return mergeCspResponseHeader(responseHeaders, FAIL_CLOSED_CSP);
}
