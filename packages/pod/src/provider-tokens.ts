import {randomBytes} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {
  ErrorEnvelopeSchema,
  type PodProviderTokensResponse,
  PodProviderTokensResponseSchema,
  ProviderIdSchema,
} from '@sofa/contract';
import {z} from 'zod';
import {fetchAsWorkspace} from './agent.ts';
import {
  type FollowOptions,
  followControlPlane,
  POLL_TIMEOUT_MS,
  RevokedTokenError,
} from './follow.ts';
import {parseJson} from './protocol.ts';

/** The time the first tokens can take: less than the 20 seconds that `boot.ts` waits for them. */
const FIRST_SYNC_TIMEOUT_MS = 15_000;
/** The time each try has: more than the 8 seconds for which the control plane refreshes them. */
const FIRST_SYNC_TRY_TIMEOUT_MS = 10_000;
const FIRST_SYNC_TRIES = 2;
const FIRST_SYNC_RETRY_MS = 500;

const JsonObjectSchema = z.record(z.string(), z.unknown());

/** An error thrown when the control plane keeps no logins, as it has no key to encrypt them. */
class NoProviderLoginsError extends Error {
  override readonly name = 'NoProviderLoginsError';
}

interface FollowerOptions extends FollowOptions {
  apiUrl: string;
  /** The workspace's token. */
  token: string;
  /** The folder that has Pi's config. */
  home: string;
}

/**
 * Keeps the access tokens of the model subscriptions in Pi's `auth.json`, which Pi reads again for each
 * request. The file keeps its last tokens while the control plane does not answer.
 */
export class ProviderTokenFollower {
  private readonly options: FollowerOptions;
  /** The `ETag` of the tokens in the file, once it has some of this start. */
  private etag?: string;
  /** The first sync that runs or that succeeded, so that a failed one can be tried again. */
  private firstSync?: Promise<void>;

  constructor(options: FollowerOptions) {
    this.options = options;
  }

  /**
   * Waits until the file has the tokens of this start, or the control plane has none.
   *
   * @throws {Error} If the control plane does not give them in time. Another call or `follow` tries again.
   */
  sync(): Promise<void> {
    if (this.etag !== undefined) {
      return Promise.resolve();
    }
    this.firstSync ??= this.syncFirst().catch((error: Error) => {
      this.firstSync = undefined;
      throw error;
    });
    return this.firstSync;
  }

  /** Writes the tokens at each change. Ends once the token is revoked or the signal aborts. */
  async follow(): Promise<void> {
    await this.sync().catch((error: Error) => {
      console.error('Could not get the provider tokens', error);
    });
    await followControlPlane(
      'provider tokens',
      () => this.update('?wait=1', POLL_TIMEOUT_MS, this.options.signal),
      this.options,
    );
  }

  private async syncFirst(): Promise<void> {
    const timeout = AbortSignal.timeout(FIRST_SYNC_TIMEOUT_MS);
    const {signal: stop} = this.options;
    const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
    for (let tryCount = 1; ; tryCount++) {
      try {
        await this.update('', FIRST_SYNC_TRY_TIMEOUT_MS, signal);
        return;
      } catch (error) {
        if (error instanceof NoProviderLoginsError) {
          return;
        }
        if (error instanceof RevokedTokenError || tryCount === FIRST_SYNC_TRIES) {
          throw error;
        }
        await sleep(FIRST_SYNC_RETRY_MS, undefined, {signal});
      }
    }
  }

  /** Asks for the tokens, and writes them unless the file has them already. */
  private async update(query: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const {apiUrl, token, home} = this.options;
    const response = await fetchAsWorkspace(`${apiUrl}/internal/provider-tokens${query}`, token, {
      method: 'GET',
      headers: this.etag === undefined ? {} : {'if-none-match': this.etag},
      timeoutMs,
      signal,
    });
    const answer = parseJson(await response.text());
    if (response.status === 304) {
      return;
    }
    if (!response.ok) {
      const code = ErrorEnvelopeSchema.safeParse(answer).data?.error.code;
      if (code === 'PROVIDER_TOKENS_NOT_CONFIGURED') {
        throw new NoProviderLoginsError('The control plane has no key for provider logins');
      }
      const message = `The control plane answered HTTP ${response.status}`;
      throw response.status === 401 ? new RevokedTokenError(message) : new Error(message);
    }

    const tokens = PodProviderTokensResponseSchema.safeParse(answer).data;
    if (!tokens) {
      throw new Error('The control plane answered without valid provider tokens');
    }
    writeAuthFile(join(home, '.pi/agent'), tokens);
    this.etag = response.headers.get('etag') ?? undefined;
  }
}

/**
 * Replaces the subscriptions in the `auth.json` of a folder in one step, so that Pi never reads a part
 * of it. Keeps what the file has for other providers.
 */
function writeAuthFile(folder: string, {providers}: PodProviderTokensResponse): void {
  const path = join(folder, 'auth.json');
  mkdirSync(folder, {recursive: true, mode: 0o700});
  const previous = readIfExists(path);
  const previousEntries = JsonObjectSchema.safeParse(parseJson(previous)).data ?? {};
  const managedNames = new Set<string>(ProviderIdSchema.options);
  const others = Object.entries(previousEntries).filter(([name]) => !managedNames.has(name));
  const next = `${JSON.stringify({...Object.fromEntries(others), ...providers}, null, 2)}\n`;
  if (next === previous) {
    return;
  }

  const temporaryPath = join(
    folder,
    `.auth.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(temporaryPath, next, {mode: 0o600});
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, {force: true});
    throw error;
  }
}

/** Returns the text of a file, or an empty one if it does not exist. */
function readIfExists(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}
