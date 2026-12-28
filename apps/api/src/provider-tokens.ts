import {createHash, randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {
  type PodProviderCredential,
  type PodProviderTokensResponse,
  type ProviderId,
  ProviderIdSchema,
  type ProviderStatus,
  type UpsertProviderCredentialsRequest,
  type ValidationDetail,
} from '@sofa/contract';
import {OPENAI_DIRECT_SCOPE} from '@sofa/contract/oauth';
import {type Database, DatabaseUnavailableError, PROVIDER_REFRESH_LOCKS} from './database.ts';
import {log} from './log.ts';
import {
  CredentialDecryptionError,
  decryptCredential,
  encryptCredential,
} from './provider-crypto.ts';
import {
  type RefreshOutcome,
  refreshCredential,
  type StoredProviderCredential,
  StoredProviderCredentialSchema,
} from './provider-refresh.ts';

const MINUTE_MS = 60_000;

/** The life an access token has left when it is refreshed. */
const REFRESH_LEAD_MS: Record<ProviderId, number> = {
  anthropic: 60 * MINUTE_MS,
  openai: 20 * MINUTE_MS,
  google: 20 * MINUTE_MS,
};

/** The life a token has left when Pi stops using it, and tries to refresh it, which fails in a pod. */
const PI_MINIMUM_VALIDITY_MS = 5 * MINUTE_MS;

/** The times to look whether another process has refreshed a token, and the time before each. */
const LOCK_CHECKS = 3;
const LOCK_CHECK_MS = 500;

/** The tries to store a refreshed token, which nothing else has, and the time between two. */
const COMMIT_TRIES = 3;
const COMMIT_RETRY_MS = 1_000;

/** The length from which a refresh token cannot be in an answer by chance. */
const MIN_LEAKED_LENGTH = 8;

/** The start of what the extension for `google` stores in place of a token that it gave away. */
const TOMBSTONE_PREFIX = 'claustrum-tombstone:v1:';

/** An error thrown when a login breaks the rules of its provider. Never has a token. */
export class InvalidProviderCredentialError extends Error {
  override readonly name = 'InvalidProviderCredentialError';
  /** The field that is wrong, and the reason. */
  readonly detail: ValidationDetail;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.detail = {path, message};
  }
}

/** The listener for a provider that refuses to refresh a login. Called once for each login. */
type OnProviderLoginNeeded = (event: {provider: ProviderId}) => void;

/** The reason why a pod's request stops waiting for other tokens. */
type WaiterWakeup = 'changed' | 'revoked' | 'closed' | 'timeout';

interface ProviderTokenManagerOptions {
  database: Database;
  /** The key of `parseTokenEncryptionKey`. */
  encryptionKey: Buffer;
  onProviderLoginNeeded: OnProviderLoginNeeded;
  /** The time between two looks for tokens to refresh. */
  intervalMs?: number;
  /** The times to wait after each failure in a row. The last one repeats. */
  backoffMs?: readonly number[];
  /** The time a pod's request for other tokens stays open. */
  holdMs?: number;
  /** The time a pod waits for the refresh of tokens that Pi could not use. */
  urgentRefreshMs?: number;
}

/** A request of a pod for its tokens. */
interface PodTokenRequest {
  /** The `ETag` of the tokens that the pod has, if any. */
  knownEtag?: string;
  /** Whether to wait for other tokens than those. */
  wait: boolean;
  /** The signal that the pod has disconnected. */
  signal: AbortSignal;
}

/** The answer to a `PodTokenRequest`. */
type PodTokenAnswer =
  | {status: 'tokens'; tokens: PodProviderTokensResponse; etag: string}
  | {status: 'unchanged'}
  /** The token of the workspace stopped working meanwhile. */
  | {status: 'revoked'};

/** The part of a `ProviderToken` row that has no secret. */
interface TokenRow {
  provider: ProviderId;
  expiresAt: Date;
  needsLogin: boolean;
  lastError: string | null;
  revision: string;
  updatedAt: Date;
}

/** The columns of a `TokenRow`. */
const TOKEN_COLUMNS = [
  'provider',
  'expiresAt',
  'needsLogin',
  'lastError',
  'revision',
  'updatedAt',
] as const;

interface EncryptedTokenRow extends TokenRow {
  encryptedBlob: string;
}

