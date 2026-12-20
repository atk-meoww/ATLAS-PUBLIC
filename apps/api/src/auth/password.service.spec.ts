import { describe, expect, it } from 'vitest';
import { PasswordService } from './password.service';

describe('PasswordService', () => {
  const passwordService = new PasswordService();

  it('hashes passwords with scrypt parameters and a unique 16-byte random salt', async () => {
    const hashA = await passwordService.hashPassword('correct-horse-battery-staple');
    const hashB = await passwordService.hashPassword('correct-horse-battery-staple');

    expect(hashA).not.toBe(hashB);

    const parts = hashA.split('$');
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('scrypt');
    expect(parts[1]).toBe('16384');
    expect(parts[2]).toBe('8');
    expect(parts[3]).toBe('1');
    expect(Buffer.from(parts[4]!, 'hex').length).toBe(16);
    expect(Buffer.from(parts[5]!, 'hex').length).toBe(64);
  });

  it('verifies matching passwords and rejects non-matching passwords', async () => {
    const storedHash = await passwordService.hashPassword('S3cur3!Passphrase');

    await expect(passwordService.verifyPassword('S3cur3!Passphrase', storedHash)).resolves.toBe(
      true,
    );
    await expect(passwordService.verifyPassword('wrong-password', storedHash)).resolves.toBe(false);
  });

  it('rejects malformed or tampered stored hashes safely', async () => {
    await expect(passwordService.verifyPassword('anything', 'invalid-hash')).resolves.toBe(false);
    await expect(
      passwordService.verifyPassword('anything', 'scrypt$16384$8$1$nothex$nothex'),
    ).resolves.toBe(false);
    await expect(passwordService.hashPassword('')).rejects.toThrow();
  });
});
