import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Workspace,
  WorkspaceConnectResponseSchema,
  WorkspaceListResponseSchema,
  WorkspaceSchema,
  type WorkspaceState,
  WorkspaceUrlsResponseSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  containerStatus,
  createTestManager,
  FakeCluster,
  type TestManager,
} from '../test/fake-cluster.ts';
import {
  NO_LISTENERS,
  PREVIEW_TOKEN,
  PROJECT,
  PUBLIC_KEY,
  projectConfig,
  RUNTIME,
  WORKSPACE,
} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {type ClusterPod, ClusterRefusedError} from './k8s.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, replaceProject, setProjectPaused} from './project-store.ts';
import {buildPod} from './workspace-manifests.ts';
import {
  fillSlots,
  issueToken,
  markWorkspaceFailed,
  type WorkspaceVersion,
} from './workspace-store.ts';

const WATCH_CLUB = projectConfig({
  name: PROJECT.name,
  repos: PROJECT.repos,
  services: PROJECT.services,
});
const LIFE = projectConfig({name: 'life'});
const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let app: Hono;
let internalApp: Hono;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  manager = createTestManager(database, cluster);
  app = createPrivateApp({
    database,
    podCommands: new PodCommandCoordinator(),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    workspaces: manager,
    podCommands: new PodCommandCoordinator(),
    github: null,
  });
  await createProject(database, WATCH_CLUB);
  await createProject(database, LIFE);
});

