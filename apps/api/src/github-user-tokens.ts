import type {GitCredentialResponse} from '@sofa/contract';
import {isReusable, RepoForbiddenError, toCredential} from './github.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';
import {GitHubApiError, type GitHubClient, requestAsClient} from './github-request.ts';
import {LoginUnavailableError, type UserLogins} from './user-logins.ts';

/** The time for a credential, after which the pod no longer waits. */
const CREDENTIAL_TIMEOUT_MS = 35_000;

/** The repos of an account that a token is for, and its rights there. */
interface NarrowScope {
  owner: string;
  repos: readonly string[];
  permissions: {[name: string]: 'read' | 'write'};
}

/** The credentials that were made from an access token of a user, by their scope. */
interface NarrowedTokens {
  accessToken: string;
  credentials: Map<string, GitCredentialResponse>;
}

/** The source of tokens that act as a user on GitHub, and only work for some repos. */
export class GitHubUserTokens {
  private readonly logins: UserLogins;
  private readonly client: GitHubClient;
  /** Those of each user, only from their current access token, as they can end with it. */
  private readonly narrowed = new Map<string, NarrowedTokens>();

  constructor(logins: UserLogins, client: GitHubClient) {
    this.logins = logins;
    this.client = client;
  }

  /**
   * Returns a token of a user for these repos and rights, or null if they have no login that works.
   *
   * @throws {RepoForbiddenError}
   * @throws {GitHubApiError}
   * @throws {DatabaseUnavailableError}
   */
  async getCredential(userId: string, scope: NarrowScope): Promise<GitCredentialResponse | null> {
    const expiry = new AbortController();
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const error = new GitHubApiError('GitHub took too long to answer');
      expiry.abort(error);
      expired.reject(error);
    }, CREDENTIAL_TIMEOUT_MS);
    try {
      // Only this wait ends: a refresh goes on, as its answer has the new refresh token
      return await Promise.race([
        this.findCredential(userId, scope, expiry.signal),
        expired.promise,
      ]);
    } catch (error) {
      throw error instanceof LoginUnavailableError ? new GitHubApiError(error.message) : error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async findCredential(
    userId: string,
    scope: NarrowScope,
    signal: AbortSignal,
  ): Promise<GitCredentialResponse | null> {
    const accessToken = await this.logins.getAccessToken(userId, GITHUB_SERVICE);
    const credential = await this.narrowOnce(userId, accessToken, scope, signal);
    if (credential !== 'refused') {
      return credential;
    }

    // A refresh must not start once the request has ended, as the API could stop without its answer
    signal.throwIfAborted();
    const renewedToken = await this.logins.getAccessToken(
      userId,
      GITHUB_SERVICE,
      accessToken ?? undefined,
    );
    const secondCredential = await this.narrowOnce(userId, renewedToken, scope, signal);
    if (secondCredential === 'refused') {
      throw new GitHubApiError('GitHub refused a token that it just renewed');
    }
    return secondCredential;
  }

  /**
   * Returns a credential made from an access token, a new one if needed, or `refused` if GitHub no longer
   * accepts that token. Returns null without an access token.
   */
  private async narrowOnce(
    userId: string,
    accessToken: string | null,
    scope: NarrowScope,
    signal: AbortSignal,
  ): Promise<GitCredentialResponse | 'refused' | null> {
    if (accessToken === null) {
      this.narrowed.delete(userId);
      return null;
    }
    let narrowed = this.narrowed.get(userId);
    if (narrowed?.accessToken !== accessToken) {
      narrowed = {accessToken, credentials: new Map()};
      this.narrowed.set(userId, narrowed);
    }
    const key = JSON.stringify(scope);
    const cached = narrowed.credentials.get(key);
    if (cached && isReusable(cached)) {
      return cached;
    }

    const {status, body} = await requestAsClient(
      this.client,
      'POST',
      'token/scoped',
      {
        access_token: accessToken,
        target: scope.owner,
        repositories: scope.repos,
        permissions: scope.permissions,
      },
      signal,
    );
    switch (status) {
      case 200: {
        const credential = toCredential(body);
        narrowed.credentials.set(key, credential);
        return credential;
      }
      case 403:
        throw new RepoForbiddenError(
          `The GitHub App has no access to ${scope.repos.join(', ')} for this user (HTTP 403)`,
        );
      case 404:
        // Those made from it ended too
        narrowed.credentials.clear();
        return 'refused';
      default:
        throw new GitHubApiError(`GitHub answered HTTP ${status}`);
    }
  }
}
