import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  ProjectSchema,
  type WorkspaceState,
} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, type MockInstance, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {adaId, encryptionOptions, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {ADVISORY_LOCKS, Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {fillSlots, findWorkspace} from './workspace-store.ts';

const LIFE = projectConfig({
  name: 'life',
  setupCommand: 'make',
  repos: [{name: 'notes', url: 'https://github.com/nat-e/notes.git'}],
  previews: [{name: 'web', port: 5173}],
});
const MEDIA = projectConfig({name: 'media'});

let database: Database;
let sql: Client;
let manager: TestManager;
let requestSchedule: MockInstance<TestManager['requestSchedule']>;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  manager = createTestManager(database, new FakeCluster());
  await createProject(database, LIFE);
  await createProject(database, MEDIA);
  await manager.start();
  requestSchedule = vi.spyOn(manager, 'requestSchedule');
});

afterEach(async () => {
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Sends a request as the CLI. */
async function request(method: string, path: string, body?: unknown): Promise<Response> {
  return createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  }).request(`/v1/${path}`, {
    method,
    headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
}

/** Stores a workspace in this state, as if it had always been in it. */
async function add(name: string, project: string, state: WorkspaceState = 'queued') {
  await sql.query(
    `INSERT INTO "Workspace"
       (id, "projectId", "userId", name, state, "previewToken", "lastActiveAt", "createdAt",
        "updatedAt")
     SELECT gen_random_uuid(), id, $4, $1, $3, $1, now(), now(), now()
     FROM "Project" WHERE name = $2`,
    [name, project, state, await adaId(database)],
  );
}

async function stateOf(name: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

describe('POST /v1/projects/:name/{pause,resume}', () => {
  it('changes only the pause, however often', async () => {
    const before = ProjectSchema.parse(await (await request('GET', 'projects/life')).json());

    const paused = await request('POST', 'projects/life/pause');
    expect(paused.status).toBe(200);
    const project = ProjectSchema.parse(await paused.json());
    expect(project).toEqual({...before, paused: true, updatedAt: expect.any(String)});
    expect(await (await request('POST', 'projects/life/pause')).json()).toEqual(project);
    expect(requestSchedule).not.toHaveBeenCalled();

    const resumed = await request('POST', 'projects/life/resume');
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({...before, updatedAt: expect.any(String)});
    expect((await request('POST', 'projects/life/resume')).status).toBe(200);
    expect(requestSchedule).toHaveBeenCalledTimes(1);
  });

  it('keeps only that project from starting workspaces', async () => {
    await add('running', 'life', 'running');
    await request('POST', 'projects/life/pause');

    const refused = await request('POST', 'workspaces', {project: 'life'});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({error: {code: 'PROJECT_PAUSED'}});
    expect(await stateOf('running')).toBe('running');

    await add('waiting', 'life');
    await add('other', 'media');
    await manager.requestSchedule();
    await expect.poll(() => stateOf('other')).toBe('starting');
    expect(await stateOf('waiting')).toBe('queued');

    await request('POST', 'projects/life/resume');
    await expect.poll(() => stateOf('waiting')).toBe('starting');
  });

  it('applies to a start that still waited for its turn', async () => {
    await add('waiting', 'life');
    await sql.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCKS.fillSlots]);

    const filling = fillSlots(database, async () => undefined);
    await expect
      .poll(async () => {
        const {rowCount} = await sql.query(
          `SELECT FROM pg_locks JOIN pg_database ON pg_database.oid = pg_locks.database
           WHERE locktype = 'advisory' AND NOT granted AND datname = current_database()`,
        );
        return rowCount;
      })
      .toBeGreaterThan(0);
    await request('POST', 'projects/life/pause');
    await sql.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCKS.fillSlots]);
    await filling;

    expect(await stateOf('waiting')).toBe('queued');
  });

  it.each(['pause', 'resume'])('answers %s of a missing project with 404', async action => {
    for (const name of ['missing', 'foo%00bar']) {
      const response = await request('POST', `projects/${name}/${action}`);

      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({error: {code: 'NOT_FOUND'}});
    }
  });
});

it.each([
  [false, 1],
  [true, 0],
])('looks for free slots after a PUT of a project with paused: %j', async (paused, count) => {
  await request('PUT', 'projects/life', {...LIFE, paused});

  expect(requestSchedule).toHaveBeenCalledTimes(count);
});
