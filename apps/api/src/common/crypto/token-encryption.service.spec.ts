import { randomBytes } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { loadApiEnv } from '../../config/env.schema';
import { TokenEncryptionService } from './token-encryption.service';

describe('TokenEncryptionService', () => {
  const keyV1Base64 = randomBytes(32).toString('base64');
  const keyV2Hex = randomBytes(32).toString('hex');

  it('encrypts and decrypts tokens using AES-256-GCM with workspace AAD isolation', () => {
    const env = loadApiEnv({
      TOKEN_ENCRYPTION_KEY: keyV1Base64,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
    });
    const service = new TokenEncryptionService(env);

    const encrypted = service.encrypt('gho_' + 'super_secret_token_123', 'ws_alpha');
    expect(encrypted.keyVersion).toBe('v1');
    expect(encrypted.ciphertext.startsWith('enc:v1:v1:')).toBe(true);
    expect(encrypted.ciphertext).not.toContain('gho_' + 'super_secret_token_123');

    expect(service.decrypt(encrypted.ciphertext, 'ws_alpha')).toBe('gho_' + 'super_secret_token_123');

    expect(() => service.decrypt(encrypted.ciphertext)).toThrow();
    expect(() => service.decrypt(encrypted.ciphertext, 'ws_beta')).toThrow();
  });

  it('detects ciphertext tampering', () => {
    const env = loadApiEnv({
      TOKEN_ENCRYPTION_KEY: keyV1Base64,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
    });
    const service = new TokenEncryptionService(env);
    const { ciphertext } = service.encrypt('ghs_' + 'installation_token', 'ws_1');

    const parts = ciphertext.split(':');
    const lastPart = parts[5]!;
    const flipped = (lastPart[0] === 'A' ? 'B' : 'A') + lastPart.slice(1);
    const tampered = [...parts.slice(0, 5), flipped].join(':');

    expect(() => service.decrypt(tampered, 'ws_1')).toThrow();
  });

  it('supports key rotation from historical key versions in TOKEN_ENCRYPTION_KEYS_JSON', () => {
    const envV1 = loadApiEnv({
      TOKEN_ENCRYPTION_KEY: keyV1Base64,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v1',
    });
    const serviceV1 = new TokenEncryptionService(envV1);
    const legacy = serviceV1.encrypt('gho_' + 'legacy_token', 'ws_rotate');

    const envV2 = loadApiEnv({
      TOKEN_ENCRYPTION_KEY: keyV2Hex,
      TOKEN_ENCRYPTION_KEY_VERSION: 'v2',
      TOKEN_ENCRYPTION_KEYS_JSON: JSON.stringify({ v1: keyV1Base64 }),
    });
    const serviceV2 = new TokenEncryptionService(envV2);

    expect(serviceV2.decrypt(legacy.ciphertext, 'ws_rotate')).toBe('gho_' + 'legacy_token');

    const rotated = serviceV2.rotate(legacy.ciphertext, 'ws_rotate');
    expect(rotated.rotated).toBe(true);
    expect(rotated.keyVersion).toBe('v2');
    expect(rotated.ciphertext.startsWith('enc:v1:v2:')).toBe(true);
    expect(serviceV2.decrypt(rotated.ciphertext, 'ws_rotate')).toBe('gho_' + 'legacy_token');

    const noop = serviceV2.rotate(rotated.ciphertext, 'ws_rotate');
    expect(noop.rotated).toBe(false);
    expect(noop.ciphertext).toBe(rotated.ciphertext);
  });

  it('fails closed with ServiceUnavailableException when TOKEN_ENCRYPTION_KEY is missing or invalid', () => {
    const missingService = new TokenEncryptionService(loadApiEnv({}));
    expect(() => missingService.encrypt('secret')).toThrow(ServiceUnavailableException);
    expect(() => missingService.decrypt('enc:v1:v1:a:b:c')).toThrow(ServiceUnavailableException);

    const invalidService = new TokenEncryptionService(
      loadApiEnv({ TOKEN_ENCRYPTION_KEY: 'too-short' }),
    );
    expect(() => invalidService.encrypt('secret')).toThrow(ServiceUnavailableException);
  });
});
