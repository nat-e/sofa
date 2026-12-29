import {randomBytes} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {DecryptionError, decrypt, encrypt, parseEncryptionKey} from './encryption.ts';

const KEY = randomBytes(32);
const CredentialSchema = z.object({access: z.string(), scopes: z.array(z.string())});
const CREDENTIAL = {access: 'secret-access', scopes: ['openid']};

/** Returns an encrypted credential, after a change to one of its four parts. */
function encryptedWith(index: number, change: (part: string) => string): string {
  const parts = encrypt(KEY, 'login:1', CREDENTIAL).split(':');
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

describe('parseEncryptionKey', () => {
  it('returns the 32 bytes', () => {
    expect(parseEncryptionKey(KEY.toString('hex'))).toEqual(KEY);
    expect(parseEncryptionKey(KEY.toString('hex').toUpperCase())).toEqual(KEY);
  });

  it.each([
    undefined,
    '',
    'ab'.repeat(31),
    'ab'.repeat(33),
    'xy'.repeat(32),
    ` ${'ab'.repeat(32)}`,
  ])('refuses %j without showing it', value => {
    expect(() => parseEncryptionKey(value)).toThrow(
      /^Invalid SOFA_TOKEN_ENCRYPTION_KEY: it must be 64 hexadecimal characters \(32 bytes\)$/,
    );
  });
});

describe('decrypt', () => {
  it('returns what was encrypted', () => {
    const encrypted = encrypt(KEY, 'login:1', CREDENTIAL);

    expect(encrypted).toMatch(/^v1:[\w-]{16}:[\w-]{22}:[\w-]+$/);
    expect(decrypt(KEY, 'login:1', encrypted, CredentialSchema)).toEqual(CREDENTIAL);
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
    ['an additional part', `${encrypt(KEY, 'login:1', CREDENTIAL)}:AAAA`],
    ['nothing', ''],
  ])('refuses %s', (_name, encrypted) => {
    expect(() => decrypt(KEY, 'login:1', encrypted, CredentialSchema)).toThrow(DecryptionError);
  });

  it('refuses another key, and another row', () => {
    const encrypted = encrypt(KEY, 'login:1', CREDENTIAL);

    expect(() => decrypt(randomBytes(32), 'login:1', encrypted, CredentialSchema)).toThrow(
      DecryptionError,
    );
    expect(() => decrypt(KEY, 'login:2', encrypted, CredentialSchema)).toThrow(DecryptionError);
  });
});

it('refuses a credential of another kind, without showing it', () => {
  const encrypted = encrypt(KEY, 'login:1', {secret: 'secret'});

  expect(() => decrypt(KEY, 'login:1', encrypted, CredentialSchema)).toThrow(
    /^The stored value cannot be decrypted$/,
  );
});

it('never uses an IV twice', () => {
  const ivs = Array.from({length: 1_000}, () =>
    encrypt(KEY, 'login:1', CREDENTIAL).split(':').at(1),
  );

  expect(new Set(ivs).size).toBe(1_000);
});
