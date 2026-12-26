import {generateKeyPairSync} from 'node:crypto';
import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  ProjectSchema,
} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {PREVIEW_TOKEN, PROJECT, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createGitHubApp, type GitHubApp, prepareUser} from './github.ts';
import {createInternalApp} from './internal-app.ts';
import {ClusterRefusedError} from './k8s.ts';
import {
  issuePrepareToken,
  type OnPrepareFailed,
  requestNightlyPrepares,
  requestPrepare,
  type StartingPrepare,
} from './prepare-store.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {Reconciler} from './reconciler.ts';
import {WorkspaceSyncCoordinator} from './sync.ts';
import {buildPod, buildPreparePod, buildPreparePvc, buildPvc} from './workspace-manifests.ts';
import {createWorkspace, fillSlots} from './workspace-store.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const OLD_RUN_ID = '0197f3a0-0000-7000-8000-00000000000a';
const UNKNOWN_RUN_ID = '0197f3a0-0000-7000-8000-00000000000b';

const REPOS = [
  {name: 'app', url: 'https://github.com/nat-e/watch_club.git', access: 'direct'},
  {name: 'infra', url: 'https://github.com/nat-e/klabs.git', access: 'direct'},
  {name: 'docs', url: 'https://github.com/nat-e/docs.git', access: 'read'},
] as const;
const WATCH_CLUB = ProjectConfigSchema.parse({
  name: 'watch_club',
  size: 'large',
  setupCommand: './setup.sh',
  repos: REPOS,
  services: PROJECT.services,
});
/** A project with nothing to prepare. */
const LIFE = ProjectConfigSchema.parse({name: 'life'});