/**
 * The only holder of the refresh tokens of the model subscriptions. Stores them encrypted, refreshes
 * the access tokens well before they expire, and gives only those to the workspaces' pods.
 *
 * Each login, refresh and refusal gives its row a new `revision`, and a refresh only changes the
 * revision it began with. A login or logout that comes meanwhile thus always wins.
 */
export class ProviderTokenManager {
  private readonly database: Database;
  private readonly encryptionKey: Buffer;
  private readonly onProviderLoginNeeded: OnProviderLoginNeeded;
  private readonly intervalMs: number;
  private readonly backoffMs: readonly number[];
  private readonly holdMs: number;
  private readonly urgentRefreshMs: number;
  /** The refreshes that run. None of these promises rejects. */
  private readonly inFlight = new Map<ProviderId, Promise<void>>();
  /** The failures in a row of each provider, with the timer of the next try until it begins. */
  private readonly backoffs = new Map<ProviderId, {failureCount: number; timer?: NodeJS.Timeout}>();
  /** The functions that wake the request of a pod that waits, by workspace. */
  private readonly waiters = new Map<string, (reason: WaiterWakeup) => void>();
  private sweepTimer?: NodeJS.Timeout;
  private hasClosed = false;

  constructor({
    database,
    encryptionKey,
    onProviderLoginNeeded,
    intervalMs = 5 * MINUTE_MS,
    backoffMs = [30_000, 60_000, 120_000, 300_000],
    holdMs = 25_000,
    urgentRefreshMs = 8_000,
  }: ProviderTokenManagerOptions) {
    this.database = database;
    this.encryptionKey = encryptionKey;
    this.onProviderLoginNeeded = onProviderLoginNeeded;
    this.intervalMs = intervalMs;
    this.backoffMs = backoffMs;
    this.holdMs = holdMs;
    this.urgentRefreshMs = urgentRefreshMs;
  }

  /** Whether `close` was called, after which pods should connect to another API. */
  get isClosed(): boolean {
    return this.hasClosed;
  }

  /** Refreshes the tokens that need it now, and then regularly. */
  start(): void {
    if (this.hasClosed) {
      return;
    }
    void this.refreshAll();
    this.sweepTimer = setInterval(() => {
      void this.refreshAll();
    }, this.intervalMs);
  }

  /**
   * Returns the state of every provider's login.
   *
   * @throws {DatabaseUnavailableError}
   */
  async listStatuses(): Promise<ProviderStatus[]> {
    const rows = await this.readRows();
    return ProviderIdSchema.options.map(provider =>
      toStatus(
        provider,
        rows.find(row => row.provider === provider),
      ),
    );
  }

  /**
   * Stores a new login in place of the provider's last one, and gives it to the pods.
   *
   * @throws {InvalidProviderCredentialError}
   * @throws {DatabaseUnavailableError}
   */
  async save(
    provider: ProviderId,
    login: UpsertProviderCredentialsRequest,
  ): Promise<ProviderStatus> {
    const credential = toStoredCredential(provider, login);
    const fields = {
      encryptedBlob: encryptCredential(this.encryptionKey, rowName(provider), credential),
      expiresAt: new Date(login.expiresAt),
      needsLogin: false,
      lastError: null,
      revision: randomUUID(),
    };
    const {updatedAt} = await this.database.run(async client =>
      client.orm.public.ProviderToken.select('updatedAt').upsert({
        create: {provider, ...fields},
        update: fields,
        conflictOn: ['provider'],
      }),
    );
    log.info('Provider login saved', {provider});
    this.clearBackoff(provider);
    this.wakeAll('changed');
    return toStatus(provider, {provider, ...fields, updatedAt});
  }

  /**
   * Forgets the login of a provider, and takes it from the pods. Returns null if there was none.
   *
   * @throws {DatabaseUnavailableError}
   */
  async remove(provider: ProviderId): Promise<ProviderStatus | null> {
    const count = await this.database.run(client =>
      client.orm.public.ProviderToken.where({provider}).deleteAndCount(),
    );
    this.clearBackoff(provider);
    if (count === 0) {
      return null;
    }
    log.info('Provider login removed', {provider});
    this.wakeAll('changed');
    return toStatus(provider);
  }

