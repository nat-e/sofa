import {createPrivateKey, type KeyObject, sign} from 'node:crypto';
import type {GitCredentialRequest, GitCredentialResponse, RepoAccess} from '@sofa/contract';
import {z} from 'zod';
import type {GitHubClient, NarrowScope} from './github-logins.ts';

const REQUEST_TIMEOUT_MS = 10_000;

/** The time a token must still be valid for to be reused. The app's last an hour, and a user's 8. */
const EXPIRY_MARGIN_MS = 5 * 60_000;

/** The most tokens to keep. */
const MAX_CACHED_CREDENTIALS = 256;

const ID_PATTERN = /^[1-9]\d*$/;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The part of GitHub's answer with a new token, of the app or a user, that Sofa uses. */
const TokenResponseSchema = z.object({
  // A line break would let a token add lines to what Git reads
  token: z.string().regex(/^[^\r\n\0]+$/),
  expires_at: z.iso.datetime(),
});

/** An error thrown when the path of a credential request is not that of a GitHub repo. */
export class InvalidRepoPathError extends Error {
  override readonly name = 'InvalidRepoPathError';
}

/** An error thrown when a workspace may not have a credential for what it asks. */
export class RepoForbiddenError extends Error {
  override readonly name = 'RepoForbiddenError';
}

/** An error thrown when GitHub does not answer, or not with a token. */
export class GitHubApiError extends Error {
  override readonly name = 'GitHubApiError';
}

/** The workspace or the prepare that asks for a credential, which decides its repos and rights. */
export type GitHubCaller = WorkspaceCaller | PrepareCaller;

interface WorkspaceCaller {
  kind: 'workspace';
  id: string;
  /** The ID of its user. */
  userId: string;
  /** The repos of its project. */
  repos: ReadonlyArray<{url: string; access: RepoAccess}>;
}

/** A prepare, which only reads the files of its repos, as the app. */
interface PrepareCaller {
  kind: 'prepare';
  /** The ID of its run. */
  id: string;
  /** The repos of its project. */
  repos: ReadonlyArray<{url: string}>;
}

/** The parts of the app that `GitHubApp` needs. */
interface GitHubAppConfig {
  appId: string;
  installationId: string;
  /** The account whose repos the app is installed on. */
  owner: string;
  privateKey: KeyObject;
}

/** The logins of users to GitHub. */
interface UserCredentialSource {
  /** Returns a token of a user for some repos and rights, or null if they have no login that works. */
  getCredential(userId: string, scope: NarrowScope): Promise<GitCredentialResponse | null>;
}

/** The owner and name of a repo on GitHub, which ignores their case. */
interface RepoPath {
  owner: string;
  name: string;
}

interface AllowedRepo {
  /** The name as the project writes it. */
  name: string;
  isWritable: boolean;
}

/** The repos and the rights a token is for. */
interface TokenScope {
  repos: string[];
  permission: TokenPermission;
}

/** The rights of a token. `read-files` leaves out the issues, pull requests and CI, which `read` has. */
type TokenPermission = 'read' | 'write' | 'read-files';

/** The rights to see the results and the logs of CI. */
const CI_PERMISSIONS = {actions: 'read', checks: 'read', statuses: 'read'} as const;

/** The rights that a token asks GitHub for. It refuses those that the GitHub App does not have. */
const GITHUB_PERMISSIONS: Record<TokenPermission, Record<string, 'read' | 'write'>> = {
  'read': {
    contents: 'read',
    issues: 'read',
    pull_requests: 'read',
    ...CI_PERMISSIONS,
    metadata: 'read',
  },
  'write': {
    contents: 'write',
    issues: 'write',
    pull_requests: 'write',
    workflows: 'write',
    ...CI_PERMISSIONS,
    metadata: 'read',
  },
  'read-files': {contents: 'read', metadata: 'read'},
};

/** Sofa's GitHub App, which acts as itself, and is also the client that users sign in to. */
interface GitHubConfig {
  app: GitHubAppConfig;
  client: GitHubClient;
}

/**
 * Returns the GitHub App that the `SOFA_GITHUB_*` variables describe, or null if there is none.
 *
 * @throws {Error} If they are incomplete or not valid. The message never contains a secret.
 */
