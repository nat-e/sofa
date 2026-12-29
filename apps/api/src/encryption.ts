import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import type {z} from 'zod';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/** An error thrown when a stored value cannot be decrypted. Never has any part of it. */
export class DecryptionError extends Error {
  override readonly name = 'DecryptionError';
}

/**
 * Returns the key in `SOFA_TOKEN_ENCRYPTION_KEY`.
 *
 * @throws {Error} If it is missing or not valid. The message never contains it.
 */
export function parseEncryptionKey(value = ''): Buffer {
  if (!KEY_PATTERN.test(value)) {
    throw new Error(
      'Invalid SOFA_TOKEN_ENCRYPTION_KEY: it must be 64 hexadecimal characters (32 bytes)',
    );
  }
  return Buffer.from(value, 'hex');
}

/**
 * Encrypts a value as JSON, so that it can only be decrypted as that of the same row. `row` is a name
 * that no other row shares, in any table.
 */
export function encrypt(key: Buffer, row: string, value: object | string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, {authTagLength: TAG_LENGTH});
  cipher.setAAD(additionalData(row));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url'));
  return [VERSION, ...parts].join(':');
}

/**
 * Decrypts what `encrypt` returned, which `schema` describes.
 *
 * @throws {DecryptionError} If the key or row is another one, or anything was changed.
 */
export function decrypt<Schema extends z.ZodType>(
  key: Buffer,
  row: string,
  encrypted: string,
  schema: Schema,
): z.infer<Schema> {
  const [version, ...parts] = encrypted.split(':');
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, 'base64url'));
  if (
    version !== VERSION ||
    parts.length !== 3 ||
    iv?.length !== IV_LENGTH ||
    tag?.length !== TAG_LENGTH ||
    !ciphertext
  ) {
    throw new DecryptionError('The stored value has an unknown format');
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {authTagLength: TAG_LENGTH});
  decipher.setAAD(additionalData(row));
  decipher.setAuthTag(tag);
  try {
    const json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return schema.parse(JSON.parse(json));
  } catch {
    // Without the cause, which could quote the value
    throw new DecryptionError('The stored value cannot be decrypted');
  }
}

/** Returns the data that ties a ciphertext to its row. */
function additionalData(row: string): Buffer {
  return Buffer.from(`sofa:${row}`);
}