  /**
   * Returns the access tokens for a workspace's pod, unless it has them already. A request that does
   * not wait for others first refreshes those that Pi could not use, if that is quick.
   *
   * @throws {DatabaseUnavailableError}
   */
  async getPodTokens(
    workspaceId: string,
    {knownEtag, wait, signal}: PodTokenRequest,
  ): Promise<PodTokenAnswer> {
    if (!wait) {
      await this.refreshForPod();
      return this.readPodTokens(knownEtag);
    }
    // An aborted signal has no event anymore, which would end the wait
    if (signal.aborted) {
      return {status: 'unchanged'};
    }

    // Comes before the first read, so as not to miss a change right after it
    const waiter = this.openWaiter(workspaceId, signal);
    try {
      const answer = await this.readPodTokens(knownEtag);
      if (answer.status !== 'unchanged') {
        return answer;
      }
      switch (await waiter.wakeup) {
        case 'changed':
          return await this.readPodTokens(knownEtag);
        case 'revoked':
          return {status: 'revoked'};
        case 'closed':
        case 'timeout':
          return answer;
      }
    } finally {
      waiter.close();
    }
  }

  /** Ends the wait of a workspace whose pod may no longer get tokens. */
  revokeWorkspace(workspaceId: string): void {
    this.waiters.get(workspaceId)?.('revoked');
  }

  /** Ends all waits, and starts no refresh anymore, so that the API's servers can close. */
  close(): void {
    this.hasClosed = true;
    clearInterval(this.sweepTimer);
    for (const provider of ProviderIdSchema.options) {
      this.clearBackoff(provider);
    }
    this.wakeAll('closed');
  }

  /**
   * Starts no refresh anymore, and waits until those that run are stored, but no longer than
   * `timeoutMs`: a provider may already have replaced the refresh token.
   */
  async drain(timeoutMs: number): Promise<void> {
    this.close();
    if (!(await settlesWithin(this.inFlight.values(), timeoutMs))) {
      log.warn('Stopped before all provider logins were refreshed', {
        providers: [...this.inFlight.keys()],
      });
    }
  }

  /** Refreshes all the tokens that need it. Never rejects. */
  private async refreshAll(): Promise<void> {
    let rows: TokenRow[];
    try {
      rows = await this.readRows();
    } catch (error) {
      log.warn('Could not look for provider logins to refresh', {error});
      return;
    }
    await Promise.all(rows.filter(isDue).map(({provider}) => this.refresh(provider)));
  }

  /** Refreshes the tokens that need it, and waits a little for those that Pi could not use. */
  private async refreshForPod(): Promise<void> {
    const dueRows = (await this.readRows()).filter(isDue);
    const urgentUntil = Date.now() + PI_MINIMUM_VALIDITY_MS;
    const urgent: Array<Promise<void>> = [];
    for (const {provider, expiresAt} of dueRows) {
      const refreshing = this.refresh(provider);
      if (expiresAt.getTime() <= urgentUntil) {
        urgent.push(refreshing);
      }
    }
    await settlesWithin(urgent, this.urgentRefreshMs);
  }

  /**
   * Refreshes a provider's token if it needs it, or joins the refresh that runs. Does nothing while
   * the provider has time to recover from a failure. Never rejects.
   */
  private refresh(provider: ProviderId): Promise<void> {
    const running = this.inFlight.get(provider);
    if (running !== undefined) {
      return running;
    }
    if (this.hasClosed || this.backoffs.get(provider)?.timer) {
      return Promise.resolve();
    }
    const refreshing = this.refreshOnce(provider)
      .catch((error: Error) => {
        log.error('Could not refresh a provider login', {provider, error});
      })
      .finally(() => {
        this.inFlight.delete(provider);
      });
    this.inFlight.set(provider, refreshing);
    return refreshing;
  }

  /** Refreshes a provider's token, unless another process does: then waits a little for the result. */
  private async refreshOnce(provider: ProviderId): Promise<void> {
    const hasLock = await this.database.tryWithAdvisoryLock(PROVIDER_REFRESH_LOCKS[provider], () =>
      this.refreshLocked(provider),
    );
    for (let check = 0; !hasLock && check < LOCK_CHECKS; check++) {
      await sleep(LOCK_CHECK_MS);
      const row = await this.readRow(provider);
      if (!row || !isDue(row)) {
        this.wakeAll('changed');
        return;
      }
    }
  }

