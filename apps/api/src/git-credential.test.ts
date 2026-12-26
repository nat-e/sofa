import {generateKeyPairSync} from 'node:crypto';
import {ProjectConfigSchema} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createGitHubApp} from './github.ts';
import {createInternalApp} from './internal-app.ts';
import {ClusterRefusedError} from './k8s.ts';
import {createProject, replaceProject} from './project-store.ts';
import {WorkspaceSyncCoordinator} from './sync.ts';
import {createWorkspace, fillSlots, issueToken, type WorkspaceVersion} from './workspace-store.ts';

const PEM = generateKeyPairSync('rsa', {modulusLength: 2048})
  .privateKey.export({type: 'pkcs8', format: 'pem'})
  .toString();

const MIXED = ProjectConfigSchema.parse({
  name: 'mixed',
  repos: [
    {name: 'app', url: 'https://github.com/nat-e/watch_club.git', access: 'branches'},
    {name: 'site', url: 'https://github.com/nat-e/site', access: 'direct'},
    {name: 'docs', url: 'https://github.com/nat-e/docs.git', access: 'read'},
    {name: 'twice', url: 'https://github.com/nat-e/Twice.git', access: 'direct'},
    {name: 'twice-read', url: 'https://github.com/nat-e/twice', access: 'read'},
    {name: 'infra', url: 'https://github.com/nat-e/klabs.git', access: 'direct'},
    {name: 'other', url: 'https://github.com/someone/other.git', access: 'direct'},
  ],
});
const LIFE = ProjectConfigSchema.parse({name: 'life'});

const fetchMock = vi.fn<typeof fetch>();

let database: Database;
let sql: Client;
let internalApp: Hono;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const github = createGitHubApp({
    SOFA_GITHUB_APP_ID: '1',
    SOFA_GITHUB_INSTALLATION_ID: '2',
    SOFA_GITHUB_OWNER: 'Nat-E',
    SOFA_GITHUB_APP_PRIVATE_KEY: PEM,
    SOFA_CHEZMOI_REPO: 'https://github.com/nat-e/dotfiles.git',
  });
  internalApp = createInternalApp({
    database,
    workspaces: createTestManager(database, new FakeCluster()),
    syncs: new WorkspaceSyncCoordinator(),
    github,
  });
  fetchMock.mockReset().mockImplementation(async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    return Response.json({token: 'ghs_secret', expires_at: expiresAt}, {status: 201});
  });
  vi.stubGlobal('fetch', fetchMock);

  await createProject(database, MIXED);
  await createProject(database, LIFE);
  token = await startWorkspace('mixed');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await database.close();
  await sql.end();
});

/** Starts a workspace without a pod, and returns its token. */
async function startWorkspace(project: string): Promise<string> {
  await createWorkspace(database, {project});
  const started: WorkspaceVersion[] = [];
  await fillSlots(database, async (_transaction, workspace) => {
    started.push(workspace);
  });
  const [workspace] = started;
  return (workspace && (await issueToken(database, workspace))) ?? '';
}

async function requestCredential(
  body: unknown = {host: 'github.com'},
  app = internalApp,
  bearer = token,
): Promise<Response> {
  return app.request('/internal/git-credential', {
    method: 'POST',
    headers: {authorization: `Bearer ${bearer}`},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function errorCode(response: Response): Promise<unknown> {
  return (await response.json()).error.code;
}

/** Returns the repos and the permission of the last token that GitHub was asked for. */
function requestedScope() {
  const body = JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
  expect(body.permissions).toEqual({
    contents: body.permissions.contents,
    pull_requests: body.permissions.contents,
    metadata: 'read',
  });
  return [body.repositories, body.permissions.contents];
}

/** Returns what is logged until the test ends. */
function captureLog(): string[] {
  const lines: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    lines.push(String(line));
    return true;
  });
  onTestFinished(() => {
    write.mockRestore();
  });
  return lines;
}

it('gives a workspace a credential, and never logs a secret', async () => {
  const lines = captureLog();

  const response = await requestCredential({host: 'github.com', path: 'nat-e/watch_club.git'});

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    username: 'x-access-token',
    password: 'ghs_secret',
    expiresAt: expect.any(String),
  });

  fetchMock.mockResolvedValueOnce(new Response('ghs_secret', {status: 201}));
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed', {cause: new Error('No route')}));
  await requestCredential({host: 'github.com', path: 'nat-e/docs'});
  await requestCredential({host: 'github.com', path: 'nat-e/docs'});

  const log = lines.join('');
  const jwt = new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization') ?? '';
  expect(jwt).toMatch(/^Bearer ey/);
  expect(log).toContain('No token from GitHub');
  for (const secret of ['ghs_secret', 'Bearer', jwt.split('.')[2], token, PEM.split('\n')[1]]) {
    expect(log).not.toContain(secret);
  }
});

