import {
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  type Resources,
  type Workspace,
} from '@sofa/contract';
import type {Database} from '../src/database.ts';
import type {GitHubUserTokens} from '../src/github-user-tokens.ts';
import {MetorialProxy} from '../src/metorial-proxy.ts';
import {ProviderTokenManager} from '../src/provider-tokens.ts';
import type {SelfIdentity} from '../src/self-actor.ts';
import {UserLogins} from '../src/user-logins.ts';
import {identifyUser} from '../src/user-store.ts';
import type {WorkspaceRuntime} from '../src/workspace-manifests.ts';

const DATES = {createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:00.000Z'};

/** The resources of the projects in tests. */
export const RESOURCES: Resources = {
  requests: {cpu: '250m', memory: '3Gi'},
  limits: {cpu: null, memory: '8Gi'},
  storage: '25Gi',
};

/** Returns the config of a project with these fields, the resources above and the other defaults. */
export function projectConfig(fields: {name: string; [field: string]: unknown}): ProjectConfig {
  return ProjectConfigSchema.parse({resources: RESOURCES, ...fields});
}

/** A stored project with every kind of mount, and two repos. */
export const PROJECT: Project = {
  ...projectConfig({
    name: 'watch_club',
    setupCommand: './setup.sh',
    devCommand: 'pnpm dev',
    instructions: 'Be brief.\n',
    repos: [
      {name: 'watch_club', url: 'https://github.com/nat-e/watch_club.git', defaultBranch: 'rust'},
      {name: 'docs', url: 'https://github.com/nat-e/docs.git', access: 'read'},
    ],
    services: [
      {
        name: 'db',
        image: 'postgres:18.3-trixie',
        variables: {POSTGRES_PASSWORD: 'postgres'},
        mounts: [
          {path: '/var/lib/postgresql/18/docker', folder: 'services/db'},
          {path: '/var/run/postgresql'},
        ],
      },
      {
        name: 'radarr',
        image: 'lscr.io/linuxserver/radarr:6.2.1',
        mounts: [{path: '/media', folder: 'repos/watch_club/tmp/catalog'}, {path: '/run'}],
      },
    ],
  }),
  id: '0197f3a0-0000-7000-8000-000000000001',
  preparedAt: null,
  prepareError: null,
  prepareState: 'idle',
  ...DATES,
};

/** A workspace of `PROJECT` that is starting. */
export const WORKSPACE: Workspace = {
  id: '0197f3a0-0000-7000-8000-000000000002',
  name: 'fix-login',
  project: 'watch_club',
  user: {login: 'ada@example.com', name: 'Ada'},
  state: 'starting',
  waitsForLogin: false,
  agentState: 'idle',
  waitingFor: null,
  failureReason: null,
  branches: [
    {repo: 'watch_club', branch: 'sofa/fix-login'},
    {repo: 'docs', branch: 'main'},
  ],
  links: [],
  lastActiveAt: DATES.createdAt,
  ...DATES,
};

/** The token in the addresses of the previews of `WORKSPACE`. */
export const PREVIEW_TOKEN = '0123456789abcdef'.repeat(2);

/** An SSH public key. */
export const PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';

/** The settings of a cluster like klabs. */
export const RUNTIME: WorkspaceRuntime = {
  image: 'ghcr.io/nat-e/sofa-workspace:sha-1234567',
  storageClass: 'sofa-workspace',
  priorityClass: 'sofa-workspace',
  internalApiUrl: 'http://sofa-api-internal.sofa.svc.cluster.local:8082',
};

/** The names of a Sofa with a GitHub App and another account. */
export const SELF: SelfIdentity = {
  githubAppId: '12345',
  githubAppSlug: 'sofa-klabs',
  actors: new Set(['sofa@example.com']),
};

const ENCRYPTION_KEY = Buffer.alloc(32, 1);

/** The origin of the private listener in tests. */
export const PRIVATE_URL = 'https://sofa.example';

/** Returns the options of the apps about what Sofa stores encrypted, and where users sign in to nothing. */
export function encryptionOptions(database: Database): {
  encryptionKey: Buffer;
  providerTokens: ProviderTokenManager;
  userLogins: UserLogins;
  privateUrl: string;
  metorialProxy: MetorialProxy;
} {
  const providerTokens = new ProviderTokenManager({
    database,
    encryptionKey: ENCRYPTION_KEY,
    onProviderLoginNeeded: () => undefined,
  });
  const userLogins = new UserLogins({
    database,
    encryptionKey: ENCRYPTION_KEY,
    callbackUrl: `${PRIVATE_URL}/login/callback`,
    serviceOf: () => {
      throw new Error('There are no services');
    },
    onLoginNeeded: () => undefined,
    onSignedIn: () => undefined,
  });
  return {
    encryptionKey: ENCRYPTION_KEY,
    providerTokens,
    userLogins,
    privateUrl: PRIVATE_URL,
    metorialProxy: new MetorialProxy({userLogins, privateUrl: PRIVATE_URL}),
  };
}

/** The source of the GitHub credentials of users who have not signed in. */
export const NO_GITHUB_LOGINS: Pick<GitHubUserTokens, 'getCredential'> = {
  getCredential: () => Promise.resolve(null),
};

/** The headers with which Tailscale Serve says that Ada sends a request. */
export const USER_HEADERS = {
  'Tailscale-User-Login': 'ada@example.com',
  'Tailscale-User-Name': 'Ada',
};

/** Returns the headers that Tailscale adds to the requests of a user, or to those of nobody. */
export function headersOf(user: {login: string; name?: string} | null): Record<string, string> {
  return user
    ? {
        'tailscale-user-login': user.login,
        ...(user.name === undefined ? {} : {'tailscale-user-name': user.name}),
      }
    : {};
}

/** Returns the ID of Ada, who is stored if she is not yet. */
export async function adaId(database: Database): Promise<string> {
  return (await identifyUser(database, {login: 'ada@example.com', name: 'Ada'})).id;
}