const PEM = generateKeyPairSync('rsa', {modulusLength: 2048})
  .privateKey.export({type: 'pkcs8', format: 'pem'})
  .toString();

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let reconciler: Reconciler;
let github: GitHubApp | null;
let revoked: string[];
let onPrepareFailed: ReturnType<typeof vi.fn<OnPrepareFailed>>;
let onSlotsFreed: ReturnType<typeof vi.fn<() => Promise<void>>>;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  github = createGitHubApp({
    SOFA_GITHUB_APP_ID: '1',
    SOFA_GITHUB_INSTALLATION_ID: '2',
    SOFA_GITHUB_OWNER: 'nat-e',
    SOFA_GITHUB_APP_PRIVATE_KEY: PEM,
    SOFA_CHEZMOI_REPO: 'https://github.com/nat-e/dotfiles.git',
  });
  fetchMock.mockReset().mockImplementation(async () => {
    const expiresAt = new Date(Date.now() + 60 * MINUTE).toISOString();
    return Response.json({token: 'ghs_secret', expires_at: expiresAt}, {status: 201});
  });
  vi.stubGlobal('fetch', fetchMock);

  revoked = [];
  const onPrepareRevoked = (runId: string) => {
    revoked.push(runId);
    github?.clearPrepareCredentials(runId);
  };
  onPrepareFailed = vi.fn<OnPrepareFailed>();
  manager = createTestManager(database, cluster, {onPrepareRevoked, onPrepareFailed});
  onSlotsFreed = vi.fn(() => manager.requestSchedule());
  reconciler = new Reconciler({
    database,
    cluster,
    onWorkspaceFailed: () => undefined,
    onSchedulePaused: () => undefined,
    onWorkspaceRevoked: () => undefined,
    onPrepareRevoked,
    onPrepareFailed,
    onSlotsFreed,
    intervalMs: 30 * SECOND,
    idleSleepMs: 30 * MINUTE,
    jobTimeoutMs: 120 * MINUTE,
  });
  await createProject(database, WATCH_CLUB);
  await createProject(database, LIFE);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await reconciler.stop();
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Sends a request as the CLI. A `body` that is not text is sent as JSON. */
async function request(method: string, path: string, body?: unknown): Promise<Response> {
  const app = createPrivateApp({
    database,
    workspaces: manager,
    schedules: manager.schedules,
    syncs: new WorkspaceSyncCoordinator(),
    version: 'dev',
  });
  return app.request(`/v1/projects/${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function errorCode(response: Response): Promise<unknown> {
  return (await response.json()).error.code;
}

async function readProject(name = 'watch_club'): Promise<Project> {
  return ProjectSchema.parse(await (await request('GET', name)).json());
}

/** Returns the columns of a project, those that the API does not show included. */
async function readRow(name = 'watch_club'): Promise<Record<string, unknown>> {
  return (await sql.query('SELECT * FROM "Project" WHERE name = $1', [name])).rows[0];
}

/** Changes columns of a project directly. */
async function setColumns(columns: Record<string, unknown>, name = 'watch_club'): Promise<void> {
  const changes = Object.keys(columns).map((column, index) => `"${column}" = $${index + 2}`);
  await sql.query(`UPDATE "Project" SET ${changes.join(', ')} WHERE name = $1`, [
    name,
    ...Object.values(columns),
  ]);
}

function ago(milliseconds: number): Date {
  return new Date(Date.now() - milliseconds);
}

/** Fills the slots without any jobs. Returns the prepares that started, and how many workspaces. */
async function fill(): Promise<{prepares: StartingPrepare[]; workspaceCount: number}> {
  const prepares: StartingPrepare[] = [];
  let workspaceCount = 0;
  await fillSlots(
    database,
    async () => {
      workspaceCount++;
    },
    async (_transaction, prepare) => {
      prepares.push(prepare);
    },
  );
  return {prepares, workspaceCount};
}

/** Gives a prepare of Watch Club its slot, without any jobs. */
async function startPrepare(fresh = false): Promise<StartingPrepare> {
  await requestPrepare(database, 'watch_club', {fresh});
  const [prepare] = (await fill()).prepares;
  if (!prepare) {
    throw new Error('No prepare started');
  }
  return prepare;
}

function addPrepareResources(runId: string, preparedRunId: string | null = null): void {
  const start = {runId, token: 'token', preparedRunId};
  cluster.addPod(buildPreparePod(PROJECT, start, RUNTIME), {createdAt: ago(5 * MINUTE)});
  addCopy(runId);
}

function addCopy(runId: string, createdAt = ago(5 * MINUTE)): void {
  cluster.addPvc(buildPreparePvc(PROJECT, runId, RUNTIME), {createdAt});
}

/** Makes the pod of a prepare succeed, except for the exit code of its service `db`. */
async function finishSetup(runId: string, dbExitCode = 0): Promise<void> {
  const pod = await cluster.getPreparePod(runId);
  const stopped = {terminatedReason: 'Completed', terminatedExitCode: 0};
  cluster.changePod(`prep-${runId}`, {
    phase: 'Succeeded',
    initContainers: (pod?.initContainers ?? []).map(container => ({
      ...container,
      ...stopped,
      ...(container.name === 'db' ? {terminatedExitCode: dbExitCode} : {}),
    })),
    containers: (pod?.containers ?? []).map(container => ({...container, ...stopped})),
  });
}

/** Waits until the pod of the prepare that runs exists. Returns the prepare and its token. */
async function waitForPreparePod(): Promise<{runId: string; token: string}> {
  let runId = '';
  await expect
    .poll(async () => {
      runId = String((await readRow()).preparingRunId);
      return cluster.pods.has(`prep-${runId}`);
    })
    .toBe(true);
  const env = cluster.pods.get(`prep-${runId}`)?.spec.containers[0]?.env ?? [];
  return {runId, token: env.find(({name}) => name === 'SOFA_PREPARE_TOKEN')?.value ?? ''};
}

/** Makes jobs that wait to try again run now. */
async function hurry(): Promise<void> {
  await sql.query(`UPDATE pgboss.job SET start_after = now() WHERE state = 'retry'`);
}

describe('POST /v1/projects/:name/prepare', () => {
  it.each([
    [undefined, 'incremental'],
    [' \n', 'incremental'],
    [{}, 'incremental'],
    [{fresh: false}, 'incremental'],
    [{fresh: true}, 'fresh'],
  ])('queues a prepare with the body %j', async (body, prepareRequest) => {
    const response = await request('POST', 'watch_club/prepare', body);

    expect(response.status).toBe(202);
    const project = await response.json();
    expect(project).toEqual(await readProject());
    expect(project).toMatchObject({name: 'watch_club', prepareState: 'queued'});
    expect(await readRow()).toMatchObject({prepareRequest});
  });

  it('keeps a request for a fresh copy', async () => {
    await request('POST', 'watch_club/prepare', {fresh: true});
    await request('POST', 'watch_club/prepare');

    expect(await readRow()).toMatchObject({prepareRequest: 'fresh'});
  });

  it('queues another prepare while one runs', async () => {
    const {runId} = await startPrepare();
    expect(await readProject()).toMatchObject({prepareState: 'running'});

    const response = await request('POST', 'watch_club/prepare', {fresh: true});

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({prepareState: 'running'});
    expect(await readRow()).toMatchObject({preparingRunId: runId, prepareRequest: 'fresh'});
  });

  it.each([
    ['PROJECT_PAUSED', 'UPDATE "Project" SET paused = true'],
    ['PROJECT_NOT_PREPARABLE', 'SELECT 1'],
  ])('refuses with %s', async (code, statement) => {
    await sql.query(statement);

    const response = await request('POST', 'life/prepare');

    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe(code);
    expect(await readRow('life')).toMatchObject({prepareRequest: null});
  });

  it.each([
    ['repos', {repos: [REPOS[0]]}],
    ['services', {services: PROJECT.services}],
    ['a setup command', {setupCommand: 'make'}],
  ])('accepts a project that only has %s', async (_name, fields) => {
    await request('PUT', 'life', {name: 'life', ...fields});

    expect((await request('POST', 'life/prepare')).status).toBe(202);
  });

  it.each(['work', 'Life', 'foo%00bar'])('does not find %s', async name => {
    const response = await request('POST', `${name}/prepare`);

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('NOT_FOUND');
  });

  it.each(['{', '[]', {fresh: 'yes'}, {frseh: true}])('refuses the body %j', async body => {
    const response = await request('POST', 'watch_club/prepare', body);

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe('VALIDATION_ERROR');
  });
});

describe('DELETE /v1/projects/:name', () => {
  it('refuses while a prepare runs, and not while one is queued', async () => {
    const {runId} = await startPrepare();

    const response = await request('DELETE', 'watch_club');
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('PROJECT_PREPARING');
    expect(await readRow()).toMatchObject({preparingRunId: runId});

    await setColumns({preparingRunId: null, prepareRequest: 'fresh'});
    expect((await request('DELETE', 'watch_club')).status).toBe(204);
  });

  it('waits for a prepare that takes its slot at the same time', async () => {
    await sql.query('BEGIN');
    await setColumns({preparingRunId: UNKNOWN_RUN_ID});
    const deletion = request('DELETE', 'watch_club');
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pg_locks JOIN pg_stat_activity USING (pid)
           WHERE NOT granted AND datname = current_database()`,
        );
        return rowCount;
      })
      .toBe(1);
    await sql.query('COMMIT');

    expect(await errorCode(await deletion)).toBe('PROJECT_PREPARING');
  });

  it('leaves the copy to the reconciler', async () => {
    await setColumns({preparedRunId: OLD_RUN_ID, preparedAt: ago(60 * MINUTE)});
    addCopy(OLD_RUN_ID);
    await reconciler.reconcileOnce();
    expect(cluster.pvcs.has(`prep-${OLD_RUN_ID}`)).toBe(true);

    await request('DELETE', 'watch_club');
    await reconciler.reconcileOnce();

    expect(cluster.pvcs.size).toBe(0);
  });
});

