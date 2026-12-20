import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  GithubAuthError,
  GithubConfigurationError,
  GithubNotFoundError,
  GithubRateLimitError,
  GithubTransientError,
  WorkerGithubAppClient,
} from './github-app-client';

function createEphemeralRsaKeypair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

describe('WorkerGithubAppClient', () => {
  it('throws GithubConfigurationError when App credentials are missing', async () => {
    const client = new WorkerGithubAppClient({
      fetchFn: vi.fn(),
    });

    await expect(client.createInstallationAccessToken('12345')).rejects.toThrow(
      GithubConfigurationError,
    );
  });

  it('signs a valid RS256 App JWT and exchanges it for a short-lived installation token', async () => {
    const { publicKey, privateKey } = createEphemeralRsaKeypair();
    const escapedPem = privateKey.replace(/\n/g, '\\n');
    const fixedNowMs = 1_700_000_000_000;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.github.com/app/installations/9988/access_tokens');
      expect(init?.method).toBe('POST');

      const headers = init?.headers as Record<string, string>;
      const authHeader = headers.Authorization;
      expect(authHeader?.startsWith('Bearer ')).toBe(true);
      const jwt = authHeader!.slice('Bearer '.length);
      const parts = jwt.split('.');
      expect(parts).toHaveLength(3);

      const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
      expect(payload).toEqual({
        iss: '424242',
        iat: 1_700_000_000 - 60,
        exp: 1_700_000_000 + 540,
      });

      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${headerB64}.${payloadB64}`);
      verifier.end();
      expect(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'))).toBe(true);

      return new Response(
        JSON.stringify({
          token: 'ghs_' + 'short_lived_install_token',
          expires_at: '2026-12-18T17:00:00Z',
          permissions: { contents: 'read' },
        }),
        { status: 201 },
      );
    });

    const client = new WorkerGithubAppClient({
      githubAppId: '424242',
      githubAppPrivateKey: escapedPem,
      fetchFn: fetchMock as unknown as typeof fetch,
      nowFn: () => fixedNowMs,
    });

    const result = await client.createInstallationAccessToken('9988');
    expect(result).toEqual({
      token: 'ghs_' + 'short_lived_install_token',
      expiresAt: '2026-12-18T17:00:00Z',
      permissions: { contents: 'read' },
    });
  });

  it('fetches compareCommits, getCommitTree, and decodes base64 getBlobContent', async () => {
    const { privateKey } = createEphemeralRsaKeypair();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer ghs_install_tok');

      if (url.includes('/compare/')) {
        return new Response(
          JSON.stringify({
            status: 'ahead',
            total_commits: 2,
            files: [
              {
                filename: 'src/app.ts',
                status: 'modified',
                sha: 'blob123',
                additions: 10,
                deletions: 2,
                changes: 12,
              },
              {
                filename: 'src/new-name.ts',
                previous_filename: 'src/old-name.ts',
                status: 'renamed',
                sha: 'blob456',
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            sha: 'tree_sha_1',
            truncated: false,
            tree: [
              { path: 'src', mode: '040000', type: 'tree', sha: 't1' },
              { path: 'src/app.ts', mode: '100644', type: 'blob', sha: 'blob123', size: 120 },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes('/git/blobs/')) {
        const content = Buffer.from('export const hello = "world";\n', 'utf8').toString('base64');
        return new Response(
          JSON.stringify({
            sha: 'blob123',
            size: 29,
            encoding: 'base64',
            content: `${content.slice(0, 10)}\n${content.slice(10)}`,
          }),
          { status: 200 },
        );
      }

      return new Response('not found', { status: 404 });
    });

    const client = new WorkerGithubAppClient({
      githubAppId: '42',
      githubAppPrivateKey: privateKey,
      githubApiBaseUrl: 'https://api.github.example.com/',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const compare = await client.compareCommits(
      'ghs_install_tok',
      'acme',
      'atlas',
      'base1',
      'head2',
    );
    expect(compare.status).toBe('ahead');
    expect(compare.truncated).toBe(false);
    expect(compare.files).toHaveLength(2);
    expect(compare.files[1]).toMatchObject({
      filename: 'src/new-name.ts',
      previousFilename: 'src/old-name.ts',
      status: 'renamed',
    });

    const tree = await client.getCommitTree('ghs_install_tok', 'acme', 'atlas', 'head2');
    expect(tree.sha).toBe('tree_sha_1');
    expect(tree.truncated).toBe(false);
    expect(tree.entries).toHaveLength(2);

    const blob = await client.getBlobContent('ghs_install_tok', 'acme', 'atlas', 'blob123');
    expect(blob.buffer.toString('utf8')).toBe('export const hello = "world";\n');
    expect(blob.size).toBe(29);
  });

  it('classifies rate limit (Retry-After & x-ratelimit-reset), auth, not-found, and transient errors', async () => {
    const { privateKey } = createEphemeralRsaKeypair();
    const nowMs = 1_700_000_000_000;

    const makeClient = (responseOrError: Response | Error) =>
      new WorkerGithubAppClient({
        githubAppId: '1',
        githubAppPrivateKey: privateKey,
        nowFn: () => nowMs,
        fetchFn: vi.fn(async () => {
          if (responseOrError instanceof Error) {
            throw responseOrError;
          }
          return responseOrError;
        }) as unknown as typeof fetch,
      });

    const rl1 = makeClient(new Response('{}', { status: 429, headers: { 'retry-after': '45' } }));
    await expect(rl1.getBlobContent('tok', 'o', 'r', 'sha')).rejects.toMatchObject({
      name: 'GithubRateLimitError',
      retryAfterSeconds: 45,
    });
    await expect(rl1.getBlobContent('tok', 'o', 'r', 'sha')).rejects.toBeInstanceOf(
      GithubRateLimitError,
    );

    const rl2 = makeClient(
      new Response('{}', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor(nowMs / 1000) + 120),
        },
      }),
    );
    await expect(rl2.getBlobContent('tok', 'o', 'r', 'sha')).rejects.toMatchObject({
      name: 'GithubRateLimitError',
      retryAfterSeconds: 120,
    });

    await expect(
      makeClient(new Response('{}', { status: 401 })).getBlobContent('tok', 'o', 'r', 'sha'),
    ).rejects.toBeInstanceOf(GithubAuthError);
    await expect(
      makeClient(new Response('{}', { status: 403 })).getBlobContent('tok', 'o', 'r', 'sha'),
    ).rejects.toBeInstanceOf(GithubAuthError);

    await expect(
      makeClient(new Response('{}', { status: 404 })).getBlobContent('tok', 'o', 'r', 'sha'),
    ).rejects.toBeInstanceOf(GithubNotFoundError);

    await expect(
      makeClient(new Response('bad gateway', { status: 502 })).getBlobContent(
        'tok',
        'o',
        'r',
        'sha',
      ),
    ).rejects.toBeInstanceOf(GithubTransientError);
    await expect(
      makeClient(new TypeError('ECONNRESET')).getBlobContent('tok', 'o', 'r', 'sha'),
    ).rejects.toBeInstanceOf(GithubTransientError);
  });
});