describe('the order of the checks', () => {
  it.each([
    ['starting', 200],
    ['running', 200],
    ['sleeping', 401],
    ['queued', 401],
    ['proposed', 401],
    ['asleep', 401],
    ['failed', 401],
    ['archived', 401],
  ])('answers a workspace that is %s with %i', async (state, status) => {
    await sql.query('UPDATE "Workspace" SET state = $1', [state]);

    expect((await requestCredential()).status).toBe(status);
    const unconfigured = await requestCredential(
      '{',
      createInternalApp({
        database,
        workspaces: createTestManager(database, new FakeCluster()),
        syncs: new WorkspaceSyncCoordinator(),
        github: null,
      }),
    );
    expect(unconfigured.status).toBe(status === 200 ? 503 : 401);
  });

  it('checks the token first, then the app, the body and the scope', async () => {
    const unconfigured = createInternalApp({
      database,
      workspaces: createTestManager(database, new FakeCluster()),
      syncs: new WorkspaceSyncCoordinator(),
      github: null,
    });
    const forbidden = {host: 'gitlab.com', path: '../klabs'};

    const answers = [
      await requestCredential('{', unconfigured, 'wrong'),
      await requestCredential('{', unconfigured),
      await requestCredential('{'),
      await requestCredential(forbidden),
      await requestCredential({...forbidden, host: 'github.com'}),
    ];

    expect(answers.map(({status}) => status)).toEqual([401, 503, 400, 403, 400]);
    expect(await Promise.all(answers.map(answer => errorCode(answer)))).toEqual([
      'UNAUTHORIZED',
      'GITHUB_NOT_CONFIGURED',
      'VALIDATION_ERROR',
      'FORBIDDEN',
      'VALIDATION_ERROR',
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, {host: ''}, {host: 'github.com', path: ''}, {host: 'github.com', repo: 'a'}])(
    'refuses the body %j',
    async body => {
      const response = await requestCredential(body);

      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('VALIDATION_ERROR');
    },
  );
});

describe('the scope', () => {
  it.each(['task', 'desk', 'job'])('gives a %s the rights its project has', async kind => {
    await sql.query('UPDATE "Workspace" SET kind = $1', [kind]);
    const scopes: Record<string, unknown> = {};

    for (const name of ['watch_club', 'site', 'docs', 'TWICE']) {
      const response = await requestCredential({host: 'github.com', path: `nat-e/${name}.git`});
      expect(response.status).toBe(200);
      scopes[name] = requestedScope();
    }

    expect(scopes).toEqual({
      watch_club: [['watch_club'], 'write'],
      site: [['site'], 'write'],
      docs: [['docs'], 'read'],
      TWICE: [['Twice'], 'read'],
    });
    expect((await requestCredential()).status).toBe(200);
    expect(requestedScope()).toEqual([['watch_club', 'site'], 'write']);
  });

  it('only lets a triage read', async () => {
    await sql.query(`UPDATE "Workspace" SET kind = 'triage'`);

    await requestCredential({host: 'github.com', path: 'nat-e/site'});
    expect(requestedScope()).toEqual([['site'], 'read']);
    await requestCredential();
    expect(requestedScope()).toEqual([['watch_club', 'site', 'docs', 'Twice'], 'read']);
  });

  it.each(['nat-e/watch_club.git/info/lfs', 'nat-e/watch_club.git/info/lfs/objects/batch'])(
    'accepts the path %s of Git LFS',
    async path => {
      expect((await requestCredential({host: 'github.com', path})).status).toBe(200);
      expect(requestedScope()).toEqual([['watch_club'], 'write']);
    },
  );

  it.each([
    ['github.com', 'nat-e/klabs', 403],
    ['github.com', 'nat-e/KLABS.git', 403],
    ['github.com', 'nat-e/klabs.git/info/lfs', 403],
    ['github.com', 'nat-e/unlisted', 403],
    ['github.com', 'someone/other', 403],
    ['github.com', 'someone/watch_club', 403],
    ['gitlab.com', 'nat-e/watch_club', 403],
    ['github.com', 'nat-e/watch_club/../../klabs', 400],
    ['github.com', 'nat-e/watch_club/tree/main', 400],
    ['github.com', 'nat-e/%6blabs', 400],
  ])('refuses %s/%s with %i', async (host, path, status) => {
    expect((await requestCredential({host, path})).status).toBe(status);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('only reads the files of the dotfiles, even without repos', async () => {
    const life = await startWorkspace('life');
    const request = {host: 'github.com', path: 'nat-e/dotfiles.git'};

    for (const bearer of [token, life]) {
      expect((await requestCredential(request, internalApp, bearer)).status).toBe(200);
      expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
        repositories: ['dotfiles'],
        permissions: {contents: 'read', metadata: 'read'},
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives a project that lists the dotfiles its own rights on them', async () => {
    const dotfiles = {
      name: 'dotfiles',
      url: 'https://github.com/nat-e/dotfiles.git',
      defaultBranch: 'main',
      access: 'branches',
    } as const;
    await replaceProject(database, {...MIXED, repos: [...MIXED.repos, dotfiles]});

    await requestCredential({host: 'github.com', path: 'nat-e/dotfiles.git'});

    expect(requestedScope()).toEqual([['dotfiles'], 'write']);
  });

  it('refuses a project without repos', async () => {
    const response = await requestCredential(undefined, internalApp, await startWorkspace('life'));

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('FORBIDDEN');
  });

  it('follows the project when it changes', async () => {
    const request = {host: 'github.com', path: 'nat-e/watch_club'};
    await requestCredential(request);
    const repos = MIXED.repos.filter(({name}) => name !== 'app');

    await replaceProject(database, {...MIXED, repos});

    expect((await requestCredential(request)).status).toBe(403);
  });
});

it.each([
  [404, 403, 'FORBIDDEN'],
  [422, 403, 'FORBIDDEN'],
  [401, 502, 'GITHUB_API_ERROR'],
  [429, 502, 'GITHUB_API_ERROR'],
  [500, 502, 'GITHUB_API_ERROR'],
])('answers when GitHub answers %i with %i', async (githubStatus, status, code) => {
  fetchMock.mockResolvedValue(new Response(null, {status: githubStatus}));

  const response = await requestCredential();

  expect(response.status).toBe(status);
  expect(await errorCode(response)).toBe(code);
});

describe('the end of a workspace', () => {
  it('is announced once when it is removed, and its token stops working', async () => {
    const revoked: string[] = [];
    const manager = createTestManager(database, new FakeCluster(), {
      onWorkspaceRevoked: id => {
        revoked.push(id);
      },
    });
    const {rows} = await sql.query('SELECT id, name FROM "Workspace"');

    await manager.remove(rows[0].name);
    await manager.remove(rows[0].name);

    expect(revoked).toEqual([rows[0].id]);
    expect((await requestCredential()).status).toBe(401);
  });

  it('is announced when it fails', async () => {
    const revoked: string[] = [];
    const cluster = new FakeCluster();
    cluster.before = method => {
      if (method === 'createPod') {
        throw new ClusterRefusedError('Refused');
      }
    };
    const manager = createTestManager(database, cluster, {
      onWorkspaceRevoked: id => {
        revoked.push(id);
      },
    });
    onTestFinished(() => manager.stop());
    await manager.start();

    const workspace = await manager.create({project: 'life'});

    await expect.poll(() => revoked).toEqual([workspace?.id]);
  });
});