export function parseGitHubConfig(env: NodeJS.ProcessEnv): GitHubConfig | null {
  const required = {
    SOFA_GITHUB_APP_ID: env.SOFA_GITHUB_APP_ID ?? '',
    SOFA_GITHUB_INSTALLATION_ID: env.SOFA_GITHUB_INSTALLATION_ID ?? '',
    SOFA_GITHUB_OWNER: env.SOFA_GITHUB_OWNER ?? '',
    SOFA_GITHUB_APP_PRIVATE_KEY: env.SOFA_GITHUB_APP_PRIVATE_KEY ?? '',
    SOFA_GITHUB_CLIENT_ID: env.SOFA_GITHUB_CLIENT_ID ?? '',
    SOFA_GITHUB_CLIENT_SECRET: env.SOFA_GITHUB_CLIENT_SECRET ?? '',
  };
  const missing = Object.entries(required).flatMap(([name, value]) => (value ? [] : [name]));
  if (missing.length === Object.keys(required).length) {
    return null;
  }
  if (missing.length > 0) {
    throw new Error(`The GitHub App is not complete: ${missing.join(', ')} missing`);
  }

  for (const name of ['SOFA_GITHUB_APP_ID', 'SOFA_GITHUB_INSTALLATION_ID'] as const) {
    if (!ID_PATTERN.test(required[name])) {
      throw new Error(`Invalid ${name}: it must be a positive integer`);
    }
  }
  const owner = required.SOFA_GITHUB_OWNER;
  if (!OWNER_PATTERN.test(owner)) {
    throw new Error('Invalid SOFA_GITHUB_OWNER: it must be the name of a GitHub account');
  }

  return {
    app: {
      appId: required.SOFA_GITHUB_APP_ID,
      installationId: required.SOFA_GITHUB_INSTALLATION_ID,
      owner,
      privateKey: parsePrivateKey(required.SOFA_GITHUB_APP_PRIVATE_KEY),
    },
    client: {id: required.SOFA_GITHUB_CLIENT_ID, secret: required.SOFA_GITHUB_CLIENT_SECRET},
  };
}

function parsePrivateKey(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Reported below, without a cause that could show the key
  }
  if (key?.asymmetricKeyType !== 'rsa') {
    throw new Error('Invalid SOFA_GITHUB_APP_PRIVATE_KEY: it must be an RSA private key, as PEM');
  }
  return key;
}

/**
 * The source of the GitHub credentials of workspaces: tokens for the repos of their project, with no
 * more rights than they need. They are of the workspace's user if they have signed in, or else of the
 * app, whose tokens it reuses until they are about to expire.
 */
export class GitHubApp {
  private readonly config: GitHubAppConfig;
  private readonly logins: UserCredentialSource;
  /** The credentials of the app by workspace, permission and repos, oldest first. */
  private readonly cached = new Map<string, GitCredentialResponse>();
  /** The requests to GitHub that run, by the same keys. */
  private readonly pending = new Map<string, Promise<GitCredentialResponse>>();

  constructor(config: GitHubAppConfig, logins: UserCredentialSource) {
    this.config = config;
    this.logins = logins;
  }

  /**
   * Returns a credential for one repo, or for all the project's repos when the request has no path.
   *
   * @throws {InvalidRepoPathError}
   * @throws {RepoForbiddenError}
   * @throws {GitHubApiError}
   */
  async getCredential(
    caller: GitHubCaller,
    {host, path}: GitCredentialRequest,
  ): Promise<GitCredentialResponse> {
    if (host.toLowerCase() !== 'github.com') {
      throw new RepoForbiddenError('Sofa only has credentials for github.com');
    }
    const scope = this.resolveScope(caller, path);
    const userCredential =
      caller.kind === 'prepare'
        ? null
        : await this.logins.getCredential(caller.userId, {
            owner: this.config.owner,
            repos: scope.repos,
            permissions: GITHUB_PERMISSIONS[scope.permission],
          });
    return userCredential ?? this.getAppCredential(caller, scope);
  }

