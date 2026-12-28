import type {
  GitCredentialResponse,
  GitHubLoginResponse,
  SaveGitHubLoginRequest,
} from '@sofa/contract';
import {accessTokenExpiry, GITHUB_TOKEN_URL} from '@sofa/contract/oauth';
import {z} from 'zod';
import type {Database} from './database.ts';
import {GitHubApiError, isReusable, RepoForbiddenError, toCredential} from './github.ts';
import {describeError, log} from './log.ts';
import {
  CredentialDecryptionError,
  decryptCredential,
  encryptCredential,
} from './provider-crypto.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MS = 15_000;

/** The life an access token must have left to be used without a refresh. */
const REFRESH_LEAD_MS = 10 * 60_000;

const StoredTokensSchema = z.object({accessToken: z.string(), refreshToken: z.string()});

const RefreshedTokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});
/** The code of a refusal, only if it cannot be a part of a token. */
const RefusalSchema = z.object({
  error: z.string().transform(code => (/^[a-z_]{1,40}$/.test(code) ? code : 'unknown')),
});

const AccountSchema = z.object({
  id: z.number().int().positive(),
  // It becomes a part of the address of commits
  login: z.string().regex(/^[\w-]+$/),
});

/** An error thrown when GitHub no longer accepts a login. Never has a token. */
class LoginRefusedError extends Error {
  override readonly name = 'LoginRefusedError';
}

/** The OAuth client of Sofa's GitHub App. */
export interface GitHubClient {
  id: string;
  secret: string;
}

/** The repos of an account that a token is for, and its rights there. */
interface NarrowScope {
  owner: string;
  repos: readonly string[];
  permissions: {[name: string]: 'read' | 'write'};
}

interface GitHubLoginsOptions {
  database: Database;
  /** The key of `parseTokenEncryptionKey`. */
  encryptionKey: Buffer;
  client: GitHubClient;
  /** The listener for a login that GitHub refuses. Called once for each login. */
  onLoginNeeded: () => void;
}

interface LoginRow {
  userId: string;
  encryptedTokens: string;
  expiresAt: Date;
  needsLogin: boolean;
}

/**
 * The only holder of the logins of users to GitHub. Stores them encrypted, and makes tokens of a user
 * that only work for some repos. All that changes or uses a login waits for what came before for the
 * same user, so that a refresh, which ends the old tokens, never races with anything.
 */
export class GitHubLogins {
  readonly clientId: string;
  private readonly database: Database;
  private readonly encryptionKey: Buffer;
  private readonly client: GitHubClient;
  private readonly onLoginNeeded: () => void;
  /** The last task of each user, which never rejects. */
  private readonly lastTasks = new Map<string, Promise<unknown>>();
  /** The tokens for some repos that each user has, by their scope. */
  private readonly narrowed = new Map<string, Map<string, GitCredentialResponse>>();

  constructor({database, encryptionKey, client, onLoginNeeded}: GitHubLoginsOptions) {
    this.clientId = client.id;
    this.database = database;
    this.encryptionKey = encryptionKey;
    this.client = client;
    this.onLoginNeeded = onLoginNeeded;
  }

  /**
   * Returns the login of a user, or null without one.
   *
   * @throws {DatabaseUnavailableError}
   */
  async find(userId: string): Promise<GitHubLoginResponse['login']> {
    const row = await this.database.run(client =>
      client.orm.public.GitHubLogin.where({userId}).select('login', 'needsLogin').first(),
    );
    return row && {name: row.login, needsLogin: row.needsLogin};
  }

  /**
   * Stores a new login in place of the user's last one, and returns it.
   *
   * @throws {GitHubApiError} If GitHub does not say whose it is.
   * @throws {DatabaseUnavailableError}
   */
  save(
    userId: string,
    {accessToken, refreshToken, expiresAt}: SaveGitHubLoginRequest,
  ): Promise<GitHubLoginResponse['login']> {
    return this.enqueue(userId, async () => {
      const {id, login} = await fetchAccount(accessToken);
      const fields = {
        login,
        githubId: `${id}`,
        encryptedTokens: this.encrypt(userId, {accessToken, refreshToken}),
        expiresAt: new Date(expiresAt),
        needsLogin: false,
      };
      await this.database.run(async client =>
        client.orm.public.GitHubLogin.select('userId').upsert({
          create: {userId, ...fields},
          update: fields,
          conflictOn: ['userId'],
        }),
      );
      this.narrowed.delete(userId);
      log.info('GitHub login saved', {userId});
      return {name: login, needsLogin: false};
    });
  }

