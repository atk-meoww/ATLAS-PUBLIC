import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { API_ENV_TOKEN } from '../tokens';
import type { ApiEnvConfig } from '../../config/env.schema';

const CIPHERTEXT_PREFIX = 'enc:v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;

export interface EncryptedTokenPayload {
  ciphertext: string;
  keyVersion: string;
}

export interface RotatedTokenPayload extends EncryptedTokenPayload {
  rotated: boolean;
}

function parseEncryptionKey(rawKey: string | undefined): Buffer | null {
  if (!rawKey) {
    return null;
  }

  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const hexBuf = Buffer.from(trimmed, 'hex');
    return hexBuf.length === AES_256_KEY_BYTES ? hexBuf : null;
  }

  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const base64Buf = Buffer.from(normalized, 'base64');
    if (base64Buf.length === AES_256_KEY_BYTES) {
      return base64Buf;
    }
  }

  return null;
}

/**
 * Provides AES-256-GCM at-rest encryption and key-rotation support for OAuth and installation tokens.
 * Fails closed with ServiceUnavailableException when encryption keys are missing or invalid.
 */
@Injectable()
export class TokenEncryptionService {
  constructor(@Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig) {}

  private getActiveKey(): { keyVersion: string; key: Buffer } {
    const activeKey = parseEncryptionKey(this.env.tokenEncryptionKey);
    if (!activeKey) {
      throw new ServiceUnavailableException('Token encryption is not configured');
    }
    return {
      keyVersion: this.env.tokenEncryptionKeyVersion,
      key: activeKey,
    };
  }

  private resolveKeyForVersion(keyVersion: string): Buffer {
    const active = this.getActiveKey();
    if (keyVersion === active.keyVersion) {
      return active.key;
    }

    const historicalRaw = this.env.tokenEncryptionKeys[keyVersion];
    const historicalKey = parseEncryptionKey(historicalRaw);
    if (!historicalKey) {
      throw new ServiceUnavailableException(
        `Token encryption key for version "${keyVersion}" is not available`,
      );
    }
    return historicalKey;
  }

  encrypt(plaintext: string, aad?: string): EncryptedTokenPayload {
    const { keyVersion, key } = this.getActiveKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });

    if (aad !== undefined && aad.length > 0) {
      cipher.setAAD(Buffer.from(aad, 'utf8'));
    }

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const ciphertext = [
      CIPHERTEXT_PREFIX,
      keyVersion,
      iv.toString('base64url'),
      authTag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');

    return {
      ciphertext,
      keyVersion,
    };
  }

  decrypt(ciphertext: string, aad?: string): string {
    this.getActiveKey();

    const parts = ciphertext.split(':');
    if (parts.length !== 6 || parts[0] !== 'enc' || parts[1] !== 'v1') {
      throw new Error('Malformed encrypted token payload');
    }

    const keyVersion = parts[2];
    const ivB64 = parts[3];
    const tagB64 = parts[4];
    const dataB64 = parts[5];

    if (!keyVersion || !ivB64 || !tagB64 || !dataB64) {
      throw new Error('Malformed encrypted token payload');
    }

    const key = this.resolveKeyForVersion(keyVersion);
    const iv = Buffer.from(ivB64, 'base64url');
    const authTag = Buffer.from(tagB64, 'base64url');
    const encryptedData = Buffer.from(dataB64, 'base64url');

    if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
      throw new Error('Invalid encrypted token metadata lengths');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAuthTag(authTag);

    if (aad !== undefined && aad.length > 0) {
      decipher.setAAD(Buffer.from(aad, 'utf8'));
    }

    const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
    return decrypted.toString('utf8');
  }

  rotate(ciphertext: string, aad?: string): RotatedTokenPayload {
    const active = this.getActiveKey();
    const parts = ciphertext.split(':');
    if (parts.length !== 6 || parts[0] !== 'enc' || parts[1] !== 'v1') {
      throw new Error('Malformed encrypted token payload');
    }

    const currentVersion = parts[2];
    if (!currentVersion) {
      throw new Error('Malformed encrypted token payload');
    }

    if (currentVersion === active.keyVersion) {
      return {
        ciphertext,
        keyVersion: active.keyVersion,
        rotated: false,
      };
    }

    const plaintext = this.decrypt(ciphertext, aad);
    const reEncrypted = this.encrypt(plaintext, aad);
    return {
      ciphertext: reEncrypted.ciphertext,
      keyVersion: reEncrypted.keyVersion,
      rotated: true,
    };
  }
}