  /** Returns a credential of the app for a workspace or prepare. */
  private async getAppCredential(
    caller: GitHubCaller,
    scope: TokenScope,
  ): Promise<GitCredentialResponse> {
    // Repos in the key, so that an edited project does not get the tokens of its old repos
    const repoKey = scope.repos.map(name => name.toLowerCase()).sort();
    const prefix = cachePrefix(caller.kind, caller.id);
    const key = `${prefix}${scope.permission}:${repoKey.join(',')}`;
    const cached = this.cached.get(key);
    if (cached && isReusable(cached)) {
      return cached;
    }
    const pending = this.pending.get(key);
    if (pending) {
      return pending;
    }

    const minting = this.mintToken(scope);
    this.pending.set(key, minting);
    try {
      const credential = await minting;
      // Not after the caller's credentials were cleared, which forgets the request
      if (this.pending.get(key) === minting) {
        this.store(key, credential);
      }
      return credential;
    } finally {
      if (this.pending.get(key) === minting) {
        this.pending.delete(key);
      }
    }
  }

  /** Forgets the credentials of a workspace, those that GitHub is about to return included. */
  clearCredentials(workspaceId: string): void {
    this.forget(cachePrefix('workspace', workspaceId));
  }

  /** Forgets the credentials of a prepare, like `clearCredentials`. */
  clearPrepareCredentials(runId: string): void {
    this.forget(cachePrefix('prepare', runId));
  }

  private forget(prefix: string): void {
    for (const entries of [this.cached, this.pending]) {
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
        }
      }
    }
  }

  private resolveScope(caller: GitHubCaller, path?: string): TokenScope {
    const allowed = this.allowedRepos(caller);
    const readPermission = caller.kind === 'prepare' ? 'read-files' : 'read';

    if (path !== undefined) {
      const requested = parseRequestPath(path);
      if (!requested) {
        throw new InvalidRepoPathError('Must be the path of a GitHub repo, <owner>/<repo>');
      }
      const repo = this.isOwner(requested.owner) && allowed.get(requested.name.toLowerCase());
      if (repo) {
        return {repos: [repo.name], permission: repo.isWritable ? 'write' : readPermission};
      }
      throw new RepoForbiddenError(
        `The project has no access to ${requested.owner}/${requested.name}`,
      );
    }

    const repos = [...allowed.values()];
    if (repos.length === 0) {
      throw new RepoForbiddenError('The project has no GitHub repos');
    }
    // A token has the same rights on all its repos, so those to only read are left out
    const writable = repos.filter(({isWritable}) => isWritable);
    return writable.length > 0
      ? {repos: writable.map(({name}) => name), permission: 'write'}
      : {repos: repos.map(({name}) => name), permission: readPermission};
  }

  /** Returns the repos a caller can use, by lowercase name. A prepare can write to none. */
  private allowedRepos({kind, repos}: GitHubCaller): Map<string, AllowedRepo> {
    const allowed = new Map<string, AllowedRepo>();
    for (const projectRepo of repos) {
      const repo = parseRepoUrl(projectRepo.url);
      const key = repo?.name.toLowerCase();
      if (!repo || !key || !this.isOwner(repo.owner)) {
        continue;
      }
      const previous = allowed.get(key);
      allowed.set(key, {
        name: previous?.name ?? repo.name,
        // A project can list a repo twice: the least access wins
        isWritable:
          kind === 'workspace' &&
          'access' in projectRepo &&
          projectRepo.access === 'write' &&
          (previous?.isWritable ?? true),
      });
    }
    return allowed;
  }

  private isOwner(owner: string): boolean {
    return owner.toLowerCase() === this.config.owner.toLowerCase();
  }

  /** Keeps a credential, in place of the expired and then the oldest ones when there are too many. */
  private store(key: string, credential: GitCredentialResponse): void {
    this.cached.delete(key);
    for (const [otherKey, other] of this.cached) {
      if (!isReusable(other)) {
        this.cached.delete(otherKey);
      }
    }
    for (const oldestKey of this.cached.keys()) {
      if (this.cached.size < MAX_CACHED_CREDENTIALS) {
        break;
      }
      this.cached.delete(oldestKey);
    }
    this.cached.set(key, credential);
  }

  /** Asks GitHub for a token. The errors never contain the JWT or the token. */
  private async mintToken({repos, permission}: TokenScope): Promise<GitCredentialResponse> {
    const url = `https://api.github.com/app/installations/${this.config.installationId}/access_tokens`;
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'accept': 'application/vnd.github+json',
          'authorization': `Bearer ${this.createJwt()}`,
          'content-type': 'application/json',
          'user-agent': 'sofa-api',
          'x-github-api-version': '2022-11-28',
        },
        body: JSON.stringify({
          repositories: repos,
          permissions: GITHUB_PERMISSIONS[permission],
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 201) {
        body = await response.json();
      } else {
        await response.body?.cancel();
      }
    } catch (error) {
      // A syntax error quotes the answer, which can have the token
      const cause = error instanceof SyntaxError ? undefined : error;
      throw new GitHubApiError('GitHub did not answer with a token', {cause});
    }

    if (response.status === 404 || response.status === 422) {
      throw new RepoForbiddenError(
        `The GitHub App has no access to ${repos.join(', ')} (HTTP ${response.status})`,
      );
    }
    if (response.status !== 201) {
      throw new GitHubApiError(`GitHub answered HTTP ${response.status}`);
    }
    return toCredential(body);
  }

  /** Returns the JWT that proves to GitHub that this is the app. */
  private createJwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const parts = [
      {alg: 'RS256', typ: 'JWT'},
      // Issued a minute ago, in case GitHub's clock is behind
      {iss: this.config.appId, iat: now - 60, exp: now + 300},
    ];
    const content = parts
      .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
      .join('.');
    const signature = sign('RSA-SHA256', Buffer.from(content), this.config.privateKey);
    return `${content}.${signature.toString('base64url')}`;
  }
}

