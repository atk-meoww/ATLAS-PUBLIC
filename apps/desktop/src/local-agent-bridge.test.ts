import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ATLAS_API_URL,
  DEFAULT_ATLAS_LOCAL_AGENT_URL,
  DEFAULT_ATLAS_WEB_URL,
  DEFAULT_ELECTRON_WEB_PREFERENCES,
  FAIL_CLOSED_CSP,
  LocalAgentBridgeError,
  assertLoopbackAgentUrl,
  buildDesktopCsp,
  buildWebOriginDesktopCsp,
  createAtlasDesktopBridge,
  createLocalAgentClient,
  isAllowedNavigationUrl,
  mergeCspResponseHeader,
  mergeFrameCspResponseHeaders,
  parseCspDirectives,
  resolveElectronConfigFromEnv,
  validateDesktopCsp,
  validateElectronRuntimeConfig,
  validateWebDesktopCsp,
} from './index';

describe('apps/desktop local-agent-bridge and Electron shell security', () => {
  describe('loopback-only URL validation', () => {
    it('accepts valid loopback HTTP URLs (127.0.0.1, localhost, [::1])', () => {
      expect(assertLoopbackAgentUrl('http://127.0.0.1:4765')).toBe('http://127.0.0.1:4765');
      expect(assertLoopbackAgentUrl('http://localhost:4765/')).toBe('http://localhost:4765');
      expect(assertLoopbackAgentUrl('http://[::1]:4765')).toBe('http://[::1]:4765');
    });

    it('rejects 0.0.0.0, LAN IPs, external hosts, embedded credentials, and non-HTTP schemes', () => {
      const rejectedUrls = [
        '',
        'not-a-url',
        'http://0.0.0.0:4765',
        'http://192.168.1.5:4765',
        'http://10.0.0.12:4765',
        'http://evil.com:4765',
        'https://evil.com:4765',
        'https://127.0.0.1:4765',
        'ws://127.0.0.1:4765',
        'file:///etc/passwd',
        'http://user:pass@127.0.0.1:4765',
        'http://127.0.0.1:4765/extra/path',
        'http://127.0.0.1:4765?foo=bar',
      ];

      for (const candidate of rejectedUrls) {
        expect(() => assertLoopbackAgentUrl(candidate)).toThrow(LocalAgentBridgeError);
      }
    });
  });

  describe('typed loopback agent calls and shared backend bridge', () => {
    it('calls /health, /v1/fs/list, /v1/fs/read, /v1/git/status matching Python Local Agent JSON contracts and shares backend API', async () => {
      const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:4765/health') {
          return new Response(
            JSON.stringify({
              status: 'ok',
              service: 'atlas-local-agent',
              version: '0.1.0',
              bindHost: '127.0.0.1',
              port: 4765,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'http://127.0.0.1:4765/v1/fs/list') {
          expect(init?.headers).toMatchObject({ Authorization: 'Bearer atlas_dev_token_1' });
          const reqBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(reqBody).toEqual({ repositoryId: 'repo_1', path: 'src' });
          return new Response(
            JSON.stringify({
              repositoryId: 'repo_1',
              path: 'src',
              entries: [{ name: 'index.ts', kind: 'file', sizeBytes: 23 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'http://127.0.0.1:4765/v1/fs/read') {
          const reqBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(reqBody).toEqual({ repositoryId: 'repo_1', path: 'src/index.ts' });
          return new Response(
            JSON.stringify({
              repositoryId: 'repo_1',
              path: 'src/index.ts',
              sizeBytes: 23,
              content: 'export const ok = true;\n',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'http://127.0.0.1:4765/v1/git/status') {
          const reqBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(reqBody).toEqual({ repositoryId: 'repo_1', path: '.' });
          return new Response(
            JSON.stringify({
              repositoryId: 'repo_1',
              path: '.',
              exitCode: 0,
              stdout: '## main...origin/main\n',
              stderr: '',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'http://127.0.0.1:4000/workspaces/ws_1') {
          return new Response(
            JSON.stringify({
              id: 'ws_1',
              name: 'ATLAS Core',
              slug: 'atlas-core',
              role: 'OWNER',
              createdAt: '2026-12-19T00:00:00.000Z',
              updatedAt: '2026-12-19T00:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(JSON.stringify({ message: `Unexpected URL: ${url}` }), { status: 404 });
      });

      const bridge = createAtlasDesktopBridge({
        apiBaseUrl: 'http://127.0.0.1:4000',
        agentBaseUrl: 'http://127.0.0.1:4765',
        deviceToken: 'atlas_dev_token_1',
        fetchImpl: mockFetch,
      });

      const health = await bridge.agent.health();
      expect(health.bindHost).toBe('127.0.0.1');
      expect(health.port).toBe(4765);

      const listed = await bridge.agent.listDirectory({
        repositoryId: 'repo_1',
        path: 'src',
      });
      expect(listed.path).toBe('src');
      expect(listed.entries).toEqual([{ name: 'index.ts', kind: 'file', sizeBytes: 23 }]);

      const read = await bridge.agent.readFile({
        repositoryId: 'repo_1',
        path: 'src/index.ts',
      });
      expect(read.sizeBytes).toBe(23);
      expect(read.content).toContain('export const ok');

      const git = await bridge.agent.gitStatus({ repositoryId: 'repo_1' });
      expect(git.exitCode).toBe(0);
      expect(git.stdout).toContain('main');

      const ws = await bridge.api.getWorkspace('ws_1');
      expect(ws.slug).toBe('atlas-core');
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it('rejects non-loopback bindHost returned by /health', async () => {
      const mockFetch = vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            status: 'ok',
            service: 'atlas-local-agent',
            version: '0.1.0',
            bindHost: '0.0.0.0',
            port: 4765,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const client = createLocalAgentClient({
        agentBaseUrl: 'http://127.0.0.1:4765',
        fetchImpl: mockFetch,
      });

      await expect(client.health()).rejects.toThrow(LocalAgentBridgeError);
    });

    it('rejects path traversal on fs/list and fs/read before making a network call', async () => {
      const mockFetch = vi.fn<typeof fetch>();
      const client = createLocalAgentClient({
        agentBaseUrl: 'http://localhost:4765',
        deviceToken: 'atlas_dev_token_1',
        fetchImpl: mockFetch,
      });

      await expect(
        client.listDirectory({ repositoryId: 'repo_1', path: '../secrets' }),
      ).rejects.toThrow(LocalAgentBridgeError);

      await expect(
        client.readFile({ repositoryId: 'repo_1', path: '.git/config' }),
      ).rejects.toThrow(LocalAgentBridgeError);

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('requires actionId, consentToken, and 64-hex previewSha256 for /v1/actions/execute matching Python Local Agent contract', async () => {
      const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
        expect(String(input)).toBe('http://[::1]:4765/v1/actions/execute');
        const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(parsedBody).toEqual({
          actionId: 'act_1',
          consentToken: 'atlas_consent_secret',
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'src/fix.ts',
          previewSha256: 'a'.repeat(64),
          commandArgs: [],
          writeContent: 'export const fixed = true;\n',
        });

        return new Response(
          JSON.stringify({
            actionId: 'act_1',
            actionType: 'FILE_WRITE',
            targetPath: 'src/fix.ts',
            bytesWritten: 27,
            previewSha256: 'a'.repeat(64),
            reportSynced: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const client = createLocalAgentClient({
        agentBaseUrl: 'http://[::1]:4765',
        deviceToken: 'atlas_dev_token_1',
        fetchImpl: mockFetch,
      });

      await expect(
        client.executeAction({
          actionId: '',
          consentToken: 'atlas_consent_secret',
          previewSha256: 'a'.repeat(64),
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'src/fix.ts',
          writeContent: 'export const fixed = true;\n',
        }),
      ).rejects.toThrow(LocalAgentBridgeError);

      await expect(
        client.executeAction({
          actionId: 'act_1',
          consentToken: '',
          previewSha256: 'a'.repeat(64),
          repositoryId: 'repo_1',
          actionType: 'RUN_TESTS',
          targetPath: '.',
          commandArgs: ['pnpm', 'test'],
        }),
      ).rejects.toThrow(LocalAgentBridgeError);

      await expect(
        client.executeAction({
          actionId: 'act_1',
          consentToken: 'atlas_consent_secret',
          previewSha256: 'not-a-sha256',
          repositoryId: 'repo_1',
          actionType: 'RUN_TESTS',
          targetPath: '.',
        }),
      ).rejects.toThrow(LocalAgentBridgeError);

      expect(mockFetch).not.toHaveBeenCalled();

      const executed = await client.executeAction({
        actionId: 'act_1',
        consentToken: 'atlas_consent_secret',
        previewSha256: 'a'.repeat(64),
        repositoryId: 'repo_1',
        actionType: 'FILE_WRITE',
        targetPath: 'src/fix.ts',
        writeContent: 'export const fixed = true;\n',
      });
      expect(executed.actionId).toBe('act_1');
      expect(executed.bytesWritten).toBe(27);
      expect(executed.reportSynced).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('Electron security and CSP invariants', () => {
    it('enforces hardened DEFAULT_ELECTRON_WEB_PREFERENCES', () => {
      expect(DEFAULT_ELECTRON_WEB_PREFERENCES).toEqual({
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        enableRemoteModule: false,
      });
    });

    it('resolves default runtime config and builds strict CSP without wildcards or unsafe-eval', () => {
      const config = resolveElectronConfigFromEnv({});
      expect(config.webUrl).toBe(DEFAULT_ATLAS_WEB_URL);
      expect(config.apiUrl).toBe(DEFAULT_ATLAS_API_URL);
      expect(config.agentUrl).toBe(DEFAULT_ATLAS_LOCAL_AGENT_URL);
      expect(config.webOrigin).toBe('http://127.0.0.1:3000');
      expect(config.apiOrigin).toBe('http://127.0.0.1:4000');
      expect(config.agentOrigin).toBe('http://127.0.0.1:4765');

      const csp = buildDesktopCsp({
        webUrl: 'http://localhost:3000',
        apiUrl: 'https://api.atlas.example.com/v1/',
        agentUrl: 'http://127.0.0.1:4765',
      });
      const directives = parseCspDirectives(csp);
      expect(directives.get('default-src')).toEqual(["'self'"]);
      expect(directives.get('script-src')).toEqual(["'self'"]);
      expect(directives.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
      expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
      expect(directives.get('object-src')).toEqual(["'none'"]);
      expect(directives.get('base-uri')).toEqual(["'self'"]);
      expect(directives.get('connect-src')).toEqual([
        "'self'",
        'http://localhost:3000',
        'https://api.atlas.example.com',
        'wss://api.atlas.example.com',
        'http://127.0.0.1:4765',
        'http://127.0.0.1:*',
        'http://localhost:*',
        'http://[::1]:*',
      ]);
      expect(csp).not.toContain("'unsafe-eval'");

      const localCsp = buildDesktopCsp({
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      });
      expect(parseCspDirectives(localCsp).get('connect-src')).toEqual([
        "'self'",
        'http://127.0.0.1:3000',
        'http://127.0.0.1:4000',
        'ws://127.0.0.1:4000',
        'http://127.0.0.1:4765',
        'http://127.0.0.1:*',
        'http://localhost:*',
        'http://[::1]:*',
      ]);
    });

    it('rejects non-loopback agent URLs, embedded credentials, and unsafe CSP directives', () => {
      expect(() =>
        validateElectronRuntimeConfig({
          webUrl: 'http://127.0.0.1:3000',
          apiUrl: 'http://127.0.0.1:4000',
          agentUrl: 'http://0.0.0.0:4765',
        }),
      ).toThrow(LocalAgentBridgeError);

      expect(() =>
        validateElectronRuntimeConfig({
          webUrl: 'http://user:pass@127.0.0.1:3000',
          apiUrl: 'http://127.0.0.1:4000',
          agentUrl: 'http://127.0.0.1:4765',
        }),
      ).toThrow(LocalAgentBridgeError);

      expect(() =>
        validateDesktopCsp(
          "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
        ),
      ).toThrow(LocalAgentBridgeError);

      expect(() =>
        validateDesktopCsp(
          "default-src 'self'; style-src 'self'; connect-src 'self' http: http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
        ),
      ).toThrow(LocalAgentBridgeError);

      expect(() =>
        validateDesktopCsp(
          "default-src 'self'; style-src 'self'; connect-src *; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
        ),
      ).toThrow(LocalAgentBridgeError);

      const wildcardSubdomainScriptCsp =
        "default-src 'self'; script-src 'self' *.evil.com; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      const wildcardSubdomainConnectCsp =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://*.evil.com http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      const wildcardWsConnectCsp =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://*.evil.com http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      const bareWsSchemeConnectCsp =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      const bareWssSchemeConnectCsp =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss: http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      const unsafeInlineScriptCsp =
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

      for (const badCsp of [
        wildcardSubdomainScriptCsp,
        wildcardSubdomainConnectCsp,
        wildcardWsConnectCsp,
        bareWsSchemeConnectCsp,
        bareWssSchemeConnectCsp,
        unsafeInlineScriptCsp,
      ]) {
        expect(() => validateDesktopCsp(badCsp)).toThrowError(
          expect.objectContaining({
            name: 'LocalAgentBridgeError',
            code: 'INVALID_ELECTRON_CSP',
          }),
        );
      }

      const missingWsOriginCsp =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:3000 http://127.0.0.1:4000 http://127.0.0.1:4765 http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
      expect(() =>
        validateDesktopCsp(missingWsOriginCsp, {
          webUrl: DEFAULT_ATLAS_WEB_URL,
          apiUrl: DEFAULT_ATLAS_API_URL,
          agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
        }),
      ).toThrowError(
        expect.objectContaining({
          name: 'LocalAgentBridgeError',
          code: 'INVALID_CSP',
        }),
      );

      const validCsp = buildDesktopCsp({
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      });
      expect(() =>
        validateDesktopCsp(validCsp, {
          webUrl: DEFAULT_ATLAS_WEB_URL,
          apiUrl: DEFAULT_ATLAS_API_URL,
          agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
        }),
      ).not.toThrow();
    });

    it('permits navigation only to configured webOrigin or exact offline fallback file URL', () => {
      const fallbackHtmlPath = path.resolve(__dirname, '../dist-shell/index.html');
      const fallbackFileUrl = pathToFileURL(fallbackHtmlPath).href;

      expect(
        isAllowedNavigationUrl(
          'http://127.0.0.1:3000/workspaces',
          'http://127.0.0.1:3000',
          fallbackFileUrl,
        ),
      ).toBe(true);
      expect(
        isAllowedNavigationUrl(fallbackFileUrl, 'http://127.0.0.1:3000', fallbackFileUrl),
      ).toBe(true);

      expect(
        isAllowedNavigationUrl(
          'https://evil.example.com/',
          'http://127.0.0.1:3000',
          fallbackFileUrl,
        ),
      ).toBe(false);
      expect(
        isAllowedNavigationUrl('file:///etc/passwd', 'http://127.0.0.1:3000', fallbackFileUrl),
      ).toBe(false);
      expect(
        isAllowedNavigationUrl(
          'http://127.0.0.1:4000/health',
          'http://127.0.0.1:3000',
          fallbackFileUrl,
        ),
      ).toBe(false);
      expect(
        isAllowedNavigationUrl('javascript:alert(1)', 'http://127.0.0.1:3000', fallbackFileUrl),
      ).toBe(false);

      const fallbackHtml = fs.readFileSync(fallbackHtmlPath, 'utf8');
      expect(fallbackHtml).toContain('Python Local Agent');
      expect(fallbackHtml).toContain('loopback-only');
    });

    it('merges strict CSP into response headers while replacing weaker case-variant CSP headers', () => {
      const strictCsp = buildDesktopCsp({
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      });

      const merged = mergeCspResponseHeader(
        {
          'Content-Type': ['text/html; charset=utf-8'],
          'content-security-policy': ["default-src * 'unsafe-eval'"],
        },
        strictCsp,
      );

      expect(merged['content-security-policy']).toBeUndefined();
      expect(merged['Content-Security-Policy']).toEqual([strictCsp]);
      expect(merged['Content-Type']).toEqual(['text/html; charset=utf-8']);
    });

    it('keeps dist-shell/index.html script-free and routes file://, webOrigin, and untrusted frames safely', () => {
      const fallbackHtmlPath = path.resolve(__dirname, '../dist-shell/index.html');
      const fallbackFileUrl = pathToFileURL(fallbackHtmlPath).href;
      const fallbackHtml = fs.readFileSync(fallbackHtmlPath, 'utf8');

      expect(fallbackHtml).not.toMatch(/<script\b/i);

      const config = validateElectronRuntimeConfig({
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      });

      expect(parseCspDirectives(config.csp).get('script-src')).toEqual(["'self'"]);

      const webCsp = buildWebOriginDesktopCsp({
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      });
      expect(config.webCsp).toBe(webCsp);

      const webDirectives = parseCspDirectives(webCsp);
      expect(webDirectives.get('default-src')).toEqual(["'self'"]);
      expect(webDirectives.get('script-src')).toEqual(["'self'", "'unsafe-inline'"]);
      expect(webDirectives.get('object-src')).toEqual(["'none'"]);
      expect(webDirectives.get('base-uri')).toEqual(["'none'"]);
      expect(webDirectives.get('frame-ancestors')).toEqual(["'none'"]);
      expect(webCsp).not.toContain("'unsafe-eval'");
      expect(webDirectives.get('script-src')).not.toContain('*');

      expect(() => validateDesktopCsp(webCsp)).toThrowError(
        expect.objectContaining({
          name: 'LocalAgentBridgeError',
          code: 'INVALID_ELECTRON_CSP',
        }),
      );

      const shellHeaders = mergeFrameCspResponseHeaders(
        fallbackFileUrl,
        { 'content-security-policy': ["default-src * 'unsafe-inline' 'unsafe-eval'"] },
        config,
      );
      expect(shellHeaders['Content-Security-Policy']).toEqual([config.csp]);
      expect(
        parseCspDirectives(String(shellHeaders['Content-Security-Policy']?.[0])).get('script-src'),
      ).toEqual(["'self'"]);

      const webDefaultHeaders = mergeFrameCspResponseHeaders(
        'http://127.0.0.1:3000/workspaces',
        { 'Content-Type': ['text/html; charset=utf-8'] },
        config,
      );
      expect(webDefaultHeaders['Content-Security-Policy']).toEqual([config.webCsp]);

      const validServerWebCsp =
        "default-src 'self'; script-src 'self' 'nonce-atlas123'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:3000 http://127.0.0.1:4000 ws://127.0.0.1:4000 http://127.0.0.1:4765 http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";
      const preservedServerHeaders = mergeFrameCspResponseHeaders(
        'http://127.0.0.1:3000/workspaces/ws_1',
        { 'content-security-policy': [validServerWebCsp] },
        config,
      );
      expect(preservedServerHeaders['content-security-policy']).toBeUndefined();
      expect(preservedServerHeaders['Content-Security-Policy']).toEqual([validServerWebCsp]);

      const weakServerHeaders = mergeFrameCspResponseHeaders(
        'http://127.0.0.1:3000/workspaces',
        {
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.evil.com; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:3000 http://127.0.0.1:4000 ws://127.0.0.1:4000 http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
          ],
        },
        config,
      );
      expect(weakServerHeaders['Content-Security-Policy']).toEqual([config.webCsp]);

      for (const untrustedUrl of [
        'https://evil.example.com/',
        'http://127.0.0.1:4000/auth/login',
        'not-a-valid-url',
      ]) {
        const untrustedHeaders = mergeFrameCspResponseHeaders(
          untrustedUrl,
          { 'Content-Security-Policy': ["default-src * 'unsafe-inline' 'unsafe-eval'"] },
          config,
        );
        expect(untrustedHeaders['Content-Security-Policy']).toEqual([FAIL_CLOSED_CSP]);
        expect(
          parseCspDirectives(String(untrustedHeaders['Content-Security-Policy']?.[0])).get(
            'default-src',
          ),
        ).toEqual(["'none'"]);
      }
    });

    it('rejects unsafe-eval, wildcards, and remote third-party script origins in validateWebDesktopCsp', () => {
      const expected = {
        webUrl: DEFAULT_ATLAS_WEB_URL,
        apiUrl: DEFAULT_ATLAS_API_URL,
        agentUrl: DEFAULT_ATLAS_LOCAL_AGENT_URL,
      };
      const baseConnect =
        "'self' http://127.0.0.1:3000 http://127.0.0.1:4000 ws://127.0.0.1:4000 http://127.0.0.1:* http://localhost:* http://[::1]:*";

      const invalidWebCsps = [
        `default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self' *; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.evil.com; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self' 'unsafe-inline'; script-src-elem 'self' https://evil.example.com; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self'; script-src *; style-src 'self'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
        `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; object-src 'none'; base-uri 'none', script-src *`,
      ];

      for (const badWebCsp of invalidWebCsps) {
        expect(() => validateWebDesktopCsp(badWebCsp, expected)).toThrowError(
          expect.objectContaining({
            name: 'LocalAgentBridgeError',
            code: 'INVALID_ELECTRON_CSP',
          }),
        );
      }

      const missingObjectSrc = `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src ${baseConnect}; frame-ancestors 'none'; base-uri 'none'`;
      expect(() => validateWebDesktopCsp(missingObjectSrc, expected)).toThrowError(
        expect.objectContaining({
          name: 'LocalAgentBridgeError',
          code: 'INVALID_CSP',
        }),
      );
    });
  });
});
