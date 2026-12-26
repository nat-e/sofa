import {
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  type Resources,
  type Workspace,
} from '@sofa/contract';
import type {SelfIdentity} from '../src/self-actor.ts';
import type {WorkspaceRuntime} from '../src/workspace-manifests.ts';
import type {FailureListeners} from '../src/workspace-store.ts';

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
    secretName: 'sofa-project-watch-club',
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
  kind: 'task',
  state: 'starting',
  agentState: 'idle',
  waitingFor: null,
  prompt: 'Fix the login',
  failureReason: null,
  branches: [
    {repo: 'watch_club', branch: 'sofa/fix-login'},
    {repo: 'docs', branch: 'main'},
  ],
  scheduleId: null,
  eventRuleId: null,
  links: [],
  endedAt: null,
  autoWakesInARow: 0,
  autoWakeLimitedAt: null,
  lastActiveAt: DATES.createdAt,
  ...DATES,
};

/** The token in the addresses of the previews of `WORKSPACE`. */
export const PREVIEW_TOKEN = '0123456789abcdef'.repeat(2);

/** An SSH public key. */
export const PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';

/** The settings of a cluster like klabs, without dotfiles. */
export const RUNTIME: WorkspaceRuntime = {
  image: 'ghcr.io/nat-e/sofa-workspace:sha-1234567',
  storageClass: 'sofa-workspace',
  priorityClass: 'sofa-workspace',
  internalApiUrl: 'http://sofa-api-internal.sofa.svc.cluster.local:8082',
  jobTimeoutMs: 7_200_000,
  outpostEnabled: false,
};

/** The names of a Sofa with a GitHub App and another account. */
export const SELF: SelfIdentity = {
  githubAppId: '12345',
  githubAppSlug: 'sofa-klabs',
  actors: new Set(['sofa@example.com']),
};

/** Listeners that ignore the failure of a workspace. */
export const NO_LISTENERS: FailureListeners = {
  onWorkspaceFailed: () => undefined,
  onSchedulePaused: () => undefined,
  onEventRulePaused: () => undefined,
};