describe('PUT /v1/projects/:name', () => {
  it('ends the prepare that uses the old config, and keeps the copy and the next request', async () => {
    const preparedAt = ago(60 * MINUTE);
    await setColumns({preparedRunId: OLD_RUN_ID, preparedAt});
    const prepare = await startPrepare();
    await issuePrepareToken(database, prepare);
    await requestPrepare(database, 'watch_club', {fresh: false});
    addPrepareResources(prepare.runId, OLD_RUN_ID);
    addCopy(OLD_RUN_ID);

    const response = await request('PUT', 'watch_club', {...WATCH_CLUB, setupCommand: 'make'});

    expect(await response.json()).toMatchObject({setupCommand: 'make', prepareState: 'queued'});
    expect(await readRow()).toMatchObject({
      preparedRunId: OLD_RUN_ID,
      preparedAt,
      prepareRequest: 'incremental',
      preparingRunId: null,
      preparingStartedAt: null,
      prepareTokenHash: null,
      prepareError: null,
    });
    expect(revoked).toEqual([prepare.runId]);

    // Its pod stops at once, before its slot goes to another one
    expect(cluster.deletions).toEqual([
      {method: 'deletePreparePod', name: `prep-${prepare.runId}`},
    ]);
    expect([...cluster.pods.keys()]).toEqual([]);

    await reconciler.reconcileOnce();
    expect([...cluster.pvcs.keys()]).toEqual([`prep-${OLD_RUN_ID}`]);
    expect(onPrepareFailed).not.toHaveBeenCalled();
  });

  it('leaves the pod to the reconciler when Kubernetes does not answer', async () => {
    const {runId} = await startPrepare();
    addPrepareResources(runId);
    cluster.before = () => {
      throw new Error('No answer');
    };

    const response = await request('PUT', 'watch_club', WATCH_CLUB);

    expect(response.status).toBe(200);
    expect([...cluster.pods.keys()]).toEqual([`prep-${runId}`]);
    cluster.before = () => undefined;
    await reconciler.reconcileOnce();
    expect(cluster.pods.size).toBe(0);
  });

  it('forgets a request when nothing is left to prepare', async () => {
    await requestPrepare(database, 'watch_club', {fresh: true});

    await request('PUT', 'watch_club', {...LIFE, name: 'watch_club'});

    expect(await readProject()).toMatchObject({prepareState: 'idle'});
    expect(revoked).toEqual([]);
  });
});

