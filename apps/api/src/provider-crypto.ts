import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import type {ProviderId} from '@sofa/contract';
import {z} from 'zod';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

const StoredProviderCredentialSchema = z.object({
  access: z.string(),
  /** The refresh token alone, without the projects of `google`. */
  refresh: z.string(),
  /** The client that `openai` issued for this login. */
  clientId: z.string().optional(),
  /** The rights that `openai` gave. */
  scopes: z.array(z.string()).optional(),
  /** The projects of `google`, always as `<projectId>|<managedProjectId>`. */
  projectSegments: z.string().optional(),
});
/** The secrets of a login, and what a refresh or a pod needs with them. */
export type StoredProviderCredential = z.infer<typeof StoredProviderCredentialSchema>;

/** An error thrown when a stored credential cannot be decrypted. Never has any part of it. */
export class CredentialDecryptionError extends Error {
  override readonly name = 'CredentialDecryptionError';
}

/**
 * Returns the key in `SOFA_TOKEN_ENCRYPTION_KEY`, or null if it is not set.
 *
 * @throws {Error} If it is not valid. The message never contains it.
 */
export function parseTokenEncryptionKey(value = ''): Buffer | null {
  if (value === '') {
    return null;
  }
  if (!KEY_PATTERN.test(value)) {
    throw new Error(
      'Invalid SOFA_TOKEN_ENCRYPTION_KEY: it must be 64 hexadecimal characters (32 bytes)',
    );
  }
  return Buffer.from(value, 'hex');
}

/** Encrypts a credential, so that it can only be decrypted as one of the same provider. */
export function encryptCredential(
  key: Buffer,
  provider: ProviderId,
  credential: StoredProviderCredential,
): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, {authTagLength: TAG_LENGTH});
  cipher.setAAD(additionalData(provider));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credential), 'utf8'),
    cipher.final(),
  ]);
  const parts = [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url'));
  return [VERSION, ...parts].join(':');
}

/**
 * Decrypts what `encryptCredential` returned.
 *
 * @throws {CredentialDecryptionError} If the key or provider is another one, or anything was changed.
 */
export function decryptCredential(
  key: Buffer,
  provider: ProviderId,
  encrypted: string,
): StoredProviderCredential {
  const [version, ...parts] = encrypted.split(':');
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, 'base64url'));
  if (
    version !== VERSION ||
    parts.length !== 3 ||
    iv?.length !== IV_LENGTH ||
    tag?.length !== TAG_LENGTH ||
    !ciphertext
  ) {
    throw new CredentialDecryptionError('The stored credential has an unknown format');
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {authTagLength: TAG_LENGTH});
  decipher.setAAD(additionalData(provider));
  decipher.setAuthTag(tag);
  try {
    const json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return StoredProviderCredentialSchema.parse(JSON.parse(json));
  } catch {
    // Without the cause, which could quote the credential
    throw new CredentialDecryptionError('The stored credential cannot be decrypted');
  }
}

/** Returns the data that ties a ciphertext to its provider, and so to its row. */
function additionalData(provider: ProviderId): Buffer {
  return Buffer.from(`sofa:provider-token:v1:${provider}`);
}
