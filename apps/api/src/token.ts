import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';

/** Returns a new token for a pod. Only its hash is ever stored. */
export function createToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Returns the hash that stands for a token in the database. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Returns whether a stored token or hash, which is null once it is revoked, is the given one. The time
 * this takes does not tell how much of them is equal.
 */
export function isSameToken(stored: string | null, given: string): stored is string {
  if (stored === null) {
    return false;
  }
  const a = Buffer.from(stored);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