  /** Refreshes a provider's token if it still needs it, while no other process can. */
  private async refreshLocked(provider: ProviderId): Promise<void> {
    const row = await this.readRow(provider);
    if (this.hasClosed || !row || !isDue(row)) {
      return;
    }
    const credential = this.decrypt(row);
    if (!credential) {
      return;
    }
    const outcome = await refreshCredential(provider, credential);
    if (!(await this.commit(row, outcome))) {
      log.info('Dropped the refresh of a provider login that was replaced', {provider});
      return;
    }

    switch (outcome.status) {
      case 'refreshed':
        log.info('Provider login refreshed', {provider, expiresAt: outcome.expiresAt});
        this.clearBackoff(provider);
        this.wakeAll('changed');
        break;
      case 'refused':
        log.warn('Provider login refused', {provider, reason: outcome.reason});
        this.clearBackoff(provider);
        this.onProviderLoginNeeded({provider});
        this.wakeAll('changed');
        break;
      case 'failed':
        log.warn('Provider login not refreshed', {provider, reason: outcome.reason});
        this.backOff(provider);
        break;
    }
  }

  /**
   * Stores the outcome of a refresh of `row`, and returns whether that is still the current login.
   * Tries again if Postgres does not answer, as a new refresh token would be lost.
   */
  private async commit({provider, revision}: TokenRow, outcome: RefreshOutcome): Promise<boolean> {
    const changes = this.toChanges(provider, outcome);
    for (let tryCount = 1; ; tryCount++) {
      try {
        const count = await this.database.run(client =>
          client.orm.public.ProviderToken.where({
            provider,
            revision,
            needsLogin: false,
          }).updateAndCount(changes),
        );
        return count > 0;
      } catch (error) {
        if (!(error instanceof DatabaseUnavailableError) || tryCount === COMMIT_TRIES) {
          throw error;
        }
        await sleep(COMMIT_RETRY_MS);
      }
    }
  }

  /** Returns the columns that the outcome of a refresh changes. */
  private toChanges(provider: ProviderId, outcome: RefreshOutcome) {
    switch (outcome.status) {
      case 'refreshed':
        return {
          encryptedBlob: encryptCredential(
            this.encryptionKey,
            rowName(provider),
            outcome.credential,
          ),
          expiresAt: outcome.expiresAt,
          lastError: null,
          revision: randomUUID(),
        };
      case 'refused':
        return {
          needsLogin: true,
          lastError: `Refresh refused: ${outcome.reason}`,
          revision: randomUUID(),
        };
      case 'failed':
        return {lastError: `Refresh failed: ${outcome.reason}`};
    }
  }

  /** Asks a provider again later, and not before: after a longer time with each failure in a row. */
  private backOff(provider: ProviderId): void {
    if (this.hasClosed) {
      return;
    }
    const failureCount = (this.backoffs.get(provider)?.failureCount ?? 0) + 1;
    const delayMs = this.backoffMs[Math.min(failureCount, this.backoffMs.length) - 1];
    const timer = setTimeout(() => {
      this.backoffs.set(provider, {failureCount});
      void this.refresh(provider);
    }, delayMs);
    this.backoffs.set(provider, {failureCount, timer});
  }

  private clearBackoff(provider: ProviderId): void {
    clearTimeout(this.backoffs.get(provider)?.timer);
    this.backoffs.delete(provider);
  }

  /** Returns the tokens that pods can use now, unless they are those of `knownEtag`. */
  private async readPodTokens(knownEtag?: string): Promise<PodTokenAnswer> {
    const rows = await this.database.run(async client =>
      client.orm.public.ProviderToken.select(...TOKEN_COLUMNS, 'encryptedBlob').all(),
    );
    const now = Date.now();
    const etag = computeEtag(rows, now);
    if (etag === knownEtag) {
      return {status: 'unchanged'};
    }

    const tokens: PodProviderTokensResponse = {providers: {}};
    const refreshTokens: string[] = [];
    for (const row of rows) {
      const provider = ProviderIdSchema.parse(row.provider);
      const {expiresAt} = row;
      const credential = expiresAt.getTime() > now ? this.decrypt({...row, provider}) : null;
      if (credential) {
        tokens.providers[provider] = toPodCredential(credential, expiresAt);
        refreshTokens.push(credential.refresh);
      }
    }
    assertNoRefreshToken(tokens, refreshTokens);
    return {status: 'tokens', tokens, etag};
  }

