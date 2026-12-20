import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const CIPHERTEXT_PREFIX = 'enc:v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;

export class TokenEncryptionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenEncryptionConfigError';
  }
}

export interface EncryptedTokenPayload {
  ciphertext: string;
  keyVersion: string;
}

export interface WorkerTokenEncryptionOptions {
  tokenEncryptionKey?: string;
  tokenEncryptionKeyVersion?: string;
  tokenEncryptionKeys?: Record<string, string>;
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
 * Worker-side AES-256-GCM encryption/decryption helper matching apps/api TokenEncryptionService
 * (`enc:v1:<keyVersion>:<iv>:<tag>:<data>` + workspace AAD + keyVersion rotation fallback).
 */
export class WorkerTokenEncryption {
  private readonly tokenEncryptionKey?: string;
  private readonly tokenEncryptionKeyVersion: string;
  private readonly tokenEncryptionKeys: Record<string, string>;

  constructor(options: WorkerTokenEncryptionOptions) {
    this.tokenEncryptionKey = options.tokenEncryptionKey;
    this.tokenEncryptionKeyVersion = options.tokenEncryptionKeyVersion ?? 'v1';
    this.tokenEncryptionKeys = options.tokenEncryptionKeys ?? {};
  }

  private getActiveKey(): { keyVersion: string; key: Buffer } {
    const activeKey = parseEncryptionKey(this.tokenEncryptionKey);
    if (!activeKey) {
      throw new TokenEncryptionConfigError('Token encryption is not configured');
    }
    return {
      keyVersion: this.tokenEncryptionKeyVersion,
      key: activeKey,
    };
  }

  private resolveKeyForVersion(keyVersion: string): Buffer {
    const active = this.getActiveKey();
    if (keyVersion === active.keyVersion) {
      return active.key;
    }

    const historicalRaw = this.tokenEncryptionKeys[keyVersion];
    const historicalKey = parseEncryptionKey(historicalRaw);
    if (!historicalKey) {
      throw new TokenEncryptionConfigError(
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
}
