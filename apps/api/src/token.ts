import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';

/** Returns a new token for a pod. Only its hash is ever stored. */
export function createToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Returns the hash that stands for a token in the database. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Returns whether a stored hash, which is null once the token is revoked, is this one. */
export function isSameHash(stored: string | null, hash: string): stored is string {
  return stored !== null && timingSafeEqual(Buffer.from(stored), Buffer.from(hash));
}