/** Returns the start of the keys of a caller's credentials, which no other caller shares. */
function cachePrefix(kind: GitHubCaller['kind'], id: string): string {
  return `${kind}:${id}:`;
}

/**
 * Returns the credential in GitHub's answer to a request for a token.
 *
 * @throws {GitHubApiError} If it has none. The error has nothing of the answer.
 */
export function toCredential(answer: unknown): GitCredentialResponse {
  const result = TokenResponseSchema.safeParse(answer);
  if (!result.success) {
    throw new GitHubApiError('GitHub answered without a valid token');
  }
  return {
    username: 'x-access-token',
    password: result.data.token,
    expiresAt: result.data.expires_at,
  };
}

/** Returns whether a credential is valid for long enough to give it out again. */
export function isReusable({expiresAt}: GitCredentialResponse): boolean {
  return Date.parse(expiresAt) - Date.now() > EXPIRY_MARGIN_MS;
}

/** Parses the path that Git, Git LFS or `gh` asks a credential for. */
function parseRequestPath(path: string): RepoPath | null {
  return parseRepoPath(
    path.replaceAll(/^\/+|\/+$/g, '').replace(/\/info\/lfs(?:\/objects\/batch)?$/, ''),
  );
}

/** Parses the URL of a project's repo. Returns null if it is not on GitHub. */
export function parseRepoUrl(url: string): RepoPath | null {
  // Not with `URL`, which would resolve `..` and hide a port
  const path = /^https:\/\/github\.com\/(.+)$/i.exec(url)?.[1];
  // Git accepts a slash at the end
  return path === undefined ? null : parseRepoPath(path.replace(/\/$/, ''));
}

/** Parses `<owner>/<repo>`, with or without `.git`. Returns null for anything else. */
function parseRepoPath(path: string): RepoPath | null {
  const [owner = '', repo = '', ...others] = path.split('/');
  const name = repo.replace(/\.git$/i, '');
  return others.length === 0 && OWNER_PATTERN.test(owner) && isRepoName(name)
    ? {owner, name}
    : null;
}

function isRepoName(name: string): boolean {
  // GitHub has no repo whose name ends in `.git`, and could take it for the one without
  return REPO_NAME_PATTERN.test(name) && name !== '.' && !/\.\.|\.git$/i.test(name);
}