  /** Returns the credential of a row, or null if it cannot be decrypted, which is only logged. */
  private decrypt({provider, encryptedBlob}: EncryptedTokenRow): StoredProviderCredential | null {
    try {
      return decryptCredential(
        this.encryptionKey,
        rowName(provider),
        encryptedBlob,
        StoredProviderCredentialSchema,
      );
    } catch (error) {
      if (!(error instanceof CredentialDecryptionError)) {
        throw error;
      }
      log.error('Provider login unreadable', {provider, reason: error.message});
      return null;
    }
  }

  private async readRows(): Promise<TokenRow[]> {
    const rows = await this.database.run(async client =>
      client.orm.public.ProviderToken.select(...TOKEN_COLUMNS).all(),
    );
    return rows.map(row => ({...row, provider: ProviderIdSchema.parse(row.provider)}));
  }

  private async readRow(provider: ProviderId): Promise<EncryptedTokenRow | null> {
    const row = await this.database.run(client =>
      client.orm.public.ProviderToken.where({provider})
        .select(...TOKEN_COLUMNS, 'encryptedBlob')
        .first(),
    );
    return row && {...row, provider};
  }

  /** Registers the request of a workspace's pod that waits, in place of its last one. */
  private openWaiter(
    workspaceId: string,
    signal: AbortSignal,
  ): {wakeup: Promise<WaiterWakeup>; close(): void} {
    this.waiters.get(workspaceId)?.('timeout');
    const {promise, resolve} = Promise.withResolvers<WaiterWakeup>();
    const leave = () => {
      resolve('timeout');
    };
    const holdTimer = setTimeout(leave, this.holdMs);
    signal.addEventListener('abort', leave);
    this.waiters.set(workspaceId, resolve);
    if (this.hasClosed) {
      resolve('closed');
    }
    return {
      wakeup: promise,
      close: () => {
        clearTimeout(holdTimer);
        signal.removeEventListener('abort', leave);
        // A newer request may have taken its place
        if (this.waiters.get(workspaceId) === resolve) {
          this.waiters.delete(workspaceId);
        }
      },
    };
  }

  private wakeAll(reason: WaiterWakeup): void {
    for (const wake of this.waiters.values()) {
      wake(reason);
    }
  }
}

/**
 * Returns the parts of a login to store.
 *
 * @throws {InvalidProviderCredentialError} If the login breaks its provider's rules.
 */
function toStoredCredential(
  provider: ProviderId,
  {access, refresh, expiresAt, clientId, scopes, projectSegments}: UpsertProviderCredentialsRequest,
): StoredProviderCredential {
  if (Date.parse(expiresAt) <= Date.now()) {
    throw new InvalidProviderCredentialError('expiresAt', 'Must be in the future');
  }
  // Pods get the one, and never the other
  if (access === refresh) {
    throw new InvalidProviderCredentialError('access', 'Must not be the refresh token');
  }

  switch (provider) {
    case 'anthropic':
      return {access, refresh};
    case 'openai':
      if (clientId === undefined) {
        throw new InvalidProviderCredentialError('clientId', 'Required for openai');
      }
      if (!scopes?.includes(OPENAI_DIRECT_SCOPE)) {
        throw new InvalidProviderCredentialError('scopes', `Must include ${OPENAI_DIRECT_SCOPE}`);
      }
      return {access, refresh, clientId, scopes};
    case 'google':
      return toGoogleCredential(access, refresh, projectSegments);
  }
}

/**
 * Returns the parts of a login to `google`, whose extension for Pi packs its projects into the refresh
 * token.
 *
 * @throws {InvalidProviderCredentialError} If a part is missing, or would give pods the refresh token.
 */
