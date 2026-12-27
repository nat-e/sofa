import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Project,
  type ProjectConfig,
  ProjectSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {projectConfig, RESOURCES} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, replaceProject} from './project-store.ts';

const WATCH_CLUB: ProjectConfig = {
  name: 'watch_club',
  resources: {
    requests: {cpu: '0.5', memory: '3Gi'},
    limits: {cpu: '4', memory: '8Gi'},
    storage: '25Gi',
  },
  setupCommand: './scripts/sofa-setup.sh',
  devCommand: 'process-compose up',
  instructions: 'Two\nlines\n',
  secretName: 'sofa-project-watch-club',
  readToolsUrl: 'https://metorial.example/read',
  writeToolsUrl: 'https://metorial.example/write',
  deskToolsUrl: 'https://metorial.example/desk',
  maxWorkspaces: 3,
  paused: true,
  // Not in the order of their names, as their own order matters
  repos: [
    {name: 'watch_club', url: 'https://github.com/a/b', defaultBranch: 'trunk', access: 'direct'},
    {name: 'docs', url: 'https://github.com/a/docs', defaultBranch: 'main', access: 'read'},
  ],
  services: [
    {
      name: 'db',
      image: 'postgres:18.3-trixie',
      variables: {A_FIRST: '', POSTGRES_HOST_AUTH_METHOD: 'trust'},
      mounts: [
        {path: '/config', folder: 'services/config'},
        {path: '/var/lib/postgresql/18/docker', folder: 'services/db'},
        {path: '/var/run/postgresql', folder: null},
      ],
    },
    {name: 'radarr', image: 'lscr.io/linuxserver/radarr:6.2.1', variables: {}, mounts: []},
  ],
  previews: [
    {name: 'api', port: 8080},
    {name: 'web', port: 5173},
  ],
};
const LIFE = projectConfig({name: 'life'});

let database: Database;
let sql: Client;
let app: Hono;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const manager = createTestManager(database, new FakeCluster());
  app = createPrivateApp({
    podCommands: new PodCommandCoordinator(),
    database,
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
});

