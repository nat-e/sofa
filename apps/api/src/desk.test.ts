import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Workspace,
  WorkspaceNameSchema,
  WorkspaceSchema,
  type WorkspaceState,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {PROJECT, projectConfig} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, setProjectPaused} from './project-store.ts';
import {
  createWorkspace,
  fillSlots,
  findStartingWorkspace,
  findWorkspaceByPreviewToken,
  findWorkspacePreviews,
} from './workspace-store.ts';

const WATCH_CLUB = projectConfig({
  name: 'watch_club',
  maxWorkspaces: 1,
  repos: [
    ...PROJECT.repos,
    {name: 'notes', url: 'https://github.com/nat-e/notes.git', access: 'direct'},
  ],
  services: PROJECT.services,
  previews: [{name: 'web', port: 5173}],
});
const RUN_ID = '0197f3a0-0000-7000-8000-000000000009';

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let app: Hono;
const onSleepActivity = vi.fn<() => void>();

beforeEach(async () => {
  onSleepActivity.mockReset();
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  manager = createTestManager(database, cluster, {onSleepActivity});
  app = createPrivateApp({
    database,
    podCommands: new PodCommandCoordinator(),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  await createProject(database, WATCH_CLUB);
});

afterEach(async () => {
  await manager.stop();
  await database.close();
  await sql.end();
});

function request(project = 'watch_club'): Promise<Response> {
  return Promise.resolve(
    app.request(`/v1/projects/${project}/desk`, {
      method: 'POST',
      headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    }),
  );
}

/** Opens the desk of Watch Club, and returns it with the status of the answer. */
async function open(): Promise<{status: number; desk: Workspace}> {
  const response = await request();
  return {status: response.status, desk: WorkspaceSchema.parse(await response.json())};
}

async function setState(name: string, state: WorkspaceState): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
}

/** Gives the free slots, and returns the names of the workspaces that got one. */
async function start(): Promise<string[]> {
  const ids: string[] = [];
  await fillSlots(database, async (_transaction, {id}) => {
    ids.push(id);
  });
  const {rows} = await sql.query('SELECT id, name FROM "Workspace"');
  return ids.map(id => rows.find(row => row.id === id)?.name);
}

describe('opening the desk of a project', () => {
  it('creates it on the default branches', async () => {
    const response = await request();

    expect(response.status).toBe(201);
    expect(response.headers.get('Location')).toBe('/v1/workspaces/watch-club-desk');
    expect(await response.json()).toMatchObject({
      name: 'watch-club-desk',
      project: 'watch_club',
      kind: 'desk',
      state: 'queued',
      prompt: null,
      branches: [
        {repo: 'watch_club', branch: 'rust'},
        {repo: 'docs', branch: 'main'},
        {repo: 'notes', branch: 'main'},
      ],
    });
  });

  it('gives concurrent calls the same one', async () => {
    const answers = await Promise.all(Array.from({length: 5}, () => open()));

    expect(answers.map(({status}) => status).toSorted()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(answers.map(({desk}) => desk.id)).size).toBe(1);
  });

  it.each(['queued', 'proposed', 'starting', 'running', 'failed'] as const)(
    'returns one that is %s as it is, even while the project is paused',
    async state => {
      const {desk} = await open();
      await setState(desk.name, state);
      await setProjectPaused(database, 'watch_club', /* paused= */ true);

      const again = await open();

      expect(again).toMatchObject({status: 200, desk: {id: desk.id, state}});
    },
  );

  it('wakes one that is asleep, unless the project is paused', async () => {
    const {desk} = await open();
    await setState(desk.name, 'asleep');
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    const refused = await request();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({error: {code: 'PROJECT_PAUSED'}});

    await setProjectPaused(database, 'watch_club', /* paused= */ false);
    expect(await open()).toMatchObject({status: 200, desk: {id: desk.id, state: 'queued'}});
  });

  it('makes one that falls asleep wake once it does', async () => {
    const {desk} = await open();
    await setState(desk.name, 'sleeping');

    expect(await open()).toMatchObject({status: 200, desk: {state: 'sleeping'}});

    const {rows} = await sql.query('SELECT "wakeRequested" FROM "Workspace"');
    expect(rows).toEqual([{wakeRequested: true}]);
    expect(onSleepActivity).toHaveBeenCalledOnce();
  });

  it('creates none while the project is paused', async () => {
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    const response = await request();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error: {code: 'PROJECT_PAUSED'}});
  });

  it('creates another one after the last was removed', async () => {
    const {desk} = await open();
    await manager.remove(desk.name);

    const again = await open();

    expect(again.status).toBe(201);
    expect(again.desk.name).toMatch(/^watch-club-desk-[0-9a-f]{4}$/);
    expect(await open()).toMatchObject({status: 200, desk: {id: again.desk.id}});
  });

  it('gives it a valid name, however long that of the project is', async () => {
    const project = `${'a'.repeat(24)}_${'b'.repeat(30)}`;
    await createProject(database, projectConfig({name: project}));
    const first = WorkspaceSchema.parse(await (await request(project)).json());
    await manager.remove(first.name);
    const second = WorkspaceSchema.parse(await (await request(project)).json());

    expect(first.name).toBe(`${'a'.repeat(24)}-desk`);
    expect(second.name).toMatch(/^a{20}-desk-[0-9a-f]{4}$/);
    expect(WorkspaceNameSchema.safeParse(second.name).success).toBe(true);
  });

  it.each(['missing', 'foo%00bar'])('answers 404 for the project %s', async project => {
    const response = await request(project);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({error: {code: 'NOT_FOUND'}});
  });

  it('is only possible on the private listener, with a recent CLI', async () => {
    const path = '/v1/projects/watch_club/desk';
    const internal = createInternalApp({
      database,
      workspaces: manager,
      podCommands: new PodCommandCoordinator(),
      github: null,
    });
    expect((await app.request(path, {method: 'POST'})).status).toBe(426);
    for (const other of [createApp('public'), internal]) {
      expect((await other.request(path, {method: 'POST'})).status).toBe(404);
    }
  });
});

