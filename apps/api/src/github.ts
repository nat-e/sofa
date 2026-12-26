import {createPrivateKey, type KeyObject, sign} from 'node:crypto';
import type {
  GitCredentialRequest,
  GitCredentialResponse,
  RepoAccess,
  WorkspaceKind,
} from '@sofa/contract';
import {z} from 'zod';

const REQUEST_TIMEOUT_MS = 10_000;

/** The time a token must still be valid for to be reused. GitHub's last an hour. */
const EXPIRY_MARGIN_MS = 5 * 60_000;

/** The most tokens to keep. */
const MAX_CACHED_CREDENTIALS = 256;

/** The repos no workspace gets, whatever its project lists. The CI of `klabs` is cluster admin. */
const HARD_DENIED_REPOS: readonly string[] = ['klabs'];

const ID_PATTERN = /^[1-9]\d*$/;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The part of GitHub's answer to a new installation token that Sofa uses. */
const InstallationTokenSchema = z.object({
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

/** The part of a workspace or a prepare that decides which repos it can use, and how. */
export interface GitHubUser {
  /** The ID of the workspace, or of the prepare's run. */
  id: string;
  /** A `prepare` only reads the files of its project's repos, and never the dotfiles. */
  kind: WorkspaceKind | 'prepare';
  /** The repos of its project. */
  repos: ReadonlyArray<{url: string; access: RepoAccess}>;
}

/** Returns the user that stands for a prepare. */
export function prepareUser(runId: string, repos: ReadonlyArray<{url: string}>): GitHubUser {
  return {
    id: runId,
    kind: 'prepare',
    repos: repos.map(({url}) => ({url, access: 'read'})),
  };
}

interface GitHubAppConfig {
  appId: string;
  installationId: string;
  /** The account whose repos the app is installed on. */
  owner: string;
  privateKey: KeyObject;
  /** The lowercase names of the repos that no workspace gets. */
  deniedRepos: ReadonlySet<string>;
  /** The name of the dotfiles repo, which every workspace can read. */
  dotfilesRepo: string | null;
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

/** The rights of a token. `read-files` leaves out the pull requests, which `read` has. */
type TokenPermission = 'read' | 'write' | 'read-files';

/** The rights that a token asks GitHub for. */
const GITHUB_PERMISSIONS: Record<TokenPermission, Record<string, 'read' | 'write'>> = {
  'read': {contents: 'read', pull_requests: 'read', metadata: 'read'},
  'write': {contents: 'write', pull_requests: 'write', metadata: 'read'},
  'read-files': {contents: 'read', metadata: 'read'},
};

/**
 * Returns the GitHub App that the `SOFA_GITHUB_*` variables describe, or null if there is none. Its
 * workspaces can also read `SOFA_CHEZMOI_REPO`, if it is one of the owner's repos on GitHub.
 *
 * @throws {Error} If they are incomplete or not valid, or if the dotfiles repo is a denied one. The message never contains the private key.
 */
export function createGitHubApp(env: NodeJS.ProcessEnv): GitHubApp | null {
  const required = {
    SOFA_GITHUB_APP_ID: env.SOFA_GITHUB_APP_ID ?? '',
    SOFA_GITHUB_INSTALLATION_ID: env.SOFA_GITHUB_INSTALLATION_ID ?? '',
    SOFA_GITHUB_OWNER: env.SOFA_GITHUB_OWNER ?? '',
    SOFA_GITHUB_APP_PRIVATE_KEY: env.SOFA_GITHUB_APP_PRIVATE_KEY ?? '',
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

  const deniedRepos = parseDeniedRepos(env.SOFA_GITHUB_DENIED_REPOS ?? '');
  return new GitHubApp({
    appId: required.SOFA_GITHUB_APP_ID,
    installationId: required.SOFA_GITHUB_INSTALLATION_ID,
    owner,
    privateKey: parsePrivateKey(required.SOFA_GITHUB_APP_PRIVATE_KEY),
    deniedRepos,
    dotfilesRepo: parseDotfilesRepo(env.SOFA_CHEZMOI_REPO ?? '', owner, deniedRepos),
  });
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

function parseDeniedRepos(names: string): Set<string> {
  const denied = new Set(HARD_DENIED_REPOS);
  for (const name of names.split(',').map(item => item.trim())) {
    if (name === '') {
      continue;
    }
    // An entry that matches no repo would silently allow what it should deny
    if (!isRepoName(name)) {
      throw new Error(`Invalid SOFA_GITHUB_DENIED_REPOS: "${name}" is not the name of a repo`);
    }
    denied.add(name.toLowerCase());
  }
  return denied;
}

/** Returns the name of the dotfiles repo, or null if it is not one of the owner's on GitHub. */
function parseDotfilesRepo(
  url: string,
  owner: string,
  deniedRepos: ReadonlySet<string>,
): string | null {
  const repo = parseRepoUrl(url);
  if (repo?.owner.toLowerCase() !== owner.toLowerCase()) {
    return null;
  }
  if (deniedRepos.has(repo.name.toLowerCase())) {
    throw new Error(`Invalid SOFA_CHEZMOI_REPO: no workspace may have access to ${repo.name}`);
  }
  return repo.name;
}

/**
 * The GitHub App that gives workspaces their credentials: tokens for the repos of their project,
 * with no more rights than they need. Reuses a workspace's tokens until they are about to expire.
 */
export class GitHubApp {
  private readonly config: GitHubAppConfig;
  /** The credentials by workspace, permission and repos, oldest first. */
  private readonly cached = new Map<string, GitCredentialResponse>();
  /** The requests to GitHub that run, by the same keys. */
  private readonly pending = new Map<string, Promise<GitCredentialResponse>>();

  constructor(config: GitHubAppConfig) {
    this.config = config;
  }

  /**
   * Returns a credential for one repo, or for all the project's repos when the request has no path.
   * The dotfiles are not among those: they need their path.
   *
   * @throws {InvalidRepoPathError}
   * @throws {RepoForbiddenError}
   * @throws {GitHubApiError}
   */
  async getCredential(
    user: GitHubUser,
    {host, path}: GitCredentialRequest,
  ): Promise<GitCredentialResponse> {
    if (host.toLowerCase() !== 'github.com') {
      throw new RepoForbiddenError('Sofa only has credentials for github.com');
    }
    const scope = this.resolveScope(user, path);

    // Repos in the key, so that an edited project does not get the tokens of its old repos
    const repoKey = scope.repos.map(name => name.toLowerCase()).sort();
    const prefix = cachePrefix(user.kind === 'prepare' ? 'prepare' : 'workspace', user.id);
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
      // Not after the user's credentials were cleared, which forgets the request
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

  private resolveScope(user: GitHubUser, path?: string): TokenScope {
    const allowed = this.allowedRepos(user);
    const isPrepare = user.kind === 'prepare';
    const readPermission = isPrepare ? 'read-files' : 'read';

    if (path !== undefined) {
      const requested = parseRequestPath(path);
      if (!requested) {
        throw new InvalidRepoPathError('Must be the path of a GitHub repo, <owner>/<repo>');
      }
      const key = requested.name.toLowerCase();
      if (this.isOwner(requested.owner)) {
        const repo = allowed.get(key);
        if (repo) {
          return {repos: [repo.name], permission: repo.isWritable ? 'write' : readPermission};
        }
        // Comes second, as a project that lists the dotfiles can have more rights on them
        const {dotfilesRepo} = this.config;
        if (!isPrepare && dotfilesRepo !== null && key === dotfilesRepo.toLowerCase()) {
          return {repos: [dotfilesRepo], permission: 'read-files'};
        }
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

  /** Returns the repos a user can use, by lowercase name. */
  private allowedRepos({kind, repos}: GitHubUser): Map<string, AllowedRepo> {
    const canWrite = kind !== 'triage' && kind !== 'prepare';
    const allowed = new Map<string, AllowedRepo>();
    for (const {url, access} of repos) {
      const repo = parseRepoUrl(url);
      const key = repo?.name.toLowerCase();
      if (!repo || !key || !this.isOwner(repo.owner) || this.config.deniedRepos.has(key)) {
        continue;
      }
      const previous = allowed.get(key);
      allowed.set(key, {
        name: previous?.name ?? repo.name,
        // A project can list a repo twice: the least access wins
        isWritable: canWrite && access !== 'read' && (previous?.isWritable ?? true),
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
    const result = InstallationTokenSchema.safeParse(body);
    if (!result.success) {
      throw new GitHubApiError('GitHub answered without a valid token');
    }
    return {
      username: 'x-access-token',
      password: result.data.token,
      expiresAt: result.data.expires_at,
    };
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

/** Returns the start of the keys of a user's credentials, which no other user shares. */
function cachePrefix(owner: 'workspace' | 'prepare', id: string): string {
  return `${owner}:${id}:`;
}

function isReusable({expiresAt}: GitCredentialResponse): boolean {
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