  /**
   * Forgets the login of a user, if there is one, and ends all its tokens if GitHub answers.
   *
   * @throws {DatabaseUnavailableError}
   */
  remove(userId: string): Promise<void> {
    return this.enqueue(userId, async () => {
      const row = await this.findRow(userId);
      if (!row) {
        return;
      }
      try {
        await this.endGrant(await this.freshAccessToken(row));
      } catch (error) {
        log.warn('GitHub login not ended at GitHub', {userId, error});
      }
      await this.database.run(client =>
        client.orm.public.GitHubLogin.where({userId}).deleteAndCount(),
      );
      this.narrowed.delete(userId);
      log.info('GitHub login removed', {userId});
    });
  }

  /**
   * Returns a token of a user for these repos and rights, or null if they have no login that works.
   *
   * @throws {RepoForbiddenError}
   * @throws {GitHubApiError}
   * @throws {DatabaseUnavailableError}
   */
  getCredential(userId: string, scope: NarrowScope): Promise<GitCredentialResponse | null> {
    return this.enqueue(userId, async () => {
      const key = JSON.stringify(scope);
      const cached = this.narrowed.get(userId)?.get(key);
      if (cached && isReusable(cached)) {
        return cached;
      }

      const row = await this.findRow(userId);
      if (!row || row.needsLogin) {
        return null;
      }
      try {
        const credential = await this.narrow(await this.freshAccessToken(row), scope);
        // Read only now, as a refresh forgets the tokens
        const narrowed = this.narrowed.get(userId) ?? new Map<string, GitCredentialResponse>();
        this.narrowed.set(userId, narrowed.set(key, credential));
        return credential;
      } catch (error) {
        if (error instanceof CredentialDecryptionError) {
          log.error('GitHub login unreadable', {userId, reason: error.message});
          return null;
        }
        if (error instanceof LoginRefusedError) {
          await this.requireLogin(userId, error.message);
          return null;
        }
        throw error;
      }
    });
  }

  /** Waits for all that runs: only the answer to a refresh has the new refresh token. */
  async drain(): Promise<void> {
    await Promise.all(this.lastTasks.values());
  }

  /** Runs a task once all earlier ones of the same user have ended, and returns its result. */
  private enqueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const result = (this.lastTasks.get(userId) ?? Promise.resolve()).then(task);
    this.lastTasks.set(
      userId,
      result.catch(() => undefined),
    );
    return result;
  }

  private findRow(userId: string): Promise<LoginRow | null> {
    return this.database.run(client =>
      client.orm.public.GitHubLogin.where({userId})
        .select('userId', 'encryptedTokens', 'expiresAt', 'needsLogin')
        .first(),
    );
  }

  /** Stops the use of a login that GitHub refused, for the reason given, and tells the user. */
  private async requireLogin(userId: string, reason: string): Promise<void> {
    await this.database.run(client =>
      client.orm.public.GitHubLogin.where({userId}).updateAndCount({needsLogin: true}),
    );
    this.narrowed.delete(userId);
    log.warn('GitHub login refused', {userId, reason});
    this.onLoginNeeded();
  }

  /**
   * Returns the access token of a login, after a refresh if it is about to expire.
   *
   * @throws {CredentialDecryptionError}
   * @throws {LoginRefusedError}
   * @throws {GitHubApiError}
   */
  private async freshAccessToken({userId, encryptedTokens, expiresAt}: LoginRow): Promise<string> {
    const {accessToken, refreshToken} = decryptCredential(
      this.encryptionKey,
      rowName(userId),
      encryptedTokens,
      StoredTokensSchema,
    );
    if (expiresAt.getTime() - Date.now() >= REFRESH_LEAD_MS) {
      return accessToken;
    }

    const {status, body} = await requestGitHub(GITHUB_TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.client.id,
        client_secret: this.client.secret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      timeoutMs: REFRESH_TIMEOUT_MS,
    });
    // GitHub refuses with HTTP 200
    const refusal = RefusalSchema.safeParse(body).data;
    if (refusal && status < 500) {
      throw new LoginRefusedError(`Refresh refused: ${refusal.error}`);
    }
    const tokens = parseAnswer(RefreshedTokensSchema, {status, body});
    // They may have ended with the old access token
    this.narrowed.delete(userId);
    const refreshed = {accessToken: tokens.access_token, refreshToken: tokens.refresh_token};
    await this.database.run(client =>
      client.orm.public.GitHubLogin.where({userId}).updateAndCount({
        encryptedTokens: this.encrypt(userId, refreshed),
        expiresAt: accessTokenExpiry(tokens.expires_in),
      }),
    );
    log.info('GitHub login refreshed', {userId});
    return refreshed.accessToken;
  }

  /**
   * Asks GitHub for a token that only works for some repos.
   *
   * @throws {LoginRefusedError}
   * @throws {RepoForbiddenError}
   * @throws {GitHubApiError}
   */
  private async narrow(
    accessToken: string,
    {owner, repos, permissions}: NarrowScope,
  ): Promise<GitCredentialResponse> {
    const {status, body} = await requestGitHub(`${this.applicationUrl()}/token/scoped`, {
      method: 'POST',
      headers: {authorization: this.basicAuthorization()},
      body: JSON.stringify({
        access_token: accessToken,
        target: owner,
        repositories: repos,
        permissions,
      }),
    });
    switch (status) {
      case 200:
        return toCredential(body);
      case 403:
        throw new RepoForbiddenError(
          `The GitHub App has no access to ${repos.join(', ')} for this user (HTTP 403)`,
        );
      case 404:
        throw new LoginRefusedError('Access token refused: HTTP 404');
      default:
        throw new GitHubApiError(`GitHub answered HTTP ${status}`);
    }
  }

  /** Ends all tokens that the user gave the app, also those for some repos. */
  private async endGrant(accessToken: string): Promise<void> {
    const {status} = await requestGitHub(`${this.applicationUrl()}/grant`, {
      method: 'DELETE',
      headers: {authorization: this.basicAuthorization()},
      body: JSON.stringify({access_token: accessToken}),
    });
    if (status !== 204) {
      throw new GitHubApiError(`GitHub answered HTTP ${status}`);
    }
  }

  private applicationUrl(): string {
    return `https://api.github.com/applications/${encodeURIComponent(this.client.id)}`;
  }

  private basicAuthorization(): string {
    const {id, secret} = this.client;
    return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  }

  private encrypt(userId: string, tokens: z.infer<typeof StoredTokensSchema>): string {
    return encryptCredential(this.encryptionKey, rowName(userId), tokens);
  }
}

