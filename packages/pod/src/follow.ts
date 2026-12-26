import {setTimeout as sleep} from 'node:timers/promises';

/** The time a request that the control plane holds can take: more than the 25 seconds it does. */
export const POLL_TIMEOUT_MS = 35_000;

/** An error thrown when the control plane no longer accepts the workspace's token. */
export class RevokedTokenError extends Error {
  override readonly name = 'RevokedTokenError';
}

/** The times and the end of a loop that follows the control plane. */
export interface FollowOptions {
  /** The time to wait after a first failure, which doubles with each other one. */
  minRetryMs?: number;
  maxRetryMs?: number;
  /** The signal to stop. */
  signal?: AbortSignal;
}

/**
 * Runs `step` again and again, which waits for something of the control plane, and waits longer after
 * each failure. Ends once it throws a `RevokedTokenError` or `signal` aborts. Only logs an error if it
 * is not the same as the last one. `subject` says there what the steps follow.
 */
export async function followControlPlane(
  subject: string,
  step: () => Promise<void>,
  {minRetryMs = 1_000, maxRetryMs = 15_000, signal}: FollowOptions = {},
): Promise<void> {
  let retryMs = minRetryMs;
  let lastError: string | null = null;
  while (!signal?.aborted) {
    try {
      await step();
      retryMs = minRetryMs;
      lastError = null;
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      if (error instanceof RevokedTokenError) {
        console.error(`Stopped following the ${subject}`, error);
        return;
      }
      if (String(error) !== lastError) {
        console.error(`Could not follow the ${subject}`, error);
        lastError = String(error);
      }
      await sleep(retryMs, undefined, {signal}).catch(() => undefined);
      retryMs = Math.min(retryMs * 2, maxRetryMs);
    }
  }
}