afterEach(async () => {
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

/** Stores a project and returns it. */
async function store(config: ProjectConfig): Promise<Project> {
  const response = await request('POST', '/v1/projects', config);
  expect(response.status).toBe(201);
  return ProjectSchema.parse(await response.json());
}

/** Stores a workspace of a project in this state, and returns its ID. */
async function addWorkspace(
  project: Project,
  name: string,
  state: string,
  kind = 'task',
): Promise<string> {
  const {rows} = await sql.query(
    `INSERT INTO "Workspace"
       (id, "projectId", name, state, kind, "previewToken", "lastActiveAt", "createdAt", "updatedAt")
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $2, now(), now(), now())
     RETURNING id`,
    [project.id, name, state, kind],
  );
  return String(rows[0].id);
}

async function read(name: string): Promise<unknown> {
  return (await request('GET', `/v1/projects/${name}`)).json();
}

function validationError(...details: Array<{path: string; message: unknown}>) {
  return {error: {code: 'VALIDATION_ERROR', message: 'Invalid project', details}};
}

describe('POST /v1/projects', () => {
  it.each([WATCH_CLUB, LIFE])('stores the project $name', async config => {
    const response = await request('POST', '/v1/projects', config);

    expect(response.status).toBe(201);
    expect(response.headers.get('Location')).toBe(`/v1/projects/${config.name}`);
    const project = await response.json();
    expect(project).toEqual({
      ...config,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      preparedAt: null,
      prepareError: null,
      prepareState: 'idle',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(ProjectSchema.parse(project)).toEqual(project);
    expect(await read(config.name)).toEqual(project);
  });

  it('fills in the defaults', async () => {
    const response = await request('POST', '/v1/projects', {
      name: 'life',
      resources: RESOURCES,
    });

    expect(await response.json()).toMatchObject(LIFE);
  });

  it('refuses a name that is taken, even by a concurrent request', async () => {
    const responses = await Promise.all(
      Array.from({length: 5}, () => request('POST', '/v1/projects', WATCH_CLUB)),
    );

    expect(responses.map(({status}) => status).toSorted()).toEqual([201, 409, 409, 409, 409]);
    const conflict = responses.find(({status}) => status === 409);
    expect(await conflict?.json()).toEqual({
      error: {code: 'PROJECT_ALREADY_EXISTS', message: 'Project watch_club already exists'},
    });
  });

  it('does not report other duplicates as a taken name', async () => {
    const [repo] = WATCH_CLUB.repos;
    const config = {...LIFE, repos: [repo, repo].filter(item => item !== undefined)};

    await expect(createProject(database, config)).rejects.toMatchObject({sqlState: '23505'});
    expect((await request('GET', '/v1/projects/life')).status).toBe(404);
  });
});

describe('GET /v1/projects', () => {
  it('lists projects by name', async () => {
    const watchClub = await store(WATCH_CLUB);
    const life = await store(LIFE);

    const response = await request('GET', '/v1/projects');

    expect(response.status).toBe(200);
    const summary = ({id, name, resources, paused, createdAt, updatedAt}: Project) => ({
      id,
      name,
      resources,
      paused,
      preparedAt: null,
      prepareError: null,
      prepareState: 'idle',
      createdAt,
      updatedAt,
    });
    expect(await response.json()).toEqual({
      projects: [
        {...summary(life), repoCount: 0, serviceCount: 0, previewCount: 0},
        {...summary(watchClub), repoCount: 2, serviceCount: 2, previewCount: 2},
      ],
    });
  });

  it('returns an empty list without projects', async () => {
    expect(await (await request('GET', '/v1/projects')).json()).toEqual({projects: []});
  });
});

describe('PUT /v1/projects/:name', () => {
  it('replaces the config, and keeps the rest', async () => {
    const {id, createdAt, updatedAt} = await store(WATCH_CLUB);
    const other = await store({...WATCH_CLUB, name: 'other'});
    await sql.query(
      `UPDATE "Project" SET "preparedAt" = '2026-01-01T00:00:00Z', "prepareError" = 'Failed'
       WHERE name = 'watch_club'`,
    );
    const config: ProjectConfig = {
      ...LIFE,
      name: 'watch_club',
      repos: WATCH_CLUB.repos.toReversed(),
      services: [{name: 'db', image: 'postgres:19', variables: {NEW: '1'}, mounts: []}],
    };

    const response = await request('PUT', '/v1/projects/watch_club', config);

    expect(response.status).toBe(200);
    const project = ProjectSchema.parse(await response.json());
    expect(project).toEqual({
      ...config,
      id,
      preparedAt: '2026-01-01T00:00:00.000Z',
      prepareError: 'Failed',
      prepareState: 'idle',
      createdAt,
      updatedAt: expect.any(String),
    });
    expect(Date.parse(project.updatedAt)).toBeGreaterThan(Date.parse(updatedAt));
    expect(await read('watch_club')).toEqual(project);
    expect(await read('other')).toEqual(other);
  });

  it('changes nothing when it fails after deleting the old children', async () => {
    const project = await store(WATCH_CLUB);
    // Skips validation, so that Postgres refuses the last insert
    const config: ProjectConfig = {
      ...LIFE,
      name: 'watch_club',
      previews: [
        {name: 'web', port: 1},
        {name: 'api', port: 0},
      ],
    };

    await expect(replaceProject(database, config)).rejects.toThrow('preview_port_range');

    expect(await read('watch_club')).toEqual(project);
  });

  it('applies concurrent replacements one after the other', async () => {
    await store(WATCH_CLUB);

    const responses = await Promise.all(
      Array.from({length: 5}, () => request('PUT', '/v1/projects/watch_club', WATCH_CLUB)),
    );

    expect(responses.map(({status}) => status)).toEqual([200, 200, 200, 200, 200]);
    expect(await read('watch_club')).toMatchObject(WATCH_CLUB);
  });

  it('refuses to change the name', async () => {
    const project = await store(LIFE);

    const response = await request('PUT', '/v1/projects/life', {...LIFE, name: 'work'});

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(
      validationError({path: 'name', message: 'Project name cannot be changed'}),
    );
    expect(await read('life')).toEqual(project);
  });
});

it('never shows the token or the runs of a prepare', async () => {
  await store(WATCH_CLUB);
  await sql.query(
    `UPDATE "Project" SET "prepareTokenHash" = 'secret-hash', "preparedRunId" = $1,
       "preparingRunId" = $2, "preparingStartedAt" = now(), "prepareRequest" = 'fresh'`,
    [crypto.randomUUID(), crypto.randomUUID()],
  );

  const list = await (await request('GET', '/v1/projects')).json();
  const answers = [
    await read('watch_club'),
    list.projects[0],
    // Ends the run, so it comes last
    await (await request('PUT', '/v1/projects/watch_club', WATCH_CLUB)).json(),
  ];

  for (const project of answers) {
    for (const column of [
      'prepareTokenHash',
      'prepareRequest',
      'preparedRunId',
      'preparingRunId',
      'preparingStartedAt',
    ]) {
      expect(project).not.toHaveProperty(column);
    }
    expect(JSON.stringify(project)).not.toContain('secret-hash');
  }
});

it.each([
  ['idle', null, null],
  ['queued', 'incremental', null],
  ['running', null, crypto.randomUUID()],
  // Another one follows
  ['running', 'fresh', crypto.randomUUID()],
])('shows that the prepare is %s', async (prepareState, prepareRequest, runId) => {
  await store(LIFE);
  await sql.query('UPDATE "Project" SET "prepareRequest" = $1, "preparingRunId" = $2', [
    prepareRequest,
    runId,
  ]);

  expect(await read('life')).toMatchObject({prepareState});
  expect(await (await request('GET', '/v1/projects')).json()).toMatchObject({
    projects: [{prepareState}],
  });
});

describe('DELETE /v1/projects/:name', () => {
  it('deletes only that project', async () => {
    await store(WATCH_CLUB);
    const life = await store(LIFE);

    const response = await request('DELETE', '/v1/projects/watch_club');

    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect((await request('GET', '/v1/projects/watch_club')).status).toBe(404);
    expect(await read('life')).toEqual(life);
  });

  it('deletes its removed workspaces with all that refers to them', async () => {
    const project = await store(WATCH_CLUB);
    const life = await store(LIFE);
    const triage = await addWorkspace(project, 'triage', 'archived');
    const task = await addWorkspace(project, 'task', 'archived');
    await addWorkspace(project, 'watch-club-desk', 'archived', 'desk');
    await addWorkspace(life, 'taxes', 'archived');
    await sql.query('UPDATE "Workspace" SET "proposedByWorkspaceId" = $1 WHERE id = $2', [
      triage,
      task,
    ]);
    await sql.query(
      `INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
       VALUES (gen_random_uuid(), $1, 'Hello', now())`,
      [task],
    );
    await sql.query(
      `INSERT INTO "WorkspaceBranch" (id, "workspaceId", repo, branch)
       VALUES (gen_random_uuid(), $1, 'docs', 'sofa/task')`,
      [task],
    );
    await sql.query(
      `INSERT INTO "WorkspaceLink"
         (id, "workspaceId", source, "externalId", "closedAt", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), $1, 'sentry', '12', now(), now(), now())`,
      [task],
    );
    await sql.query(
      `WITH loan AS (
         INSERT INTO "PhoneLoan" (id, "workspaceId", platform, "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'ios', now(), now())
         RETURNING id
       )
       INSERT INTO "PhoneLoanPort" (id, "loanId", port) SELECT gen_random_uuid(), id, 8081 FROM loan`,
      [task],
    );
    await sql.query(
      `WITH build AS (
         INSERT INTO "Build"
           (id, "projectId", "workspaceId", platform, cpu, repo, command, "outputGlob", "lastUsedAt",
            "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, $2, 'ios', 'arm64', 'docs', 'make', '*.app', now(), now(), now())
         RETURNING id
       )
       INSERT INTO "BuildWaiter" (id, "buildId", "workspaceId", "createdAt")
       SELECT gen_random_uuid(), id, $3, now() FROM build`,
      [project.id, task, triage],
    );

    expect((await request('DELETE', '/v1/projects/watch_club')).status).toBe(204);

    expect((await sql.query('SELECT name FROM "Workspace"')).rows).toEqual([{name: 'taxes'}]);
    const tables = ['Message', 'WorkspaceBranch', 'WorkspaceLink', 'PhoneLoanPort', 'BuildWaiter'];
    for (const table of [...tables, 'PhoneLoan', 'Build']) {
      expect((await sql.query(`SELECT FROM "${table}"`)).rowCount).toBe(0);
    }
  });

  it.each(['queued', 'proposed', 'starting', 'running', 'sleeping', 'asleep', 'failed'])(
    'refuses a project with a workspace that is %s, and keeps the removed ones',
    async state => {
      const project = await store(WATCH_CLUB);
      await addWorkspace(project, 'old', 'archived');
      await addWorkspace(project, 'fix', state);
      await addWorkspace(project, 'desk', state, 'desk');

      const response = await request('DELETE', '/v1/projects/watch_club');

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: {
          code: 'PROJECT_HAS_WORKSPACES',
          message: 'Project watch_club still has workspaces. Remove them first: desk, fix',
        },
      });
      expect(await read('watch_club')).toEqual(project);
      expect((await sql.query('SELECT FROM "Workspace"')).rowCount).toBe(3);
    },
  );

  it.each([
    ['Schedule', `name, cron) VALUES ($1, $2, now(), now(), 'Look', 'nightly', '0 9 * * *')`],
    [
      'EventRule',
      `source, "eventType") VALUES ($1, $2, now(), now(), 'Look', 'sentry', 'issue.created')`,
    ],
  ])('locks each %s before the workspaces, like the end of a job', async (table, fields) => {
    const project = await store(LIFE);
    const triggerId = crypto.randomUUID();
    await sql.query(
      `INSERT INTO "${table}" (id, "projectId", "createdAt", "updatedAt", prompt, ${fields}`,
      [triggerId, project.id],
    );
    const id = await addWorkspace(project, 'old', 'archived', 'job');
    await sql.query('BEGIN');
    await sql.query(`SELECT FROM "${table}" WHERE id = $1 FOR UPDATE`, [triggerId]);
    const deletion = request('DELETE', '/v1/projects/life');
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pg_locks JOIN pg_stat_activity USING (pid)
           WHERE NOT granted AND datname = current_database()`,
        );
        return rowCount;
      })
      .toBe(1);

    await sql.query('SELECT FROM "Workspace" WHERE id = $1 FOR UPDATE NOWAIT', [id]);
    await sql.query('COMMIT');

    expect((await deletion).status).toBe(204);
  });
});

it.each(['GET', 'PUT', 'DELETE'])('answers %s of a missing project with 404', async method => {
  const body = method === 'PUT' ? LIFE : undefined;

  const response = await request(method, '/v1/projects/life', body);

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({
    error: {code: 'NOT_FOUND', message: 'Project life not found'},
  });
});

it.each([
  ['GET', 'foo%00bar'],
  ['GET', 'Life'],
  ['DELETE', 'foo%00bar'],
])('answers %s of the invalid name %s with 404', async (method, name) => {
  const response = await request(method, `/v1/projects/${name}`);

  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({error: {code: 'NOT_FOUND'}});
});

describe.each([
  ['POST', '/v1/projects'],
  ['PUT', '/v1/projects/life'],
])('%s %s', (method, path) => {
  it.each(['{"name": ', ''])('refuses the malformed JSON "%s"', async body => {
    const response = await request(method, path, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(validationError({path: '', message: 'Malformed JSON'}));
  });

  it('reports every invalid field', async () => {
    const response = await request(method, path, {
      ...LIFE,
      servcies: [],
      previews: [{name: 'web', port: 0}],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(
      validationError(
        {path: 'previews.0.port', message: expect.any(String)},
        {path: 'servcies', message: 'Unknown field'},
      ),
    );
  });
});

it('requires a recent CLI', async () => {
  expect((await app.request('/v1/projects')).status).toBe(426);
});

it.each(['public', 'internal'])('is not served on the %s listener', async listener => {
  const headers = {[API_VERSION_HEADER]: MIN_CLI_VERSION};

  for (const path of ['/v1/projects', '/v1/projects/life']) {
    expect((await createApp(listener).request(path, {headers})).status).toBe(404);
  }
});