/** Returns the name that ties the tokens of a user to their row. */
function rowName(userId: string): string {
  return `github-login:v1:${userId}`;
}

/** Returns the account on GitHub that an access token belongs to. */
async function fetchAccount(accessToken: string): Promise<z.infer<typeof AccountSchema>> {
  const answer = await requestGitHub('https://api.github.com/user', {
    method: 'GET',
    headers: {authorization: `Bearer ${accessToken}`},
  });
  return parseAnswer(AccountSchema, answer);
}

interface GitHubAnswer {
  status: number;
  /** The JSON of the answer, or undefined if it has none. */
  body: unknown;
}

interface GitHubRequest {
  method: 'DELETE' | 'GET' | 'POST';
  headers?: {authorization: string};
  body?: string | URLSearchParams;
  timeoutMs?: number;
}

/**
 * Sends a request to GitHub.
 *
 * @throws {GitHubApiError} If it does not answer. The error has nothing of the request.
 */
async function requestGitHub(
  url: string,
  {method, headers, body, timeoutMs = REQUEST_TIMEOUT_MS}: GitHubRequest,
): Promise<GitHubAnswer> {
  try {
    const response = await fetch(url, {
      method,
      headers: {
        'accept': 'application/json',
        'user-agent': 'sofa-api',
        // `fetch` sets that of a form
        ...(typeof body === 'string' ? {'content-type': 'application/json'} : {}),
        ...headers,
      },
      body,
      // Another server must not get a token or the secret
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {status: response.status, body: await response.json().catch(() => undefined)};
  } catch (error) {
    // Without the error itself, which nothing guarantees to have no secret
    const {errorName, errorCode} = describeError(error);
    throw new GitHubApiError(`No answer from GitHub (${errorCode ?? errorName})`);
  }
}

/**
 * Returns the body of a successful answer.
 *
 * @throws {GitHubApiError} If the answer is another one. The error has nothing of its body.
 */
function parseAnswer<Schema extends z.ZodType>(
  schema: Schema,
  {status, body}: GitHubAnswer,
): z.infer<Schema> {
  const result = schema.safeParse(body);
  if (status !== 200 || !result.success) {
    throw new GitHubApiError(`GitHub answered HTTP ${status}, without what Sofa needs`);
  }
  return result.data;
}