afterEach(async () => {
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Sends a request as the CLI. A `body` that is not text is sent as JSON. */
async function request(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function create(body: Record<string, unknown>): Promise<Workspace> {
  const response = await request('POST', '/v1/workspaces', body);
  expect(response.status).toBe(201);
  return WorkspaceSchema.parse(await response.json());
}

async function read(idOrName: string): Promise<Workspace> {
  const response = await request('GET', `/v1/workspaces/${idOrName}`);
  return WorkspaceSchema.parse(await response.json());
}

async function remove(idOrName: string): Promise<Workspace> {
  const response = await request('DELETE', `/v1/workspaces/${idOrName}`);
  expect(response.status).toBe(200);
  return WorkspaceSchema.parse(await response.json());
}

async function list(query = ''): Promise<string[]> {
  const response = await request('GET', `/v1/workspaces${query}`);
  const {workspaces} = WorkspaceListResponseSchema.parse(await response.json());
  return workspaces.map(({name}) => name);
}

/** Waits until a workspace has this state. */
async function waitForState(name: string, state: Workspace['state']): Promise<void> {
  await expect.poll(async () => (await read(name)).state).toBe(state);
}

/** Waits until the pod of a workspace exists, and returns its token. */
async function waitForToken(name: string): Promise<string> {
  const {id} = await read(name);
  await expect.poll(() => cluster.pods.has(`ws-${id}`)).toBe(true);
  return podToken(id);
}

function podToken(id: string): string {
  const env = cluster.pods.get(`ws-${id}`)?.spec.containers[0]?.env ?? [];
  return env.find(({name}) => name === 'SOFA_WORKSPACE_TOKEN')?.value ?? '';
}

async function report(token: string, body: unknown = {agentState: 'idle'}): Promise<Response> {
  return internalApp.request('/internal/report', {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Makes the jobs of a queue that wait for a later time run now. */
async function hurry(queue: string): Promise<void> {
  await sql.query(
    `UPDATE pgboss.job SET start_after = now() WHERE name = $1 AND state IN ('created', 'retry')`,
    [queue],
  );
}

/** Waits until no job of a queue runs or waits. */
async function waitForJobs(queue: string): Promise<void> {
  await expect
    .poll(async () => {
      const {rowCount} = await sql.query(
        `SELECT FROM pgboss.job WHERE name = $1 AND state < 'completed'`,
        [queue],
      );
      return rowCount;
    })
    .toBe(0);
}

function refusal(code: string, message: unknown = expect.any(String)) {
  return {error: {code, message}};
}

describe('POST /v1/workspaces', () => {
  it('stores a workspace that is queued, with its branches', async () => {
    const response = await request('POST', '/v1/workspaces', {
      project: 'watch_club',
      name: 'login',
      prompt: ' Fix it\n',
    });

    expect(response.status).toBe(201);
    expect(response.headers.get('Location')).toBe('/v1/workspaces/login');
    const workspace = await response.json();
    expect(workspace).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: 'login',
      project: 'watch_club',
      kind: 'task',
      state: 'queued',
      agentState: 'idle',
      waitingFor: null,
      prompt: 'Fix it',
      proposalSummary: null,
      failureReason: null,
      branches: [
        {repo: 'watch_club', branch: 'sofa/login'},
        {repo: 'docs', branch: 'main'},
      ],
      scheduleId: null,
      eventRuleId: null,
      links: [],
      endedAt: null,
      autoWakesInARow: 0,
      autoWakeLimitedAt: null,
      lastActiveAt: expect.any(String),
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(WorkspaceSchema.parse(workspace)).toEqual(workspace);
    expect(await read('login')).toEqual(workspace);
    expect(await read(workspace.id)).toEqual(workspace);
  });

  it.each([
    [{project: 'life', prompt: 'Fix the _login_ page!'}, 'fix-the-login-page'],
    [{project: 'life', prompt: 'A long prompt with a cut-off word'}, 'a-long-prompt-with-a-cut'],
    [{project: 'life', prompt: 'Twenty-three characters or so'}, 'twenty-three-characters'],
    [{project: 'life', prompt: '日本語'}, 'ws'],
    [{project: 'watch_club'}, 'watch-club'],
  ])('derives the name of %j', async (body, name) => {
    expect((await create(body)).name).toBe(name);
    expect((await create(body)).name).toMatch(new RegExp(`^${name}-[0-9a-f]{4}$`));
  });

  it('gives concurrent workspaces different names', async () => {
    const workspaces = await Promise.all(
      Array.from({length: 5}, () => create({project: 'life', prompt: 'Taxes'})),
    );

    expect(new Set(workspaces.map(({name}) => name)).size).toBe(5);
  });

  it('refuses a name that is taken, even by a removed workspace', async () => {
    await create({project: 'life', name: 'taxes'});
    await remove('taxes');

    const response = await request('POST', '/v1/workspaces', {project: 'life', name: 'taxes'});

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      refusal('WORKSPACE_ALREADY_EXISTS', expect.stringContaining('taxes already exists')),
    );
  });

  it('refuses a project that is missing', async () => {
    const response = await request('POST', '/v1/workspaces', {project: 'work'});

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(refusal('NOT_FOUND', 'Project work not found'));
  });

  it('refuses a project that is deleted meanwhile', async () => {
    await sql.query('BEGIN');
    await sql.query(`DELETE FROM "Project" WHERE name = 'life'`);
    const creation = request('POST', '/v1/workspaces', {project: 'life'});
    // Its insert waits for the deletion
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

    const response = await creation;

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(refusal('NOT_FOUND', 'Project life not found'));
  });

  it('refuses when the project is paused', async () => {
    await replaceProject(database, {...LIFE, paused: true});

    const response = await request('POST', '/v1/workspaces', {project: 'life'});

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refusal('PROJECT_PAUSED', 'Project life is paused'));
    expect(await list()).toEqual([]);
  });

  it.each([
    ['{"project": ', ['']],
    [{}, ['project']],
    [{project: 'life', name: 'No', prompt: ''}, ['name', 'prompt']],
    [{project: 'life', kind: 'desk'}, ['kind']],
  ])('refuses the body %j', async (body, paths) => {
    const response = await request('POST', '/v1/workspaces', body);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {code: 'VALIDATION_ERROR', details: paths.map(path => ({path}))},
    });
  });
});

describe('GET /v1/workspaces', () => {
  it('lists the newest first, and archived ones on request', async () => {
    await create({project: 'life', name: 'first'});
    await create({project: 'life', name: 'second'});
    await create({project: 'watch_club', name: 'third'});
    await remove('second');

    expect(await list()).toEqual(['third', 'first']);
    expect(await list('?includeArchived=true')).toEqual(['third', 'second', 'first']);
  });

  describe('with filters', () => {
    beforeEach(async () => {
      for (const [name, project, state] of [
        ['running', 'life', 'running'],
        ['proposal', 'life', 'proposed'],
        ['removed', 'life', 'archived'],
        ['other', 'watch_club', 'proposed'],
      ] as const) {
        await create({project, name});
        await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
      }
    });

    it.each([
      ['', ['other', 'proposal', 'running']],
      ['?state=proposed', ['other', 'proposal']],
      ['?state=proposed&project=life', ['proposal']],
      ['?project=life', ['proposal', 'running']],
      ['?project=life&includeArchived=true', ['removed', 'proposal', 'running']],
      ['?state=archived', ['removed']],
      ['?state=running&includeArchived=true', ['running']],
      ['?project=missing', []],
      ['?state=proposed&project=missing', []],
    ])('lists for "%s" only %j', async (query, names) => {
      const response = await request('GET', `/v1/workspaces${query}`);

      expect(response.status).toBe(200);
      const {workspaces} = WorkspaceListResponseSchema.parse(await response.json());
      expect(workspaces.map(({name}) => name)).toEqual(names);
    });

    it.each([
      ['state', 'waiting'],
      ['state', ''],
      ['project', 'Not%20a%20name'],
      ['project', 'a%00'],
    ])('refuses the %s "%s"', async (field, value) => {
      const response = await request('GET', `/v1/workspaces?${field}=${value}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {code: 'VALIDATION_ERROR', details: [{path: field}]},
      });
    });
  });

  it('never shows the tokens', async () => {
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await waitForToken('taxes');

    const workspace = await (await request('GET', '/v1/workspaces/taxes')).json();

    expect(Object.keys(workspace)).not.toContain('tokenHash');
    expect(Object.keys(workspace)).not.toContain('previewToken');
    expect(Object.keys(workspace)).not.toContain('sshHostPublicKey');
  });
});

it.each([
  ['GET', 'missing'],
  ['DELETE', 'missing'],
  ['GET', '0197f3a0-0000-7000-8000-000000000000'],
  ['DELETE', '0197f3a0-0000-7000-8000-000000000000'],
  ['GET', 'foo%00bar'],
  ['DELETE', 'foo%00bar'],
  ['POST', 'missing/retry'],
  ['POST', '0197f3a0-0000-7000-8000-000000000000/retry'],
  ['POST', 'foo%00bar/retry'],
  ['POST', 'missing/sleep'],
  ['POST', 'foo%00bar/sleep'],
  ['POST', 'missing/wake'],
  ['POST', 'foo%00bar/wake'],
])('answers %s of the unknown workspace %s with 404', async (method, name) => {
  const response = await request(method, `/v1/workspaces/${name}`);

  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject(refusal('NOT_FOUND'));
});

it('is ready once the jobs have started', async () => {
  const starting = await app.request('/readyz');
  expect(starting.status).toBe(503);
  expect(await starting.json()).toEqual({ok: false, database: 'ok'});

  await manager.start();

  const ready = await app.request('/readyz');
  expect(ready.status).toBe(200);
  expect(await ready.json()).toEqual({ok: true, database: 'ok'});
});

it('answers like other routes when Postgres is unreachable', async () => {
  const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');
  app = createPrivateApp({
    database: unreachable,
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    podCommands: new PodCommandCoordinator(),
    version: 'dev',
  });

  const response = await request('GET', '/v1/workspaces');

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual(refusal('DATABASE_UNAVAILABLE'));
});

it('requires a recent CLI', async () => {
  expect((await app.request('/v1/workspaces')).status).toBe(426);
});

it.each(['public', 'internal'])('is not served on the %s listener', async listener => {
  const other = listener === 'internal' ? internalApp : createApp(listener);
  const headers = {[API_VERSION_HEADER]: MIN_CLI_VERSION};

  expect((await other.request('/v1/workspaces', {headers})).status).toBe(404);
});

describe('the prepared copy of a project', () => {
  const RUN_ID = '0197f3a0-0000-7000-8000-000000000009';

  /** Returns the name of the copy that a workspace's pod clones, if any. */
  function clonedCopy(id: string): string | undefined {
    const {volumes = []} = cluster.pods.get(`ws-${id}`)?.spec ?? {};
    return volumes.find(({name}) => name === 'prepared')?.persistentVolumeClaim?.claimName;
  }

  it('is cloned until the workspace has run, and never after that', async () => {
    await sql.query(`UPDATE "Project" SET "preparedRunId" = $1 WHERE name = 'life'`, [RUN_ID]);
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    const token = await waitForToken('taxes');
    expect(clonedCopy(id)).toBe(`prep-${RUN_ID}`);

    // It failed before it ran, so its volume may still lack the copy
    const {rows} = await sql.query('SELECT version FROM "Workspace"');
    const failable = {id, version: rows[0].version, state: 'starting'} as const;
    await markWorkspaceFailed(database, failable, 'Failed', NO_LISTENERS);
    cluster.losePod(`ws-${id}`);
    await manager.retry('taxes');
    const secondToken = await waitForToken('taxes');
    expect(secondToken).not.toBe(token);
    expect(clonedCopy(id)).toBe(`prep-${RUN_ID}`);

    await report(secondToken, {ready: true, agentState: 'idle'});
    await sql.query(`UPDATE "Workspace" SET state = 'failed'`);
    cluster.losePod(`ws-${id}`);
    await manager.retry('taxes');
    await waitForToken('taxes');
    expect(clonedCopy(id)).toBeUndefined();
  });

  it('is not needed to start', async () => {
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    await waitForToken('taxes');

    expect(clonedCopy(id)).toBeUndefined();
  });
});

describe('starting', () => {
  it('creates the volume and the pod, and runs once the pod is ready', async () => {
    await manager.start();
    const {id} = await create({project: 'watch_club', name: 'login', prompt: 'Fix it'});

    const token = await waitForToken('login');

    expect((await read('login')).state).toBe('starting');
    expect(cluster.pvcs.get(`ws-${id}`)?.spec.resources.requests.storage).toBe('25Gi');
    const pod = cluster.pods.get(`ws-${id}`);
    expect(pod?.spec).toMatchObject({
      hostUsers: false,
      shareProcessNamespace: false,
      priorityClassName: 'sofa-workspace',
      resources: {limits: {memory: '8Gi'}},
    });
    expect(pod?.spec.containers.map(({name}) => name)).toEqual(['workspace', 'db', 'radarr']);

    const response = await report(token, {ready: true, agentState: 'idle'});

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ok: true});
    expect((await read('login')).state).toBe('running');
    const {rows} = await sql.query('SELECT version, "tokenHash" FROM "Workspace"');
    expect(rows[0].version).toBe(3);
    expect(rows[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].tokenHash).not.toContain(token);
  });

  it('starts the workspaces that were created before it', async () => {
    await create({project: 'life', name: 'taxes'});

    await manager.start();

    await waitForToken('taxes');
  });

  it('starts no more workspaces of a project than it allows', async () => {
    await replaceProject(database, {...LIFE, maxWorkspaces: 1});
    await manager.start();
    await create({project: 'life', name: 'first'});
    await create({project: 'life', name: 'second'});
    await create({project: 'watch_club', name: 'other'});
    await waitForToken('first');
    await waitForToken('other');
    await waitForJobs('workspace.schedule');
    expect((await read('second')).state).toBe('queued');

    await remove('first');

    await waitForToken('second');
  });

  it('keeps workspaces queued while their project is paused', async () => {
    await create({project: 'life', name: 'taxes'});
    await replaceProject(database, {...LIFE, paused: true});

    await manager.start();
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pgboss.job WHERE name = 'workspace.schedule' AND state = 'completed'`,
        );
        return rowCount;
      })
      .toBeGreaterThan(0);

    expect((await read('taxes')).state).toBe('queued');
    expect(cluster.calls).toEqual([]);
  });

  it('replaces the pod of an attempt that failed halfway', async () => {
    let staleToken = '';
    cluster.before = async method => {
      // The pod exists, but the API does not learn it
      if (method === 'createPod' && staleToken === '') {
        const [{id}] = (await sql.query('SELECT id FROM "Workspace"')).rows;
        staleToken = 'stale';
        const start = {
          version: 2,
          token: staleToken,
          previewToken: PREVIEW_TOKEN,
          preparedRunId: null,
        };
        cluster.addPod(buildPod({...WORKSPACE, id}, PROJECT, start, RUNTIME));
        throw new Error('Connection reset');
      }
    };
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    await expect.poll(() => staleToken).toBe('stale');
    await expect
      .poll(async () => {
        await hurry('workspace.start');
        // Without a pod, the last attempt still waits for its time
        return podToken(id) || 'stale';
      })
      .not.toBe('stale');

    await waitForJobs('workspace.start');
    expect(cluster.calls).toEqual([
      ...['createPvc', 'createPod'],
      // The old pod has to stop before another attempt creates the new one
      ...['createPvc', 'createPod', 'getPod', 'deletePod'],
      ...['createPvc', 'createPod'],
    ]);
    expect((await report('stale')).status).toBe(401);
    expect((await report(podToken(id), {ready: true, agentState: 'idle'})).status).toBe(200);
    expect((await read('taxes')).state).toBe('running');
  });

  it.each([
    ['another attempt', 2, 'createPod'],
    ['another attempt', 2, 'getPod'],
    ['a later start', 5, 'getPod'],
  ])(
    'keeps the pod that %s, of version %i, creates before `%s`',
    async (_name, version, moment) => {
      let id = '';
      let newerPod: ClusterPod | undefined;
      const addPod = (start: {version: number; token: string}) =>
        cluster.addPod(
          buildPod(
            {...WORKSPACE, id},
            PROJECT,
            {...start, previewToken: PREVIEW_TOKEN, preparedRunId: null},
            RUNTIME,
          ),
        );
      cluster.before = async method => {
        if (newerPod) {
          return;
        }
        if (method === 'createPod') {
          [{id}] = (await sql.query('SELECT id FROM "Workspace"')).rows;
          addPod({version: 2, token: 'old'});
        }
        if (method === moment) {
          await sql.query(`UPDATE "Workspace" SET version = $1, "tokenHash" = 'newer'`, [version]);
          newerPod = addPod({version, token: 'newer'});
        }
      };
      await manager.start();
      await create({project: 'life', name: 'taxes'});

      await expect.poll(() => newerPod).toBeDefined();
      await expect
        .poll(async () => {
          await hurry('workspace.start');
          const {rowCount} = await sql.query(
            `SELECT FROM pgboss.job WHERE name = 'workspace.start' AND state = 'completed'`,
          );
          return rowCount;
        })
        .toBe(1);

      expect(await cluster.getPod(`ws-${id}`)).toBe(newerPod);
      expect(cluster.deletions).toEqual([]);
      expect((await read('taxes')).state).toBe('starting');
    },
  );

  it('retries for longer than an old pod can take to stop', async () => {
    cluster.before = method => {
      if (method === 'createPod') {
        throw new Error('No answer');
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await expect.poll(() => cluster.calls).toContain('createPod');

    const {rows} = await sql.query(
      `SELECT retry_limit, retry_delay, retry_backoff FROM pgboss.job WHERE name = 'workspace.start'`,
    );
    expect(rows).toEqual([{retry_limit: 4, retry_delay: 5, retry_backoff: true}]);
  });

  it('fails at once when Kubernetes refuses the pod, and frees the slot', async () => {
    await replaceProject(database, {...LIFE, maxWorkspaces: 1});
    cluster.before = method => {
      if (method === 'createPod') {
        cluster.before = () => undefined;
        throw new ClusterRefusedError('No such image');
      }
    };
    await manager.start();
    await create({project: 'life', name: 'first'});
    await create({project: 'life', name: 'second'});

    await waitForState('first', 'failed');

    expect((await read('first')).failureReason).toBe('No such image');
    await waitForToken('second');
    await waitForJobs('workspace.start');
    expect(cluster.pods.size).toBe(1);
    // A retry of the first finds its files
    expect(cluster.pvcs.size).toBe(2);
    const {rows} = await sql.query(`SELECT "tokenHash" FROM "Workspace" WHERE name = 'first'`);
    expect(rows).toEqual([{tokenHash: null}]);
  });

  it('fails when Kubernetes does not answer any attempt', async () => {
    cluster.before = method => {
      if (method === 'createPvc') {
        throw new Error('No answer');
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});

    await expect
      .poll(async () => {
        await hurry('workspace.start');
        return (await read('taxes')).state;
      })
      .toBe('failed');

    expect((await read('taxes')).failureReason).toBe('No answer');
    expect(cluster.calls.filter(method => method === 'createPvc')).toHaveLength(5);
  });

  it('survives a restart of the API', async () => {
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await waitForToken('taxes');
    await manager.stop();

    await create({project: 'life', name: 'later'});
    manager = createTestManager(database, cluster);
    await manager.start();

    await waitForToken('later');
    expect((await read('taxes')).state).toBe('starting');
  });
});

describe('GET /v1/workspaces/:idOrName/connect', () => {
  const connect = (idOrName: string) => request('GET', `/v1/workspaces/${idOrName}/connect`);
  const storedKeys = async () => {
    const {rows} = await sql.query('SELECT "sshHostPublicKey" FROM "Workspace"');
    return rows.map(({sshHostPublicKey}) => sshHostPublicKey);
  };

  const CRASHED = containerStatus('workspace', {terminatedReason: 'Error', terminatedExitCode: 1});
  const WAITING = containerStatus('workspace', {waitingReason: 'CrashLoopBackOff'});

  let id: string;
  let token: string;

  beforeEach(async () => {
    await manager.start();
    ({id} = await create({project: 'life', name: 'taxes'}));
    token = await waitForToken('taxes');
    await waitForJobs('workspace.start');
  });

  async function becomeReady(): Promise<void> {
    const body = {ready: true, agentState: 'idle', sshHostPublicKey: PUBLIC_KEY};
    expect((await report(token, body)).status).toBe(200);
  }

  it('returns the address and host key of the pod, by name or ID', async () => {
    await becomeReady();

    for (const idOrName of ['taxes', id]) {
      const response = await connect(idOrName);

      expect(response.status).toBe(200);
      const target = await response.json();
      expect(target).toEqual({
        workspaceId: id,
        name: 'taxes',
        state: 'running',
        podIp: '10.0.0.1',
        sshPort: 2222,
        sshHostPublicKey: PUBLIC_KEY,
      });
      expect(WorkspaceConnectResponseSchema.parse(target)).toEqual(target);
    }
  });

  it('refuses a workspace that is not running', async () => {
    const response = await connect('taxes');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      refusal('WORKSPACE_NOT_RUNNING', 'Workspace taxes is starting'),
    );
  });

  it.each<[string, Partial<ClusterPod>]>([
    ['is pending', {phase: 'Pending'}],
    ['is being deleted', {deletionTimestamp: new Date()}],
    ['has no address', {podIp: null}],
    ['has a workspace that crashed', {containers: [containerStatus('db'), CRASHED]}],
    ['has a workspace that waits to restart', {containers: [WAITING]}],
    ['has no workspace yet', {containers: [containerStatus('db')]}],
  ])('cannot reach a pod that %s', async (_name, changes) => {
    await becomeReady();
    cluster.changePod(`ws-${id}`, changes);

    const response = await connect('taxes');

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(refusal('WORKSPACE_UNREACHABLE'));
  });

  it('reaches a workspace although a service crashed', async () => {
    await becomeReady();
    const containers = [
      containerStatus('db', {waitingReason: 'CrashLoopBackOff'}),
      containerStatus('workspace'),
    ];
    cluster.changePod(`ws-${id}`, {containers});

    expect((await connect('taxes')).status).toBe(200);
  });

  it('cannot reach a pod that is gone, or that Kubernetes says nothing about', async () => {
    await becomeReady();
    cluster.before = method => {
      if (method === 'getPod') {
        throw new Error('No answer');
      }
    };
    expect((await connect('taxes')).status).toBe(503);

    cluster.before = () => undefined;
    cluster.losePod(`ws-${id}`);
    expect((await connect('taxes')).status).toBe(503);
  });

  it('cannot reach a pod that did not report its host key', async () => {
    await report(token, {ready: true, agentState: 'idle'});

    expect((await read('taxes')).state).toBe('running');
    expect((await connect('taxes')).status).toBe(503);
  });

  it('answers with 404 when the workspace does not exist', async () => {
    const response = await connect('missing');

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(refusal('NOT_FOUND', 'Workspace missing not found'));
  });

  it('keeps the host key until the pod reports another one', async () => {
    await becomeReady();
    await report(token, {agentState: 'working'});
    expect(await storedKeys()).toEqual([PUBLIC_KEY]);

    const restarted = PUBLIC_KEY.replace(/.$/, 'A');
    await report(token, {agentState: 'working', sshHostPublicKey: restarted});
    expect(await storedKeys()).toEqual([restarted]);
  });

  it('forgets the host key when the workspace is removed', async () => {
    await becomeReady();

    await remove('taxes');

    expect(await storedKeys()).toEqual([null]);
    expect((await connect('taxes')).status).toBe(409);
  });

  it('forgets the host key when the workspace fails', async () => {
    await report(token, {agentState: 'idle', sshHostPublicKey: PUBLIC_KEY});
    expect(await storedKeys()).toEqual([PUBLIC_KEY]);

    const {rows} = await sql.query('SELECT id, version, state FROM "Workspace"');
    await markWorkspaceFailed(database, rows[0], 'Pod disappeared', NO_LISTENERS);

    expect(await storedKeys()).toEqual([null]);
  });

  it('forgets the host key of an earlier attempt to start', async () => {
    await report(token, {agentState: 'idle', sshHostPublicKey: PUBLIC_KEY});
    const {rows} = await sql.query('SELECT id, version FROM "Workspace"');

    await issueToken(database, rows[0]);

    expect(await storedKeys()).toEqual([null]);
  });
});

describe('GET /v1/workspaces/:idOrName/urls', () => {
  const urls = (idOrName: string) => request('GET', `/v1/workspaces/${idOrName}/urls`);

  let id: string;
  let previewToken: string;

  beforeEach(async () => {
    const previews = [
      {name: 'web', port: 5173},
      {name: 'admin-api', port: 8080},
    ];
    await createProject(database, projectConfig({name: 'app', previews}));
    ({id} = await create({project: 'app', name: 'login'}));
    const {rows} = await sql.query('SELECT "previewToken" FROM "Workspace"');
    [{previewToken}] = rows;
    app = createPrivateApp({
      database,
      workspaces: manager,
      schedules: manager.schedules,
      events: manager.events,
      podCommands: new PodCommandCoordinator(),
      previewDomain: 'preview.example',
      version: 'dev',
    });
  });

  it('returns the URLs of the previews in order, by name or ID', async () => {
    for (const idOrName of ['login', id]) {
      const response = await urls(idOrName);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        workspaceId: id,
        name: 'login',
        state: 'queued',
        previews: [
          {
            name: 'admin-api',
            port: 8080,
            url: `https://admin-api-${previewToken}.preview.example`,
          },
          {name: 'web', port: 5173, url: `https://web-${previewToken}.preview.example`},
        ],
      });
      expect(WorkspaceUrlsResponseSchema.parse(body)).toEqual(body);
    }
  });

  it('leaves out the ports that an older API accepted', async () => {
    await sql.query(`UPDATE "Preview" SET port = 2222 WHERE name = 'web'`);
    await sql.query(`UPDATE "Preview" SET port = 80 WHERE name = 'admin-api'`);

    expect(await (await urls('login')).json()).toMatchObject({previews: []});
  });

  it('answers with 503 without a preview domain, whether or not the workspace exists', async () => {
    app = createPrivateApp({
      database,
      workspaces: manager,
      schedules: manager.schedules,
      events: manager.events,
      podCommands: new PodCommandCoordinator(),
      version: 'dev',
    });

    for (const idOrName of ['login', 'missing']) {
      const response = await urls(idOrName);

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual(refusal('PREVIEW_NOT_CONFIGURED'));
    }
  });

  it('refuses a workspace that does not exist or was removed', async () => {
    const missing = await urls('missing');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(refusal('NOT_FOUND', 'Workspace missing not found'));

    await remove('login');
    const removed = await urls('login');
    expect(removed.status).toBe(409);
    expect(await removed.json()).toEqual(
      refusal('WORKSPACE_ARCHIVED', 'Workspace login was removed'),
    );
  });

  it('is the only route with the token', async () => {
    for (const path of ['', '?includeArchived=true', '/login']) {
      const response = await request('GET', `/v1/workspaces${path}`);

      expect(await response.text()).not.toContain(previewToken);
    }
  });
});

describe('POST /v1/workspaces/:idOrName/retry', () => {
  /** Makes a workspace look like its pod failed while Pi asked a question. */
  async function fail(name: string): Promise<void> {
    await sql.query(
      `UPDATE "Workspace"
       SET state = 'failed', "failureReason" = 'Out of memory', "agentState" = 'waiting',
         "waitingFor" = 'Which year?', "tokenHash" = 'old', "sshHostPublicKey" = $2, version = 4,
         "lastActiveAt" = '2020-01-01'
       WHERE name = $1`,
      [name, PUBLIC_KEY],
    );
  }

  it('queues the workspace again, by name or ID', async () => {
    const created = await create({project: 'life', name: 'taxes'});

    for (const key of ['taxes', created.id]) {
      await fail('taxes');
      const response = await request('POST', `/v1/workspaces/${key}/retry`);

      expect(response.status).toBe(200);
      const workspace = WorkspaceSchema.parse(await response.json());
      expect(workspace).toEqual({
        ...created,
        lastActiveAt: expect.any(String),
        updatedAt: expect.any(String),
      });
      expect(workspace.lastActiveAt >= created.lastActiveAt).toBe(true);
      expect(await read('taxes')).toEqual(workspace);
      const {rows} = await sql.query(
        'SELECT version, "tokenHash", "sshHostPublicKey" FROM "Workspace"',
      );
      expect(rows).toEqual([{version: 5, tokenHash: null, sshHostPublicKey: null}]);
    }
  });

  it('starts it again on its volume, once its old pod has stopped', async () => {
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    const token = await waitForToken('taxes');
    await waitForJobs('workspace.start');
    const pvc = cluster.pvcs.get(`ws-${id}`);
    await fail('taxes');

    await request('POST', '/v1/workspaces/taxes/retry');
    await expect
      .poll(async () => {
        await hurry('workspace.start');
        return podToken(id);
      })
      .not.toBe(token);
    await waitForToken('taxes');
    await waitForJobs('workspace.start');

    expect(cluster.pvcs.get(`ws-${id}`)).toBe(pvc);
    expect(cluster.calls).not.toContain('deletePvc');
    const {lastActiveAt} = await read('taxes');
    expect((await report(podToken(id), {ready: true, agentState: 'idle'})).status).toBe(200);
    const running = await read('taxes');
    expect(running.state).toBe('running');
    expect(running.lastActiveAt > lastActiveAt).toBe(true);
  });

  it('starts although a job of the failed start still waits to try again', async () => {
    cluster.before = method => {
      if (method === 'createPod') {
        throw new Error('No answer');
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pgboss.job WHERE name = 'workspace.start' AND state = 'retry'`,
        );
        return rowCount;
      })
      .toBe(1);
    await fail('taxes');
    cluster.before = () => undefined;

    await request('POST', '/v1/workspaces/taxes/retry');

    await waitForToken('taxes');
    expect((await read('taxes')).state).toBe('starting');
  });

  it('keeps the new pod and the volume when an old deletion runs late', async () => {
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    cluster.before = method => {
      if (method === 'createPod') {
        throw new ClusterRefusedError('Refused');
      } else if (method === 'deletePod') {
        throw new Error('No answer');
      }
    };
    await waitForState('taxes', 'failed');
    await waitForJobs('workspace.start');
    cluster.before = () => undefined;
    // The deletion waits to try again
    await sql.query(
      `UPDATE pgboss.job SET start_after = now() + interval '1 hour' WHERE name = 'workspace.cleanup'`,
    );

    await request('POST', '/v1/workspaces/taxes/retry');
    await waitForToken('taxes');
    await hurry('workspace.cleanup');
    await waitForJobs('workspace.cleanup');

    expect(cluster.pods.has(`ws-${id}`)).toBe(true);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  });

  it.each(['queued', 'starting', 'running', 'sleeping', 'asleep', 'archived', 'proposed'])(
    'refuses a workspace that is %s',
    async state => {
      await create({project: 'life', name: 'taxes'});
      await sql.query('UPDATE "Workspace" SET state = $1', [state]);

      const response = await request('POST', '/v1/workspaces/taxes/retry');

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(
        refusal('WORKSPACE_NOT_FAILED', 'Workspace taxes has not failed'),
      );
      expect((await read('taxes')).state).toBe(state);
    },
  );

  it('says that a running workspace has not failed, even in a paused project', async () => {
    await create({project: 'life', name: 'taxes'});
    await sql.query(`UPDATE "Workspace" SET state = 'running'`);
    await replaceProject(database, {...LIFE, paused: true});

    const response = await request('POST', '/v1/workspaces/taxes/retry');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refusal('WORKSPACE_NOT_FAILED'));
  });

  it('refuses while the project is paused', async () => {
    await create({project: 'life', name: 'taxes'});
    await fail('taxes');
    await replaceProject(database, {...LIFE, paused: true});

    const response = await request('POST', '/v1/workspaces/taxes/retry');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refusal('PROJECT_PAUSED'));
    expect((await read('taxes')).state).toBe('failed');
  });
});

describe('a proposed workspace', () => {
  const link = {source: 'sentry', externalId: '12'} as const;

  /** Creates a workspace in this state, without branches, and returns it. */
  async function add(state: WorkspaceState): Promise<Workspace> {
    const {id} = await create({
      project: PROJECT.name,
      name: 'proposal',
      links: [link, {source: 'linear', externalId: 'INF-76'}],
    });
    await sql.query('UPDATE "Workspace" SET state = $1', [state]);
    await sql.query('DELETE FROM "WorkspaceBranch"');
    return read(id);
  }

  async function cooldowns(): Promise<string[]> {
    const {rows} = await sql.query<{externalId: string}>(
      'SELECT "externalId" FROM "EventCooldown" ORDER BY id',
    );
    return rows.map(({externalId}) => externalId);
  }

  it('is queued by an approval, with branches in the repos that the project has now', async () => {
    const {id, links} = await add('proposed');
    const requestSchedule = vi.spyOn(manager, 'requestSchedule').mockResolvedValue();

    const response = await request('POST', '/v1/workspaces/proposal/approve');

    expect(response.status).toBe(200);
    const workspace = WorkspaceSchema.parse(await response.json());
    expect(workspace).toMatchObject({
      id,
      state: 'queued',
      branches: [
        {repo: 'watch_club', branch: 'sofa/proposal'},
        {repo: 'docs', branch: 'main'},
      ],
      links,
    });
    expect(await read(id)).toEqual(workspace);
    expect(requestSchedule).toHaveBeenCalledTimes(1);
    expect(await cooldowns()).toEqual([]);
    const again = await request('POST', `/v1/workspaces/${id}/approve`);
    expect(again.status).toBe(409);
  });

  it('is only approved once when that comes twice at the same time', async () => {
    await add('proposed');

    const responses = await Promise.all(
      ['approve', 'approve'].map(action => request('POST', `/v1/workspaces/proposal/${action}`)),
    );

    expect(responses.map(({status}) => status).toSorted()).toEqual([200, 409]);
  });

  it('is archived by a dismissal, which starts a cooldown for all that it was about', async () => {
    const {id} = await add('proposed');

    const response = await request('POST', '/v1/workspaces/proposal/dismiss');

    expect(response.status).toBe(200);
    const workspace = WorkspaceSchema.parse(await response.json());
    expect(workspace).toMatchObject({id, state: 'archived', branches: [], links: []});
    expect(workspace.endedAt).not.toBeNull();
    expect(await cooldowns()).toEqual(['INF-76', '12']);
  });

  it('starts no cooldown when it is removed', async () => {
    await add('proposed');

    await remove('proposal');

    expect(await read('proposal')).toMatchObject({state: 'archived', links: []});
    expect(await cooldowns()).toEqual([]);
  });

  it('waits for the end of a pause to be approved, but not to be dismissed', async () => {
    await add('proposed');
    await setProjectPaused(database, PROJECT.name, true);

    const response = await request('POST', '/v1/workspaces/proposal/approve');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error: {code: 'PROJECT_PAUSED'}});
    expect(await read('proposal')).toMatchObject({state: 'proposed', branches: []});

    expect((await request('POST', '/v1/workspaces/proposal/dismiss')).status).toBe(200);
  });

  it.each(['approve', 'dismiss'])(
    'must still wait to %s it, even in a paused project',
    async action => {
      await add('running');
      await setProjectPaused(database, PROJECT.name, true);

      const response = await request('POST', `/v1/workspaces/proposal/${action}`);

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({error: {code: 'WORKSPACE_NOT_PROPOSED'}});
      expect(await read('proposal')).toMatchObject({state: 'running'});
    },
  );

  it.each(['approve', 'dismiss'])(
    'must exist to %s it, on the private listener only',
    async action => {
      await add('proposed');

      for (const ref of ['missing', UNKNOWN_ID, 'a%00']) {
        expect((await request('POST', `/v1/workspaces/${ref}/${action}`)).status).toBe(404);
      }
      for (const other of [createApp('public'), internalApp]) {
        const path = `/v1/workspaces/proposal/${action}`;
        expect((await other.request(path, {method: 'POST'})).status).toBe(404);
      }
      expect(await read('proposal')).toMatchObject({state: 'proposed'});
    },
  );
});

describe('DELETE /v1/workspaces/:idOrName', () => {
  it('revokes the token, and deletes the pod and the volume', async () => {
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    const token = await waitForToken('taxes');
    await report(token, {ready: true, agentState: 'idle'});

    expect((await remove('taxes')).state).toBe('archived');

    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(0);
    expect((await report(token)).status).toBe(401);
  });

  it('can be repeated, by ID too', async () => {
    const {id} = await create({project: 'life', name: 'taxes'});
    const archived = await remove('taxes');

    expect(await remove('taxes')).toEqual(archived);
    expect(await remove(id)).toEqual(archived);
  });

  it('deletes in a job what Kubernetes does not delete at once', async () => {
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await waitForToken('taxes');
    await waitForJobs('workspace.start');
    let failures = 2;
    cluster.before = method => {
      if (method === 'deletePvc' && failures > 0) {
        failures--;
        throw new Error('No answer');
      }
    };

    expect((await remove('taxes')).state).toBe('archived');
    expect(cluster.pvcs.size).toBe(1);

    await expect
      .poll(async () => {
        await hurry('workspace.cleanup');
        return cluster.pvcs.size;
      })
      .toBe(0);
  });

  it('goes on in the job once the project is deleted', async () => {
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await waitForToken('taxes');
    await waitForJobs('workspace.start');
    let isDown = true;
    cluster.before = method => {
      if (isDown && (method === 'deletePod' || method === 'deletePvc')) {
        throw new Error('No answer');
      }
    };
    await remove('taxes');

    expect((await request('DELETE', '/v1/projects/life')).status).toBe(204);
    expect([cluster.pods.size, cluster.pvcs.size]).toEqual([1, 1]);
    isDown = false;

    await expect
      .poll(async () => {
        await hurry('workspace.cleanup');
        return [cluster.pods.size, cluster.pvcs.size];
      })
      .toEqual([0, 0]);
  });

  it('deletes the pod that a start creates once the project is deleted', async () => {
    const creating = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    cluster.before = async method => {
      if (method === 'createPod') {
        creating.resolve();
        await finished.promise;
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await creating.promise;

    await remove('taxes');
    expect((await request('DELETE', '/v1/projects/life')).status).toBe(204);
    finished.resolve();

    await waitForJobs('workspace.start');
    expect(cluster.calls).toContain('createPod');
    expect([cluster.pods.size, cluster.pvcs.size]).toEqual([0, 0]);
  });

  it('keeps a deletion that is requested while another one runs', async () => {
    const creating = Promise.withResolvers<void>();
    const created = Promise.withResolvers<void>();
    const cleaning = Promise.withResolvers<void>();
    const cleaned = Promise.withResolvers<void>();
    cluster.before = async method => {
      if (method === 'createPod') {
        creating.resolve();
        await created.promise;
      } else if (method === 'deletePod') {
        throw new Error('No answer');
      }
    };
    await manager.start();
    const {id} = await create({project: 'life', name: 'taxes'});
    await creating.promise;
    await remove('taxes');
    const failing = cluster.before;
    cluster.before = async method => {
      if (method === 'deletePvc') {
        cluster.before = failing;
        cleaning.resolve();
        await cleaned.promise;
      } else {
        await failing(method);
      }
    };
    await cleaning.promise;

    // The start ends now, and finds that its new pod has to go too
    created.resolve();
    await waitForJobs('workspace.start');

    const {rowCount} = await sql.query(
      `SELECT FROM pgboss.job WHERE name = 'workspace.cleanup' AND state < 'completed'`,
    );
    expect(rowCount).toBe(2);
    cluster.before = () => undefined;
    cleaned.resolve();
    await expect
      .poll(async () => {
        await hurry('workspace.cleanup');
        return cluster.pods.has(`ws-${id}`);
      })
      .toBe(false);
  });

  it('removes a workspace while its pod is created', async () => {
    const creating = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    cluster.before = async method => {
      if (method === 'createPod') {
        creating.resolve();
        await finished.promise;
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});
    await creating.promise;

    await remove('taxes');
    finished.resolve();

    await waitForJobs('workspace.start');
    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(0);
    expect(await read('taxes')).toMatchObject({state: 'archived', failureReason: null});
  });

  it('keeps a removed workspace archived when its start then fails', async () => {
    cluster.before = async method => {
      if (method === 'createPod') {
        await remove('taxes');
        throw new ClusterRefusedError('Refused');
      }
    };
    await manager.start();
    await create({project: 'life', name: 'taxes'});

    await waitForState('taxes', 'archived');
    await waitForJobs('workspace.start');

    expect(await read('taxes')).toMatchObject({state: 'archived', failureReason: null});
    expect(cluster.pvcs.size).toBe(0);
  });
});

describe('POST /internal/report', () => {
  let starting: WorkspaceVersion;
  let token: string;

  beforeEach(async () => {
    await create({project: 'life', name: 'taxes'});
    await fillSlots(database, async (_transaction, workspace) => {
      starting = workspace;
    });
    token = (await issueToken(database, starting)) ?? '';
    await report(token, {ready: true, agentState: 'idle'});
  });

  it('stores what Pi does, and forgets the question once it is answered', async () => {
    await report(token, {agentState: 'waiting', waitingFor: 'Which year?'});
    expect(await read('taxes')).toMatchObject({agentState: 'waiting', waitingFor: 'Which year?'});

    // Only a waiting Pi has a question
    await report(token, {agentState: 'working', waitingFor: 'Which year?'});
    expect(await read('taxes')).toMatchObject({agentState: 'working', waitingFor: null});
  });

  it('counts work and changes as activity, but not a heartbeat', async () => {
    const {lastActiveAt} = await read('taxes');
    const wasActive = async () => (await read('taxes')).lastActiveAt !== lastActiveAt;

    await report(token, {agentState: 'idle', activity: false});
    expect(await wasActive()).toBe(false);
    await report(token, {agentState: 'idle', activity: true});
    expect(await wasActive()).toBe(true);

    const second = (await read('taxes')).lastActiveAt;
    await report(token, {agentState: 'done'});
    expect((await read('taxes')).lastActiveAt).not.toBe(second);
  });

  it('stays running when it reports again that it is ready', async () => {
    await report(token, {ready: true, agentState: 'working'});

    expect((await read('taxes')).state).toBe('running');
    const {rows} = await sql.query('SELECT version FROM "Workspace"');
    expect(rows).toEqual([{version: 3}]);
  });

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

    expect((await report(token)).status).toBe(status);
  });

  it.each([undefined, '', 'Bearer', 'Bearer ', 'Bearer wrong', 'Basic dGF4ZXM='])(
    'refuses the authorization %j',
    async authorization => {
      const response = await internalApp.request('/internal/report', {
        method: 'POST',
        headers: authorization === undefined ? {} : {authorization},
        body: '{}',
      });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(refusal('UNAUTHORIZED'));
    },
  );

  it('does not accept the hash of the token', async () => {
    const {rows} = await sql.query('SELECT "tokenHash" FROM "Workspace"');

    expect((await report(rows[0].tokenHash)).status).toBe(401);
  });

  it.each([
    '{',
    {},
    {agentState: 'idle', state: 'archived'},
    {agentState: 'idle', sshHostPublicKey: 'ssh-ed25519 AAAA'},
    {agentState: 'idle', sshHostPublicKey: `${PUBLIC_KEY}\n${PUBLIC_KEY}`},
  ])('refuses the report %j', async body => {
    const response = await report(token, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(refusal('VALIDATION_ERROR'));
  });
});