describe('each night', () => {
  it('queues the projects that are not paused and have something to prepare', async () => {
    const config = (name: string, fields: Partial<ProjectConfig> = {}): ProjectConfig => ({
      ...WATCH_CLUB,
      name,
      ...fields,
    });
    await createProject(database, config('fresh'));
    await setColumns({prepareRequest: 'fresh'}, 'fresh');
    await createProject(database, config('paused', {paused: true}));
    await createProject(database, config('preparing'));
    await setColumns({preparingRunId: UNKNOWN_RUN_ID}, 'preparing');

    await requestNightlyPrepares(database);

    const {rows} = await sql.query('SELECT name, "prepareRequest" FROM "Project" ORDER BY name');
    expect(rows).toEqual([
      {name: 'fresh', prepareRequest: 'fresh'},
      {name: 'life', prepareRequest: null},
      {name: 'paused', prepareRequest: null},
      {name: 'preparing', prepareRequest: null},
      {name: 'watch_club', prepareRequest: 'incremental'},
    ]);
  });

  it('runs as a job on a schedule', async () => {
    await manager.start();
    const {rows} = await sql.query(
      `SELECT cron, timezone FROM pgboss.schedule WHERE name = 'project.prepare-nightly'`,
    );
    expect(rows).toEqual([{cron: '0 3 * * *', timezone: 'UTC'}]);

    await sql.query(
      `INSERT INTO pgboss.job (name, policy) VALUES ('project.prepare-nightly', 'singleton')`,
    );

    const {runId} = await waitForPreparePod();
    expect(cluster.pvcs.has(`prep-${runId}`)).toBe(true);
  });
});

describe('the slots', () => {
  async function add(name: string, fields: Partial<ProjectConfig>, preparedAt: Date | null = null) {
    await createProject(database, {...WATCH_CLUB, name, ...fields});
    await setColumns({preparedAt, prepareRequest: 'incremental'}, name);
  }

  async function finish(): Promise<void> {
    await sql.query('UPDATE "Project" SET "preparingRunId" = NULL');
  }

  it('go to one prepare at a time, never prepared ones first, then the oldest', async () => {
    await add('b-new', {size: 'small'});
    await add('a-new', {size: 'small'});
    await add('old', {size: 'small'}, ago(2 * MINUTE));
    await add('recent', {size: 'small'}, ago(MINUTE));
    await add('paused', {size: 'small', paused: true});

    const names: string[] = [];
    for (;;) {
      const [prepare] = (await fill()).prepares;
      if (!prepare) {
        break;
      }
      expect((await fill()).prepares).toEqual([]);
      const {rows} = await sql.query('SELECT name FROM "Project" WHERE id = $1', [
        prepare.projectId,
      ]);
      names.push(rows[0].name);
      await finish();
    }

    expect(names).toEqual(['a-new', 'b-new', 'old', 'recent']);
  });

  it('take the request with them', async () => {
    const prepare = await startPrepare(/* fresh= */ true);

    expect(prepare).toEqual({
      projectId: expect.any(String),
      runId: expect.any(String),
      fresh: true,
    });
    expect(await readRow()).toMatchObject({
      preparingRunId: prepare.runId,
      preparingStartedAt: expect.any(Date),
      prepareRequest: null,
      prepareTokenHash: null,
    });
    await finish();
    expect((await startPrepare()).fresh).toBe(false);
  });

  it('do not start two prepares at the same time', async () => {
    await add('other', {});
    await requestPrepare(database, 'watch_club', {fresh: false});

    const results = await Promise.all(Array.from({length: 4}, () => fill()));

    expect(results.flatMap(({prepares}) => prepares)).toHaveLength(1);
  });

  it('go to every workspace and a prepare next to them, whatever their size', async () => {
    await requestPrepare(database, 'watch_club', {fresh: false});
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      await createWorkspace(database, {project: 'watch_club', name});
    }

    const {prepares, workspaceCount} = await fill();

    expect(workspaceCount).toBe(5);
    expect(prepares).toHaveLength(1);
  });
});