describe('the slots of a project', () => {
  it('are not needed by its desk', async () => {
    await createWorkspace(database, {project: 'watch_club', name: 'first'});
    await createWorkspace(database, {project: 'watch_club', name: 'second'});
    await open();

    expect(await start()).toEqual(['first', 'watch-club-desk']);
  });

  it('are not taken by its desk', async () => {
    await open();
    expect(await start()).toEqual(['watch-club-desk']);
    await setState('watch-club-desk', 'running');
    await createWorkspace(database, {project: 'watch_club', name: 'first'});
    await createWorkspace(database, {project: 'watch_club', name: 'second'});

    expect(await start()).toEqual(['first']);
  });

  it('wait for the end of a pause, also for its desk', async () => {
    await open();
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    expect(await start()).toEqual([]);
  });
});

it('has no previews, whatever its project has', async () => {
  const {desk} = await open();
  const task = await createWorkspace(database, {project: 'watch_club', name: 'fix'});

  const [desks, tasks] = await Promise.all(
    [desk.name, task?.name ?? ''].map(async name => {
      const found = await findWorkspacePreviews(database, name);
      const byToken = await findWorkspaceByPreviewToken(database, found?.previewToken ?? '');
      return [found?.previews, byToken?.previews];
    }),
  );

  expect(desks).toEqual([[], []]);
  expect(tasks).toEqual([WATCH_CLUB.previews, WATCH_CLUB.previews]);
});

it('never starts from the prepared copy', async () => {
  await sql.query('UPDATE "Project" SET "preparedRunId" = $1', [RUN_ID]);
  const {desk} = await open();
  const task = await createWorkspace(database, {project: 'watch_club'});
  await start();

  const starting = [desk.id, task?.id ?? ''].map(id =>
    findStartingWorkspace(database, {id, version: 2}),
  );

  expect((await Promise.all(starting)).map(found => found?.preparedRunId)).toEqual([null, RUN_ID]);
});

it('starts in a small pod', async () => {
  await manager.start();
  const {desk} = await open();

  await expect.poll(() => cluster.pods.has(`ws-${desk.id}`)).toBe(true);
  const spec = cluster.pods.get(`ws-${desk.id}`)?.spec;
  expect(spec?.resources.limits).toEqual({memory: '1Gi'});
  expect(spec?.containers.map(({name}) => name)).toEqual(['workspace']);
});
