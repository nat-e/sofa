import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  ProjectConfigSchema,
  ProjectSchema,
  type Settings,
  type WorkspaceState,
} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, type MockInstance, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {ADVISORY_LOCKS, Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {getOrCreateSettings, updateSettings} from './settings-store.ts';
import {WorkspaceSyncCoordinator} from './sync.ts';
import {fillSlots, findWorkspace} from './workspace-store.ts';

const LIFE = ProjectConfigSchema.parse({
  name: 'life',
  setupCommand: 'make',
  repos: [{name: 'notes', url: 'https://github.com/nat-e/notes.git'}],
  previews: [{name: 'web', port: 5173}],
});
const MEDIA = ProjectConfigSchema.parse({name: 'media', size: 'large'});
const DEFAULTS: Settings = {paused: false, maxLargeWorkspaces: 4};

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
    workspaces: manager,
    schedules: manager.schedules,
    syncs: new WorkspaceSyncCoordinator(),
    version: 'dev',
  }).request(`/v1/${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
}

async function patch(changes: unknown): Promise<Settings> {
  const response = await request('PATCH', 'settings', changes);
  expect(response.status).toBe(200);
  return response.json();
}

/** Stores a workspace in this state, as if it had always been in it. */
async function add(name: string, project: string, state: WorkspaceState = 'queued') {
  await sql.query(
    `INSERT INTO "Workspace"
       (id, "projectId", name, state, "previewToken", "lastActiveAt", "createdAt", "updatedAt")
     SELECT gen_random_uuid(), id, $1, $3, $1, now(), now(), now()
     FROM "Project" WHERE name = $2`,
    [name, project, state],
  );
}

async function stateOf(name: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

describe('/v1/settings', () => {
  it('returns the defaults, then what was changed', async () => {
    expect(await (await request('GET', 'settings')).json()).toEqual(DEFAULTS);

    expect(await patch({maxLargeWorkspaces: 2})).toEqual({...DEFAULTS, maxLargeWorkspaces: 2});
    expect(await patch({paused: true})).toEqual({paused: true, maxLargeWorkspaces: 2});
    expect(await patch({paused: true})).toEqual({paused: true, maxLargeWorkspaces: 2});

    const settings = {paused: true, maxLargeWorkspaces: 2};
    expect(await (await request('GET', 'settings')).json()).toEqual(settings);
    expect(await (await request('GET', 'status')).json()).toMatchObject(settings);
  });

  it('can be changed before anything has created them', async () => {
    expect(await patch({paused: true})).toEqual({...DEFAULTS, paused: true});
  });

  it.each([
    [{}, ''],
    [{maxLargeWorkspaces: 0}, 'maxLargeWorkspaces'],
    [{maxLargeWorkspaces: 2 ** 31}, 'maxLargeWorkspaces'],
    [{paused: 'yes'}, 'paused'],
    [{pause: true}, 'pause'],
  ])('refuses %j', async (changes, path) => {
    const response = await request('PATCH', 'settings', changes);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings',
        details: expect.arrayContaining([{path, message: expect.any(String)}]),
      },
    });
    expect(await getOrCreateSettings(database)).toEqual(DEFAULTS);
  });

  it('keeps both of two concurrent changes', async () => {
    const results = await Promise.all([
      updateSettings(database, {paused: true}),
      updateSettings(database, {maxLargeWorkspaces: 9}),
    ]);

    const both = {paused: true, maxLargeWorkspaces: 9};
    expect(await getOrCreateSettings(database)).toEqual(both);
    expect(results.map(({current}) => current)).toContainEqual(both);
    expect(results.map(({previous}) => previous)).toContainEqual(DEFAULTS);
  });

  it.each<[string, Settings, Partial<Settings>, number]>([
    ['a pause ends', {paused: true, maxLargeWorkspaces: 4}, {paused: false}, 1],
    ['the limit goes up', DEFAULTS, {maxLargeWorkspaces: 5}, 1],
    ['nothing changes', DEFAULTS, {paused: false, maxLargeWorkspaces: 4}, 0],
    ['the limit goes down', DEFAULTS, {maxLargeWorkspaces: 1}, 0],
    ['a pause begins', DEFAULTS, {paused: true, maxLargeWorkspaces: 9}, 0],
    [
      'the limit goes up during a pause',
      {paused: true, maxLargeWorkspaces: 4},
      {maxLargeWorkspaces: 5},
      0,
    ],
  ])('looks for free slots only if they can appear: %s', async (_name, before, changes, count) => {
    await updateSettings(database, before);

    await patch(changes);

    expect(requestSchedule).toHaveBeenCalledTimes(count);
  });

  it('starts what waits once a pause ends, and leaves what runs alone', async () => {
    await add('running', 'life', 'running');
    await patch({paused: true});
    await add('waiting', 'life');
    await manager.requestSchedule();

    expect(await stateOf('running')).toBe('running');
    expect(await stateOf('waiting')).toBe('queued');

    await patch({paused: false});

    await expect.poll(() => stateOf('waiting')).toBe('starting');
  });

  it('lets a large workspace start once the limit goes up', async () => {
    await patch({maxLargeWorkspaces: 1});
    await add('first', 'media', 'running');
    await add('second', 'media');

    await fillSlots(database, async () => undefined);
    expect(await stateOf('second')).toBe('queued');

    await patch({maxLargeWorkspaces: 2});
    await expect.poll(() => stateOf('second')).toBe('starting');

    await patch({maxLargeWorkspaces: 1});
    expect(await stateOf('first')).toBe('running');
  });

  it('apply to a start that still waited for its turn', async () => {
    await add('waiting', 'life');
    await getOrCreateSettings(database);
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
    await patch({paused: true});
    await sql.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCKS.fillSlots]);
    await filling;

    expect(await stateOf('waiting')).toBe('queued');
  });
});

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
