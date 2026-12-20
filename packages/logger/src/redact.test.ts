import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { REDACTED, createLogger, isSensitiveKey, redactString, redactValue } from './index';

function createMemoryDestination(): { stream: Writable; lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0),
  };
}

describe('@atlas/logger redaction', () => {
  it('redacts GitHub tokens, auth headers, PEM keys, API keys, and DB URLs in strings', () => {
    const sample = [
      'ghp_' + '1234567890abcdef123456',
      'github_pat_abcdef1234567890_XYZ',
      'Bearer superSecretJwtToken123',
      'https://atlas:mySuperSecretDbPass@db.internal.example:8443/atlas',
      'redis://:redis_pw_999@127.0.0.1:6379',
      'sk-' + 'abcdefghijklmnopqrstuvwxyz',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\n-----END PRIVATE KEY-----',
    ].join(' | ');

    const scrubbed = redactString(sample);
    expect(scrubbed).not.toContain('ghp_' + '1234567890abcdef123456');
    expect(scrubbed).not.toContain('github_pat_abcdef1234567890_XYZ');
    expect(scrubbed).not.toContain('superSecretJwtToken123');
    expect(scrubbed).not.toContain('mySuperSecretDbPass');
    expect(scrubbed).not.toContain('redis_pw_999');
    expect(scrubbed).not.toContain('sk-' + 'abcdefghijklmnopqrstuvwxyz');
    expect(scrubbed).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQ');
    expect(scrubbed).toContain('https://atlas:[REDACTED]@db.internal.example:8443/atlas');
    expect(scrubbed).toContain('redis://:[REDACTED]@127.0.0.1:6379');
  });

  it('redacts sensitive object keys and source code content when logging', () => {
    const { stream, lines } = createMemoryDestination();
    const logger = createLogger({ service: 'test-service', level: 'info', destination: stream });

    logger.info(
      {
        workspaceId: 'ws_123',
        accessToken: 'gho_' + 'secret_token_value',
        headers: {
          authorization: 'Bearer top_secret_bearer_token',
        },
        file: {
          path: 'src/auth.ts',
          sourceContent: 'export const API_KEY = "do-not-log-source";',
        },
      },
      'Processing request with https://atlas:pw12345@service.internal.example:8443/atlas',
    );

    const output = lines().join('\n');
    expect(output).toContain('"service":"test-service"');
    expect(output).toContain('"workspaceId":"ws_123"');
    expect(output).toContain('"path":"src/auth.ts"');
    expect(output).not.toContain('gho_' + 'secret_token_value');
    expect(output).not.toContain('top_secret_bearer_token');
    expect(output).not.toContain('do-not-log-source');
    expect(output).not.toContain('pw12345');
    expect(output).toContain(REDACTED);
  });

  it('handles circular references and Error instances safely', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const redacted = redactValue(circular) as Record<string, unknown>;
    expect(redacted.self).toBe('[Circular]');

    const err = new Error('Connection failed for redis://default:secretPass@127.0.0.1:6379');
    const redactedErr = redactValue(err) as { message: string };
    expect(redactedErr.message).not.toContain('secretPass');
    expect(redactedErr.message).toContain(REDACTED);
  });

  it('redacts nested secret keys across separators and preserves benign metadata keys', () => {
    const sensitiveKeys = [
      'x-api-key',
      'my_api_key',
      'aws_secret_access_key',
      'credential',
      'credentials',
      'db_passwd',
      'service.private.key',
      'signing_secret_key',
      'api_key_header',
      'user:auth/token:v2',
      'oauth_access_token_id',
      'refresh_token_family',
      'session_secret_previous',
      'oauth_credential',
    ];

    for (const key of sensitiveKeys) {
      expect(isSensitiveKey(key)).toBe(true);
    }

    const benignKeys = ['tokenCount', 'author', 'keyName', 'publicKeyId', 'workspaceId', 'status'];
    for (const key of benignKeys) {
      expect(isSensitiveKey(key)).toBe(false);
    }

    const payload = {
      metadata: {
        tokenCount: 42,
        author: 'alice',
        keyName: 'primary-ed25519',
        publicKeyId: 'pk_123',
        nested: {
          'x-api-key': 'secret-x-api-key',
          my_api_key: 'secret-my-api-key',
          aws_secret_access_key: 'secret-aws-key',
          credential: 'secret-credential',
          credentials: { username: 'admin', pass: 'raw' },
          user_auth_token_v2: 'secret-auth-token',
          session_secret_prev: 'secret-session',
          note: 'safe metadata note',
        },
      },
    };

    const redacted = redactValue(payload) as {
      metadata: {
        tokenCount: number;
        author: string;
        keyName: string;
        publicKeyId: string;
        nested: Record<string, unknown>;
      };
    };

    expect(redacted.metadata.tokenCount).toBe(42);
    expect(redacted.metadata.author).toBe('alice');
    expect(redacted.metadata.keyName).toBe('primary-ed25519');
    expect(redacted.metadata.publicKeyId).toBe('pk_123');
    expect(redacted.metadata.nested['x-api-key']).toBe(REDACTED);
    expect(redacted.metadata.nested.my_api_key).toBe(REDACTED);
    expect(redacted.metadata.nested.aws_secret_access_key).toBe(REDACTED);
    expect(redacted.metadata.nested.credential).toBe(REDACTED);
    expect(redacted.metadata.nested.credentials).toBe(REDACTED);
    expect(redacted.metadata.nested.user_auth_token_v2).toBe(REDACTED);
    expect(redacted.metadata.nested.session_secret_prev).toBe(REDACTED);
    expect(redacted.metadata.nested.note).toBe('safe metadata note');
  });
});