describe('starting a prepare', () => {
  const copyName = (runId: string) =>
    cluster.pods.get(`prep-${runId}`)?.spec.volumes.find(({name}) => name === 'prepared')
      ?.persistentVolumeClaim?.claimName;

  it.each([
    [false, `prep-${OLD_RUN_ID}`],
    [true, undefined],
  ])('with fresh = %s clones %s', async (fresh, claimName) => {
    await setColumns({preparedRunId: OLD_RUN_ID});
    await manager.start();

    await request('POST', 'watch_club/prepare', {fresh});

    const {runId, token} = await waitForPreparePod();
    expect(copyName(runId)).toBe(claimName);
    expect(cluster.pvcs.has(`prep-${runId}`)).toBe(true);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(await readRow())).not.toContain(token);
  });

  it('fails at once when Kubernetes refuses, and keeps the previous copy', async () => {
    const preparedAt = ago(60 * MINUTE);
    await setColumns({preparedRunId: OLD_RUN_ID, preparedAt});
    addCopy(OLD_RUN_ID);
    cluster.before = method => {
      if (method === 'createPod') {
        throw new ClusterRefusedError('No\n\tsuch secret');
      }
    };
    await manager.start();

    await request('POST', 'watch_club/prepare');

    await expect
      .poll(() => readProject())
      .toMatchObject({prepareState: 'idle', prepareError: 'No such secret'});
    expect(await readRow()).toMatchObject({preparedRunId: OLD_RUN_ID, preparedAt});
    await expect.poll(() => [...cluster.pvcs.keys()]).toEqual([`prep-${OLD_RUN_ID}`]);
    expect(onPrepareFailed).toHaveBeenCalledTimes(1);
    expect(onPrepareFailed.mock.calls[0]?.[0]).toEqual({
      projectId: expect.any(String),
      projectName: 'watch_club',
      runId: revoked[0],
      prepareError: 'No such secret',
      occurredAt: expect.any(Date),
    });
  });

  it('keeps a pod whose creation seemed to fail', async () => {
    let attemptCount = 0;
    cluster.before = async method => {
      if (method === 'createPvc' && ++attemptCount === 1) {
        // Kubernetes gets both requests, but the API crashes before it knows
        const {runId, token} = await fakeToken();
        const start = {runId, token, preparedRunId: null};
        cluster.addPod(buildPreparePod(PROJECT, start, RUNTIME));
        throw new Error('Connection reset');
      }
    };
    /** Gives the prepare that runs a token that the test knows. */
    async function fakeToken(): Promise<{runId: string; token: string}> {
      const row = await readRow();
      const runId = String(row.preparingRunId);
      const token = await issuePrepareToken(database, {projectId: String(row.id), runId});
      return {runId, token: token ?? ''};
    }
    await manager.start();

    await request('POST', 'watch_club/prepare');

    const {runId, token} = await waitForPreparePod();
    await expect
      .poll(async () => {
        await hurry();
        return cluster.calls.filter(method => method === 'getPreparePod').length;
      })
      .toBeGreaterThan(0);
    await waitForStartJobs();
    expect(await requestAsPrepare(token)).toBe(200);
    expect(await readRow()).toMatchObject({preparingRunId: runId});
    expect(cluster.calls).not.toContain('createPod');
    expect(cluster.deletions).toEqual([]);
  });

  it('replaces a pod that appears with an older token', async () => {
    let hasAppeared = false;
    cluster.before = async method => {
      if (method === 'createPod' && !hasAppeared) {
        hasAppeared = true;
        const runId = String((await readRow()).preparingRunId);
        const start = {runId, token: 'outdated', preparedRunId: null};
        cluster.addPod(buildPreparePod(PROJECT, start, RUNTIME));
      }
    };
    await manager.start();

    await request('POST', 'watch_club/prepare');

    await expect
      .poll(async () => {
        await hurry();
        return hasAppeared ? (await waitForPreparePod()).token : 'outdated';
      })
      .not.toBe('outdated');
    const {token} = await waitForPreparePod();
    await expect.poll(() => requestAsPrepare(token)).toBe(200);
    expect(cluster.deletions).toMatchObject([{method: 'deletePreparePod'}]);
    expect(onPrepareFailed).not.toHaveBeenCalled();
  });

  it('gives up after some attempts', async () => {
    cluster.before = method => {
      if (method === 'createPvc') {
        throw new Error('No answer');
      }
    };
    await manager.start();

    await request('POST', 'watch_club/prepare');

    await expect
      .poll(async () => {
        await hurry();
        return (await readProject()).prepareError;
      })
      .toBe('No answer');
    expect(cluster.calls.filter(method => method === 'createPvc')).toHaveLength(5);
  });

  async function waitForStartJobs(): Promise<void> {
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pgboss.job WHERE name = 'project.prepare-start' AND state < 'completed'`,
        );
        return rowCount;
      })
      .toBe(0);
  }
});

/** Asks for a GitHub credential with a token, and returns the status of the answer. */
async function requestAsPrepare(token: string, path = 'nat-e/watch_club.git'): Promise<number> {
  return (await requestInternal(token, 'POST', 'git-credential', {host: 'github.com', path}))
    .status;
}

async function requestInternal(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<Response> {
  const syncs = new WorkspaceSyncCoordinator();
  return createInternalApp({database, github, syncs, workspaces: manager}).request(
    `/internal/${path}`,
    {
      method,
      headers: {authorization: `Bearer ${token}`},
      body: JSON.stringify(body),
    },
  );
}

describe('the token of a prepare', () => {
  let prepare: StartingPrepare;
  let token: string;

  beforeEach(async () => {
    prepare = await startPrepare();
    token = (await issuePrepareToken(database, prepare)) ?? '';
  });

  it('only reads the files of the repos of its project', async () => {
    for (const [path, repositories] of [
      ['nat-e/watch_club.git', ['watch_club']],
      ['nat-e/docs.git/info/lfs', ['docs']],
      [undefined, ['watch_club', 'docs']],
    ] as const) {
      const body = {host: 'github.com', path};
      const response = await requestInternal(token, 'POST', 'git-credential', body);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({password: 'ghs_secret'});
      expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
        repositories,
        permissions: {contents: 'read', metadata: 'read'},
      });
    }
  });

  it.each(['nat-e/klabs', 'nat-e/dotfiles', 'nat-e/other', 'someone/watch_club'])(
    'cannot read %s',
    async path => {
      expect(await requestAsPrepare(token, path)).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['POST', 'report', {ready: true, agentState: 'idle'}],
    ['GET', 'messages', undefined],
    ['POST', `messages/${UNKNOWN_RUN_ID}/ack`, undefined],
    ['GET', 'commands', undefined],
    ['POST', `commands/${UNKNOWN_RUN_ID}/result`, {ok: false, error: 'No'}],
    ['GET', 'git-credential', undefined],
  ] as const)('is refused for %s %s', async (method, path, body) => {
    expect((await requestInternal(token, method, path, body)).status).toBe(401);
  });

  it('stops working once another attempt gets one', async () => {
    const next = (await issuePrepareToken(database, prepare)) ?? '';

    expect(await requestAsPrepare(token)).toBe(401);
    expect(await requestAsPrepare(next)).toBe(200);
  });

  it.each([
    ['succeeds', 0],
    ['fails', 1],
  ])(
    'stops working once the prepare %s, which forgets those of GitHub',
    async (_name, exitCode) => {
      expect(await requestAsPrepare(token)).toBe(200);
      addPrepareResources(prepare.runId);
      await finishSetup(prepare.runId, exitCode);

      await reconciler.reconcileOnce();

      expect(await requestAsPrepare(token)).toBe(401);
      expect(revoked).toEqual([prepare.runId]);
      expect(await issuePrepareToken(database, prepare)).toBeNull();
      // As it asks GitHub again
      await github?.getCredential(prepareUser(prepare.runId, REPOS), {
        host: 'github.com',
        path: 'nat-e/watch_club',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('stops working once the project is edited', async () => {
    await request('PUT', 'watch_club', WATCH_CLUB);

    expect(await requestAsPrepare(token)).toBe(401);
  });
});

describe('a prepare that ends', () => {
  const preparedAt = new Date('2026-01-01T00:00:00Z');
  let runId: string;

  beforeEach(async () => {
    await setColumns({preparedRunId: OLD_RUN_ID, preparedAt, prepareError: 'Failed last night'});
    addCopy(OLD_RUN_ID);
    ({runId} = await startPrepare());
    addPrepareResources(runId, OLD_RUN_ID);
  });

  it('replaces the copy when it succeeds, and keeps the old one for a while', async () => {
    await finishSetup(runId, 130);
    const {uid} = (await cluster.getPreparePod(runId)) ?? {};

    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();

    const row = await readRow();
    expect(row).toMatchObject({
      preparedRunId: runId,
      prepareError: null,
      preparingRunId: null,
      preparingStartedAt: null,
      prepareTokenHash: null,
    });
    expect(row.preparedAt).not.toEqual(preparedAt);
    expect(await readProject()).toMatchObject({prepareState: 'idle', prepareError: null});
    expect(cluster.deletions).toEqual([{method: 'deletePreparePod', name: `prep-${runId}`, uid}]);
    expect([...cluster.pvcs.keys()].toSorted()).toEqual(
      [`prep-${OLD_RUN_ID}`, `prep-${runId}`].toSorted(),
    );
    expect(onSlotsFreed).toHaveBeenCalledTimes(1);
    expect(onPrepareFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['a service was killed', 137, 'Service db did not stop cleanly (exit code 137)'],
    ['a service crashed', 1, 'Service db did not stop cleanly (exit code 1)'],
  ])('keeps the previous copy when %s', async (_name, exitCode, prepareError) => {
    await finishSetup(runId, exitCode);
    const podUid = (await cluster.getPreparePod(runId))?.uid;
    const [pvcUid] = (await cluster.listPreparePvcs())
      .filter(pvc => pvc.runId === runId)
      .map(({uid}) => uid);

    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({
      preparedRunId: OLD_RUN_ID,
      preparedAt,
      prepareError,
      preparingRunId: null,
      prepareTokenHash: null,
    });
    expect(cluster.deletions).toEqual([
      {method: 'deletePreparePod', name: `prep-${runId}`, uid: podUid},
      {method: 'deletePreparePvc', name: `prep-${runId}`, uid: pvcUid},
    ]);
    expect([...cluster.pvcs.keys()]).toEqual([`prep-${OLD_RUN_ID}`]);
    expect(onPrepareFailed).toHaveBeenCalledTimes(1);
    expect(onPrepareFailed.mock.calls[0]?.[0]).toMatchObject({
      projectName: 'watch_club',
      runId,
      prepareError,
    });
    expect(onSlotsFreed).toHaveBeenCalledTimes(1);
  });

  it('stores a failure as one short line, and survives a failed alert', async () => {
    onPrepareFailed.mockRejectedValue(new Error('No network'));
    cluster.changePod(`prep-${runId}`, {
      phase: 'Failed',
      reason: 'Evicted',
      message: `Low on\n\tdisk\u001b[31m${'x'.repeat(600)}`,
    });

    await reconciler.reconcileOnce();

    const {prepareError} = await readProject();
    expect(prepareError).toMatch(/^Pod evicted: Low on disk \[31mx+$/);
    expect(prepareError).toHaveLength(500);
    expect(cluster.pods.size).toBe(0);
  });

  describe('after its pod has waited for a server for over 31 minutes', () => {
    beforeEach(async () => {
      await setColumns({preparingStartedAt: ago(45 * MINUTE)});
      cluster.changePod(`prep-${runId}`, {
        createdAt: ago(45 * MINUTE),
        phase: 'Pending',
        unschedulableMessage: '0/3 nodes are available: 1 Insufficient memory.',
      });
      await reconciler.reconcileOnce();
      expect(await readProject()).toMatchObject({prepareState: 'running'});
    });

    it('succeeds once it got one', async () => {
      cluster.changePod(`prep-${runId}`, {phase: 'Running', unschedulableMessage: null});
      await finishSetup(runId);

      await reconciler.reconcileOnce();

      expect(await readRow()).toMatchObject({preparedRunId: runId, prepareError: null});
    });

    it('ends when the project is edited, and another one starts', async () => {
      await createProject(database, {...WATCH_CLUB, name: 'other'});
      await requestPrepare(database, 'other', {fresh: false});
      expect((await fill()).prepares).toEqual([]);

      await request('PUT', 'watch_club', WATCH_CLUB);

      expect(cluster.pods.has(`prep-${runId}`)).toBe(false);
      expect((await fill()).prepares).toHaveLength(1);
      expect(onPrepareFailed).not.toHaveBeenCalled();
    });
  });

  it('fails when Kubernetes stops its pod at the limit, and keeps the previous copy', async () => {
    cluster.changePod(`prep-${runId}`, {phase: 'Failed', reason: 'DeadlineExceeded'});

    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({
      preparedRunId: OLD_RUN_ID,
      preparedAt,
      prepareError: 'Prepare did not finish within 30 minutes',
    });
  });

  it('fails when its pod is missing for 3 minutes', async () => {
    cluster.losePod(`prep-${runId}`);
    await reconciler.reconcileOnce();
    expect(await readProject()).toMatchObject({prepareState: 'running'});

    await setColumns({preparingStartedAt: ago(181 * SECOND)});
    await reconciler.reconcileOnce();

    expect(await readProject()).toMatchObject({
      prepareState: 'idle',
      prepareError: 'Prepare pod is missing',
    });
    expect([...cluster.pvcs.keys()]).toEqual([`prep-${OLD_RUN_ID}`]);
  });

  it('changes nothing if the project is edited during the pass', async () => {
    await finishSetup(runId);
    cluster.before = async method => {
      if (method === 'listPreparePvcs') {
        cluster.before = () => undefined;
        await request('PUT', 'watch_club', WATCH_CLUB);
      }
    };

    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({preparedRunId: OLD_RUN_ID, preparedAt});
    expect(onPrepareFailed).not.toHaveBeenCalled();
  });

  it('does not run with those of a healthy one', async () => {
    await reconciler.reconcileOnce();

    expect(await readProject()).toMatchObject({prepareState: 'running'});
    expect(cluster.deletions).toEqual([]);
    expect(onSlotsFreed).not.toHaveBeenCalled();
  });
});

describe('the copies that were replaced', () => {
  const NEW_RUN_ID = '0197f3a0-0000-7000-8000-00000000000c';

  beforeEach(async () => {
    await setColumns({preparedRunId: NEW_RUN_ID, preparedAt: ago(61 * SECOND)});
    addCopy(NEW_RUN_ID);
    addCopy(OLD_RUN_ID);
  });

  /** Returns whether the replaced copy is still there after a pass. */
  async function survives(): Promise<boolean> {
    await reconciler.reconcileOnce();
    expect(cluster.pvcs.has(`prep-${NEW_RUN_ID}`)).toBe(true);
    return cluster.pvcs.has(`prep-${OLD_RUN_ID}`);
  }

  it('are deleted by their uid', async () => {
    const [{uid} = {uid: ''}] = (await cluster.listPreparePvcs()).filter(
      ({runId}) => runId === OLD_RUN_ID,
    );

    expect(await survives()).toBe(false);
    expect(cluster.deletions).toEqual([
      {method: 'deletePreparePvc', name: `prep-${OLD_RUN_ID}`, uid},
    ]);
  });

  it('stay for a minute, as a workspace may be about to clone them', async () => {
    await setColumns({preparedAt: ago(55 * SECOND)});

    expect(await survives()).toBe(true);
  });

  it('stay while a workspace that cloned them has its pod', async () => {
    const workspace = await createWorkspace(database, {project: 'watch_club', name: 'taxes'});
    const id = workspace?.id ?? '';
    await sql.query(
      `UPDATE "Workspace" SET state = 'running', version = 3, "agentState" = 'working'`,
    );
    const start = {
      version: 2,
      token: 'token',
      previewToken: PREVIEW_TOKEN,
      preparedRunId: OLD_RUN_ID,
    };
    cluster.addPod(buildPod({...WORKSPACE, id}, PROJECT, start, RUNTIME));
    cluster.addPvc(buildPvc({...WORKSPACE, id}, RUNTIME));
    expect(await survives()).toBe(true);

    await sql.query(`UPDATE "Workspace" SET state = 'asleep'`);
    cluster.losePod(`ws-${id}`);

    expect(await survives()).toBe(false);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  });

  it('stay while another prepare clones them', async () => {
    const {runId} = await startPrepare();
    addPrepareResources(runId, OLD_RUN_ID);

    expect(await survives()).toBe(true);
  });

  it('of an unknown prepare stay for a minute after their creation, like its pod', async () => {
    const start = {runId: UNKNOWN_RUN_ID, token: 'token', preparedRunId: null};
    const pod = buildPreparePod(PROJECT, start, RUNTIME);
    cluster.addPod(pod, {createdAt: ago(55 * SECOND)});
    addCopy(UNKNOWN_RUN_ID, ago(55 * SECOND));

    await survives();
    expect(cluster.pods.has(`prep-${UNKNOWN_RUN_ID}`)).toBe(true);
    expect(cluster.pvcs.has(`prep-${UNKNOWN_RUN_ID}`)).toBe(true);

    cluster.changePod(`prep-${UNKNOWN_RUN_ID}`, {createdAt: ago(61 * SECOND)});
    addCopy(UNKNOWN_RUN_ID, ago(61 * SECOND));
    await survives();
    await survives();
    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(1);
  });

  it.each(['listPods', 'listPvcs', 'listPreparePods', 'listPreparePvcs'] as const)(
    'stay, and nothing changes, when %s fails',
    async failing => {
      const {runId} = await startPrepare();
      addPrepareResources(runId);
      await finishSetup(runId);
      const before = await readRow();
      cluster.before = method => {
        if (method === failing) {
          throw new Error('HTTP 410');
        }
      };

      await expect(reconciler.reconcileOnce()).rejects.toThrow('HTTP 410');

      expect(await readRow()).toEqual(before);
      expect(cluster.deletions).toEqual([]);
    },
  );
});

it('prepares, then clones the copy into a new workspace, then prepares from it again', async () => {
  await manager.start();
  await request('POST', 'watch_club/prepare');
  const first = await waitForPreparePod();
  expect(await requestAsPrepare(first.token)).toBe(200);
  // Follows the first one
  await request('POST', 'watch_club/prepare');
  await finishSetup(first.runId);

  await reconciler.reconcileOnce();

  await expect.poll(async () => (await readRow()).preparingRunId).not.toBeNull();
  const second = await waitForPreparePod();
  expect(second.runId).not.toBe(first.runId);
  expect(cluster.pods.get(`prep-${second.runId}`)?.spec.volumes).toContainEqual({
    name: 'prepared',
    persistentVolumeClaim: {claimName: `prep-${first.runId}`, readOnly: true},
  });

  const workspace = await manager.create({project: 'watch_club', name: 'login'});
  await expect.poll(() => cluster.pods.has(`ws-${workspace?.id}`)).toBe(true);
  expect(cluster.pods.get(`ws-${workspace?.id}`)?.spec.volumes).toContainEqual({
    name: 'prepared',
    persistentVolumeClaim: {claimName: `prep-${first.runId}`, readOnly: true},
  });
});
