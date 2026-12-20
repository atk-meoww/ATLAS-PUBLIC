import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;
const HASH_PREFIX = 'scrypt';

function deriveKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/**
 * Hashes and verifies passwords using Node.js scrypt and constant-time comparison.
 */
@Injectable()
export class PasswordService {
  /**
   * Hashes a plaintext password with a random 16-byte salt and scrypt (N=16384, r=8, p=1).
   */
  async hashPassword(password: string): Promise<string> {
    if (password.length === 0) {
      throw new Error('Password must not be empty');
    }

    const salt = randomBytes(SALT_BYTES);
    const derived = await deriveKey(password, salt, SCRYPT_KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });

    return [
      HASH_PREFIX,
      String(SCRYPT_N),
      String(SCRYPT_R),
      String(SCRYPT_P),
      salt.toString('hex'),
      derived.toString('hex'),
    ].join('$');
  }

  /**
   * Verifies a plaintext password against a stored scrypt hash in constant time.
   */
  async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== HASH_PREFIX) {
      return false;
    }

    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const saltHex = parts[4];
    const hashHex = parts[5];

    if (
      !Number.isInteger(n) ||
      n <= 1 ||
      !Number.isInteger(r) ||
      r <= 0 ||
      !Number.isInteger(p) ||
      p <= 0 ||
      !saltHex ||
      !hashHex ||
      !/^[0-9a-f]+$/i.test(saltHex) ||
      !/^[0-9a-f]+$/i.test(hashHex)
    ) {
      return false;
    }

    const salt = Buffer.from(saltHex, 'hex');
    const expectedKey = Buffer.from(hashHex, 'hex');
    if (salt.length === 0 || expectedKey.length === 0) {
      return false;
    }

    const derived = await deriveKey(password, salt, expectedKey.length, { N: n, r, p });
    if (derived.length !== expectedKey.length) {
      return false;
    }

    return timingSafeEqual(derived, expectedKey);
  }
}
