import {randomBytes} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {
  CredentialDecryptionError,
  decryptCredential,
  encryptCredential,
  parseTokenEncryptionKey,
  type StoredProviderCredential,
} from './provider-crypto.ts';

const KEY = randomBytes(32);
const CREDENTIAL: StoredProviderCredential = {
  access: 'secret-access',
  refresh: 'secret-refresh',
  clientId: 'app_1',
  scopes: ['openid'],
};

/** Returns an encrypted credential, after a change to one of its four parts. */
function encryptedWith(index: number, change: (part: string) => string): string {
  const parts = encryptCredential(KEY, 'openai', CREDENTIAL).split(':');
  return parts.map((part, position) => (position === index ? change(part) : part)).join(':');
}

/** Changes the first byte of a part. */
function tamper(part: string): string {
  const bytes = Buffer.from(part, 'base64url');
  bytes.writeUInt8(bytes.readUInt8() ^ 1);
  return bytes.toString('base64url');
}

/** Changes the number of bytes of a part. */
function resize(length: number): (part: string) => string {
  return part => Buffer.concat([Buffer.from(part, 'base64url')], length).toString('base64url');
}

describe('parseTokenEncryptionKey', () => {
  it('returns the 32 bytes', () => {
    expect(parseTokenEncryptionKey(KEY.toString('hex'))).toEqual(KEY);
    expect(parseTokenEncryptionKey(KEY.toString('hex').toUpperCase())).toEqual(KEY);
  });

  it.each([undefined, ''])('returns null for %j', value => {
    expect(parseTokenEncryptionKey(value)).toBeNull();
  });

  it.each(['ab'.repeat(31), 'ab'.repeat(33), 'xy'.repeat(32), ` ${'ab'.repeat(32)}`])(
    'refuses %j without showing it',
    value => {
      expect(() => parseTokenEncryptionKey(value)).toThrow(
        /^Invalid SOFA_TOKEN_ENCRYPTION_KEY: it must be 64 hexadecimal characters \(32 bytes\)$/,
      );
    },
  );
});

describe('decryptCredential', () => {
  it('returns what was encrypted', () => {
    const encrypted = encryptCredential(KEY, 'openai', CREDENTIAL);

    expect(encrypted).toMatch(/^v1:[\w-]{16}:[\w-]{22}:[\w-]+$/);
    expect(decryptCredential(KEY, 'openai', encrypted)).toEqual(CREDENTIAL);
  });

  it.each<[string, string]>([
    ['another version', encryptedWith(0, () => 'v2')],
    ['a short IV', encryptedWith(1, resize(11))],
    ['a long IV', encryptedWith(1, resize(16))],
    ['another IV', encryptedWith(1, tamper)],
    ['a short tag', encryptedWith(2, resize(12))],
    ['a long tag', encryptedWith(2, resize(17))],
    ['another tag', encryptedWith(2, tamper)],
    ['another ciphertext', encryptedWith(3, tamper)],
    ['a missing part', encryptedWith(3, () => '').slice(0, -1)],
    ['an additional part', `${encryptCredential(KEY, 'openai', CREDENTIAL)}:AAAA`],
    ['nothing', ''],
  ])('refuses %s', (_name, encrypted) => {
    expect(() => decryptCredential(KEY, 'openai', encrypted)).toThrow(CredentialDecryptionError);
  });

  it('refuses another key, and the credential of another provider', () => {
    const encrypted = encryptCredential(KEY, 'openai', CREDENTIAL);

    expect(() => decryptCredential(randomBytes(32), 'openai', encrypted)).toThrow(
      CredentialDecryptionError,
    );
    expect(() => decryptCredential(KEY, 'google', encrypted)).toThrow(CredentialDecryptionError);
  });
});

it('never uses an IV twice', () => {
  const ivs = Array.from({length: 1_000}, () =>
    encryptCredential(KEY, 'openai', CREDENTIAL).split(':').at(1),
  );

  expect(new Set(ivs).size).toBe(1_000);
});