function toGoogleCredential(
  access: string,
  refresh: string,
  projectSegments?: string,
): StoredProviderCredential {
  const [bareRefresh = '', ...embeddedSegments] = refresh.split('|');
  if (bareRefresh === '' || refresh.startsWith(TOMBSTONE_PREFIX)) {
    throw new InvalidProviderCredentialError('refresh', 'Must have a refresh token');
  }
  if (access === bareRefresh) {
    throw new InvalidProviderCredentialError('access', 'Must not be the refresh token');
  }

  const segments = projectSegments || embeddedSegments.join('|');
  if (segments === '') {
    return {access, refresh: bareRefresh};
  }
  if (segments.includes(bareRefresh)) {
    throw new InvalidProviderCredentialError('projectSegments', 'Must not have the refresh token');
  }
  const [projectId, managedProjectId = projectId, ...others] = segments.split('|');
  if (!projectId || !managedProjectId || others.length > 0) {
    throw new InvalidProviderCredentialError(
      'projectSegments',
      'Must be one or two project IDs, separated by |',
    );
  }
  // Without the second one, each pod would ask Google for it
  return {access, refresh: bareRefresh, projectSegments: `${projectId}|${managedProjectId}`};
}

/** Returns the name that ties the credential of a provider to its row. */
function rowName(provider: ProviderId): string {
  return `provider-token:v1:${provider}`;
}

/** Returns whether a token should be refreshed now. */
function isDue({provider, needsLogin, expiresAt}: TokenRow): boolean {
  return !needsLogin && expiresAt.getTime() <= Date.now() + REFRESH_LEAD_MS[provider];
}

/** Returns the state of a login, or of a provider without one. */
function toStatus(provider: ProviderId, row?: TokenRow): ProviderStatus {
  if (!row) {
    return {provider, status: 'not_configured', expiresAt: null, lastError: null, updatedAt: null};
  }
  const usableStatus = isDue(row) ? 'expiring' : 'ready';
  return {
    provider,
    status: row.needsLogin ? 'needs_login' : usableStatus,
    expiresAt: row.expiresAt.toISOString(),
    lastError: row.lastError,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Returns an `ETag` that changes with the logins and once a token expires. */
function computeEtag(
  rows: ReadonlyArray<{provider: string; revision: string; needsLogin: boolean; expiresAt: Date}>,
  now: number,
): string {
  const versions = rows.map(({provider, revision, needsLogin, expiresAt}) => {
    const expiredFlag = expiresAt.getTime() <= now ? '1' : '0';
    return [provider, revision, needsLogin, expiredFlag].join(':');
  });
  return `"${createHash('sha256').update(versions.sort().join('\n')).digest('hex')}"`;
}

/** Returns the entry of `auth.json` for a credential, without its refresh token. */
function toPodCredential(
  {access, clientId, scopes, projectSegments}: StoredProviderCredential,
  expiresAt: Date,
): PodProviderCredential {
  return {
    type: 'oauth',
    access,
    // The extension for `google` reads the projects there, after the refresh token
    refresh: projectSegments ? `|${projectSegments}` : '',
    expires: expiresAt.getTime(),
    clientId,
    scopes,
  };
}

/**
 * Makes sure that an answer to a pod has no refresh token, whatever is wrong elsewhere.
 *
 * @throws {Error} If it has one. The message does not.
 */
function assertNoRefreshToken(
  tokens: PodProviderTokensResponse,
  refreshTokens: readonly string[],
): void {
  for (const provider of ProviderIdSchema.options) {
    const entry = tokens.providers[provider];
    const hasOnlyProjects = provider === 'google' && entry?.refresh.startsWith('|');
    if (entry && entry.refresh !== '' && !hasOnlyProjects) {
      throw new Error(`The answer to a pod has a refresh token of ${provider}`);
    }
    if (entry && refreshTokens.some(token => [entry.access, entry.refresh].includes(token))) {
      throw new Error(`The answer to a pod has a refresh token instead of one of ${provider}`);
    }
  }
  const json = JSON.stringify(tokens);
  // As JSON writes it, without the quotes
  const isLeaked = (token: string) => json.includes(JSON.stringify(token).slice(1, -1));
  if (refreshTokens.some(token => token.length >= MIN_LEAKED_LENGTH && isLeaked(token))) {
    throw new Error('The answer to a pod contains a refresh token');
  }
}

/** Waits for promises that never reject, and returns whether they all settle in time. */
async function settlesWithin(
  promises: Iterable<Promise<void>>,
  timeoutMs: number,
): Promise<boolean> {
  const {promise: expired, resolve} = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => {
    resolve(false);
  }, timeoutMs);
  try {
    return await Promise.race([Promise.all(promises).then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}
