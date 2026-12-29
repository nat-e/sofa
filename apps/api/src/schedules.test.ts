import {
  API_VERSION_HEADER,
  type CreateScheduleRequest,
  MIN_CLI_VERSION,
  type Schedule,
  ScheduleListResponseSchema,
  ScheduleSchema,
  type Workspace,
  WorkspaceNameSchema,
  WorkspaceSchema,
  type WorkspaceState,
} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {encryptionOptions, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {ADVISORY_LOCKS, Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, replaceProject} from './project-store.ts';
import {findSchedule, listSchedules, spawnScheduledWorkspace} from './schedule-store.ts';
import {findWorkspace, listPendingMessages} from './workspace-store.ts';

const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';

const MEDIA = projectConfig({
  name: 'media',
  setupCommand: 'make',
  repos: [
    {name: 'app', url: 'https://github.com/nat-e/app.git'},
    {name: 'docs', url: 'https://github.com/nat-e/docs.git', access: 'read'},
  ],
  services: [{name: 'db', image: 'postgres:18.3-trixie'}],
});
const LIFE = projectConfig({name: 'life'});
const STUCK: CreateScheduleRequest = {
  project: 'media',
  name: 'stuck-downloads',
  cron: '0 9 * * *',
  timeZone: 'Europe/Paris',
  prompt: 'Look for stuck downloads',
};

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await sql.query(`DELETE FROM pgboss.schedule WHERE name = 'schedule.trigger'`).catch(() => null);
  cluster = new FakeCluster();
  manager = createTestManager(database, cluster);
  await createProject(database, MEDIA);
  await createProject(database, LIFE);
  await manager.start();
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

/** Asks for an action on a schedule, and returns the schedule. */
async function requestSchedule(method: string, path: string, body?: unknown): Promise<Schedule> {
  const response = await request(method, `schedules/${path}`, body);
  expect(response.status).toBe(200);
  return ScheduleSchema.parse(await response.json());
}

async function create(fields: Partial<CreateScheduleRequest> = {}): Promise<Schedule> {
  const response = await request('POST', 'schedules', {...STUCK, ...fields});
  expect(response.status).toBe(201);
  return ScheduleSchema.parse(await response.json());
}

/** Runs a schedule like `sofa schedules run`, and returns the new workspace. */
async function run(scheduleId: string): Promise<Workspace> {
  const response = await request('POST', `schedules/${scheduleId}/run`);
  expect(response.status).toBe(201);
  return WorkspaceSchema.parse(await response.json());
}

async function read(id: string): Promise<Schedule> {
  return requestSchedule('GET', id);
}

async function errorOf(response: Response): Promise<{code: string; message: string}> {
  return (await response.json()).error;
}

/** Asks for the sync of all schedules that also runs each minute, without waiting for it. */
async function requestCronSync(): Promise<void> {
  await manager.queues.send('schedule.sync');
}

/** Returns the crons that pg-boss has, by the ID of their schedule. */
async function readCrons(): Promise<Record<string, string>> {
  const {rows} = await sql.query(
    `SELECT key, cron || ' ' || timezone AS cron FROM pgboss.schedule
     WHERE name = 'schedule.trigger'`,
  );
  return Object.fromEntries(rows.map(({key, cron}) => [key, cron]));
}

/** Triggers a schedule like its cron expression, and waits for the end of that. */
async function trigger(scheduleId: string): Promise<void> {
  const id = await manager.queues.send(
    'schedule.trigger',
    {scheduleId},
    {singletonKey: scheduleId, retryLimit: 0},
  );
  await expect
    .poll(async () => {
      const {rows} = await sql.query('SELECT state FROM pgboss.job WHERE id = $1', [id]);
      return rows[0]?.state;
    })
    .toBe('completed');
}

async function workspaceCount(): Promise<number | null> {
  return (await sql.query('SELECT FROM "Workspace"')).rowCount;
}

async function setState(id: string, state: WorkspaceState): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE id = $1', [id, state]);
}

describe('the routes of schedules', () => {
  it('create a schedule, which pg-boss then triggers', async () => {
    const response = await request('POST', 'schedules', {...STUCK, cron: ' 0  9 * * * '});

    expect(response.status).toBe(201);
    const schedule = ScheduleSchema.parse(await response.json());
    expect(schedule).toEqual({
      ...STUCK,
      id: expect.any(String),
      paused: false,
      lastRunAt: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(response.headers.get('location')).toBe(`/v1/schedules/${schedule.id}`);
    expect(await read(schedule.id)).toEqual(schedule);
    expect(await readCrons()).toEqual({[schedule.id]: '0 9 * * * Europe/Paris'});
    const {rows} = await sql.query(
      `SELECT data, options FROM pgboss.schedule WHERE name = 'schedule.trigger'`,
    );
    expect(rows).toEqual([
      {
        data: {scheduleId: schedule.id},
        options: expect.objectContaining({singletonKey: schedule.id, missed: 'skip'}),
      },
    ]);
  });

  it('list the schedules by project and name', async () => {
    const stuck = await create();
    const disks = await create({name: 'disks'});
    const taxes = await create({project: 'life', name: 'taxes'});
    const list = async (query = '') => {
      const response = await request('GET', `schedules${query}`);
      expect(response.status).toBe(200);
      return ScheduleListResponseSchema.parse(await response.json()).schedules;
    };

    expect(await list()).toEqual([taxes, disks, stuck]);
    expect(await list('?project=media')).toEqual([disks, stuck]);
    expect(await list('?project=missing')).toEqual([]);
    const invalid = await request('GET', 'schedules?project=foo%00bar');
    expect(invalid.status).toBe(400);
    expect(await errorOf(invalid)).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{path: 'project'}],
    });
  });

  it.each([
    {cron: '0 9 * *'},
    {cron: '0 0 30 2 *'},
    {cron: '@daily'},
    {timeZone: 'Mars/Olympus'},
    {name: 'Stuck'},
    {prompt: ''},
    {paused: true},
  ])('refuse %j', async fields => {
    const schedule = await create();

    const created = await request('POST', 'schedules', {...STUCK, name: 'other', ...fields});
    const updated = await request('PUT', `schedules/${schedule.id}`, fields);

    for (const response of [created, updated]) {
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: expect.arrayContaining([
          {path: Object.keys(fields)[0], message: expect.any(String)},
        ]),
      });
    }
    expect(await read(schedule.id)).toEqual(schedule);
  });

  it('refuse a cron expression that only pg-boss does not understand', async () => {
    const schedule = await create();
    vi.spyOn(manager.queues, 'previewSchedule').mockImplementation(() => {
      throw new Error('Unknown syntax');
    });

    const responses = [
      await request('POST', 'schedules', {...STUCK, name: 'other'}),
      await request('PUT', `schedules/${schedule.id}`, {timeZone: 'UTC'}),
    ];

    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{path: 'cron', message: 'Unknown syntax'}],
      });
    }
    expect(await listSchedules(database)).toEqual([schedule]);
  });

  it('refuse a name that the project has, and a project that is missing', async () => {
    await create();
    const other = await create({name: 'other'});
    // Another project can have it
    await create({project: 'life'});

    const taken = [
      await request('POST', 'schedules', STUCK),
      await request('PUT', `schedules/${other.id}`, {name: STUCK.name}),
    ];
    const missing = await request('POST', 'schedules', {...STUCK, project: 'missing'});

    for (const response of taken) {
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: 'SCHEDULE_ALREADY_EXISTS',
        message: 'Schedule stuck-downloads already exists',
      });
    }
    expect(missing.status).toBe(404);
  });

  it.each([UNKNOWN_ID, 'stuck-downloads', 'foo%00bar'])('answer 404 for %s', async id => {
    const responses = [
      await request('GET', `schedules/${id}`),
      await request('PUT', `schedules/${id}`, {name: 'later'}),
      await request('DELETE', `schedules/${id}`),
      await request('POST', `schedules/${id}/pause`),
      await request('POST', `schedules/${id}/resume`),
      await request('POST', `schedules/${id}/run`),
    ];

    for (const response of responses) {
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe('NOT_FOUND');
    }
  });

  it('change only the given fields', async () => {
    const schedule = await create();

    const updated = await requestSchedule('PUT', schedule.id, {cron: '30 8 * * 1-5'});

    expect(updated).toEqual({
      ...schedule,
      cron: '30 8 * * 1-5',
      updatedAt: expect.any(String),
    });
    expect(await readCrons()).toEqual({[schedule.id]: '30 8 * * 1-5 Europe/Paris'});
  });

  it('pause and resume a schedule, however often', async () => {
    const {id} = await create();

    for (let time = 0; time < 2; time++) {
      expect(await requestSchedule('POST', `${id}/pause`)).toMatchObject({paused: true});
      expect(await readCrons()).toEqual({});
    }
    // Does not end the pause
    await requestSchedule('PUT', id, {cron: '0 10 * * *'});
    expect(await readCrons()).toEqual({});

    for (let time = 0; time < 2; time++) {
      expect(await requestSchedule('POST', `${id}/resume`)).toMatchObject({paused: false});
      expect(await readCrons()).toEqual({[id]: '0 10 * * * Europe/Paris'});
    }
  });

  it('delete a schedule, but not the workspaces that it started', async () => {
    const schedule = await create();
    const {id} = await run(schedule.id);
    await setState(id, 'running');

    expect(await requestSchedule('DELETE', schedule.id)).toMatchObject({id: schedule.id});

    expect(await readCrons()).toEqual({});
    expect((await request('GET', `schedules/${schedule.id}`)).status).toBe(404);
    expect(await findWorkspace(database, id)).toMatchObject({state: 'running'});
  });

  it('forget the schedules of a project that is deleted', async () => {
    const taxes = await create({project: 'life'});
    const stuck = await create();
    await create({name: 'other'});

    expect((await request('DELETE', 'projects/media')).status).toBe(204);

    expect(await listSchedules(database)).toEqual([taxes]);
    expect(await readCrons()).toEqual({[taxes.id]: '0 9 * * * Europe/Paris'});
    expect(await findSchedule(database, stuck.id)).toBeNull();
  });
});

it('limits a caller to the schedules of a project', async () => {
  const {schedules} = manager;
  const stuck = await create();
  const taxes = await create({project: 'life', name: 'taxes'});
  const {rows} = await sql.query(`SELECT id FROM "Project" WHERE name = 'life'`);
  const scope = {projectId: String(rows[0].id)};

  expect(await listSchedules(database, scope)).toEqual([taxes]);
  expect(await listSchedules(database, {...scope, project: 'media'})).toEqual([]);
  expect(await findSchedule(database, stuck.id, scope)).toBeNull();
  expect(await schedules.update(stuck.id, {prompt: 'Else'}, scope)).toBeNull();
  expect(await schedules.pause(stuck.id, scope)).toBeNull();
  expect(await schedules.resume(stuck.id, scope)).toBeNull();
  expect(await schedules.runNow(stuck.id, scope)).toBeNull();
  expect(await schedules.remove(stuck.id, scope)).toBeNull();
  expect(await read(stuck.id)).toEqual(stuck);

  expect(await schedules.pause(taxes.id, scope)).toMatchObject({paused: true});
});

it('finds a schedule by its name only in the project of the scope, and by its ID first', async () => {
  const {schedules} = manager;
  const stuck = await create();
  const namedLikeId = await create({name: stuck.id});
  const other = await create({project: 'life'});
  const {rows} = await sql.query(`SELECT id FROM "Project" WHERE name = 'media'`);
  const scope = {projectId: String(rows[0].id)};

  expect(await findSchedule(database, STUCK.name)).toBeNull();
  expect(await schedules.pause(STUCK.name)).toBeNull();
  expect(await findSchedule(database, STUCK.name, scope)).toEqual(stuck);
  expect(await findSchedule(database, stuck.id, scope)).toEqual(stuck);
  expect(await findSchedule(database, 'a\0', scope)).toBeNull();

  expect(await schedules.remove(stuck.id, scope)).toEqual(stuck);
  expect(await findSchedule(database, stuck.id, scope)).toEqual(namedLikeId);
  expect(await read(other.id)).toEqual(other);
});

describe('the crons of pg-boss', () => {
  it('are repaired after changes that did not reach it', async () => {
    const kept = await create();
    const changed = await create({name: 'changed'});
    const paused = await create({name: 'paused'});
    await sql.query(`UPDATE "Schedule" SET "timeZone" = 'UTC' WHERE id = $1`, [changed.id]);
    await sql.query('UPDATE "Schedule" SET paused = true WHERE id = $1', [paused.id]);
    await manager.queues.schedule('schedule.trigger', '* * * * *', {}, {key: UNKNOWN_ID});
    await sql.query('DELETE FROM pgboss.schedule WHERE key = $1', [kept.id]);

    await requestCronSync();

    await expect.poll(readCrons).toEqual({
      [kept.id]: '0 9 * * * Europe/Paris',
      [changed.id]: '0 9 * * * UTC',
    });
  });

  it('are repaired when the API starts, and every minute', async () => {
    const {id} = await create();
    await manager.stop();
    await sql.query(`DELETE FROM pgboss.schedule WHERE name LIKE 'schedule.%'`);

    manager = createTestManager(database, cluster);
    await manager.start();

    expect(Object.keys(await readCrons())).toEqual([id]);
    const {rows} = await sql.query(`SELECT cron FROM pgboss.schedule WHERE name = 'schedule.sync'`);
    expect(rows).toEqual([{cron: '* * * * *'}]);
  });

  it('are read page by page', async () => {
    await sql.query(
      `INSERT INTO pgboss.schedule (name, key, cron, timezone)
       SELECT 'schedule.trigger', gen_random_uuid(), '0 9 * * *', 'UTC' FROM generate_series(1, 1100)`,
    );
    const {id} = await create();

    await requestCronSync();

    await expect.poll(async () => Object.keys(await readCrons())).toEqual([id]);
  });

  it('follow the last of many changes at the same time', async () => {
    const {id} = await create();

    await Promise.all(
      Array.from({length: 12}, (_, index) =>
        index % 3 === 2
          ? requestCronSync()
          : requestSchedule('POST', `${id}/${index % 3 === 0 ? 'pause' : 'resume'}`),
      ),
    );

    const {paused} = await read(id);
    expect(Object.keys(await readCrons())).toEqual(paused ? [] : [id]);
  });

  it('do not keep a change from being stored', async () => {
    // Longer than Postgres lets a statement wait
    const {id} = await create();
    await sql.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCKS.syncSchedules]);

    expect(await requestSchedule('POST', `${id}/pause`)).toMatchObject({paused: true});

    expect(Object.keys(await readCrons())).toEqual([id]);
    await sql.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCKS.syncSchedules]);
    await requestCronSync();
    await expect.poll(readCrons).toEqual({});
  });
});

describe('a run of a schedule', () => {
  it('starts a workspace of the user of the schedule, with its prompt as the first message', async () => {
    const schedule = await create();

    const response = await request('POST', `schedules/${schedule.id}/run`);

    expect(response.status).toBe(201);
    const workspace = WorkspaceSchema.parse(await response.json());
    expect(response.headers.get('location')).toBe(`/v1/workspaces/${workspace.name}`);
    expect(workspace).toMatchObject({
      user: {login: 'ada@example.com', name: 'Ada'},
      name: expect.stringMatching(/^stuck-downloads-[0-9a-f]{8}$/),
      project: 'media',
      state: 'queued',
      branches: [
        {repo: 'app', branch: `sofa/${workspace.name}`},
        {repo: 'docs', branch: 'main'},
      ],
    });
    const messages = await listPendingMessages(database, workspace.id);
    expect(messages.map(({text}) => text)).toEqual([STUCK.prompt]);
    expect((await read(schedule.id)).lastRunAt).toEqual(expect.any(String));
    await expect.poll(() => cluster.pods.has(`ws-${workspace.id}`)).toBe(true);
  });

  it.each([
    [`${'a'.repeat(20)}-${'b'.repeat(42)}`, 'a'.repeat(20)],
    ['c'.repeat(63), 'c'.repeat(21)],
  ])('has a short name whatever that of its schedule is: %s', async (scheduleName, start) => {
    const {id} = await create({project: 'life', name: scheduleName});

    const {name} = await run(id);

    expect(name).toMatch(new RegExp(`^${start}-[0-9a-f]{8}$`));
    expect(WorkspaceNameSchema.safeParse(name).success).toBe(true);
  });

  it('comes when pg-boss triggers its schedule', async () => {
    const {id} = await create();

    await trigger(id);

    expect(await workspaceCount()).toBe(1);
    await expect.poll(() => cluster.pods.size).toBe(1);
  });

  it.each(['queued', 'starting', 'running', 'sleeping', 'asleep', 'failed', 'archived'] as const)(
    'starts next to an earlier one that is %s',
    async state => {
      const {id} = await create();
      await setState((await run(id)).id, state);

      await trigger(id);
      await run(id);

      expect(await workspaceCount()).toBe(3);
    },
  );

  it('starts one workspace although the search for a slot cannot be requested', async () => {
    const {id} = await create();
    vi.spyOn(manager.queues, 'send').mockImplementation(async () => {
      throw new Error('No connection');
    });

    const workspace = await manager.schedules.runNow(id);

    expect(workspace).toMatchObject({state: 'queued'});
    expect(await workspaceCount()).toBe(1);
  });

  it('is not repeated when nobody can be told of its workspace', async () => {
    const {id} = await create();
    vi.spyOn(manager, 'requestSchedule').mockRejectedValue(new Error('No connection'));

    // Fails unless the job of pg-boss is completed
    await trigger(id);

    expect(await workspaceCount()).toBe(1);
  });

  it('starts nothing while its project is paused', async () => {
    const {id} = await create();
    await sql.query('UPDATE "Project" SET paused = true');

    await trigger(id);
    const response = await request('POST', `schedules/${id}/run`);

    expect(response.status).toBe(409);
    expect((await errorOf(response)).code).toBe('PROJECT_PAUSED');
    expect(await workspaceCount()).toBe(0);
    expect((await read(id)).lastRunAt).toBeNull();
  });

  it('only comes by hand while its schedule is paused, which stays so', async () => {
    const {id} = await create();
    await requestSchedule('POST', `${id}/pause`);

    await trigger(id);
    expect(await workspaceCount()).toBe(0);
    await run(id);

    expect(await workspaceCount()).toBe(1);
    expect(await read(id)).toMatchObject({paused: true});
  });

  it('starts nothing for a schedule that is gone', async () => {
    await trigger(UNKNOWN_ID);

    expect(await spawnScheduledWorkspace(database, UNKNOWN_ID, {trigger: 'user'})).toBeNull();
    expect(await workspaceCount()).toBe(0);
  });

  it('starts a workspace or not while its project is deleted, without a deadlock', async () => {
    for (let round = 0; round < 10; round++) {
      const {id} = await create({project: 'life', name: `round-${round}`});

      const [started, deleted] = await Promise.all([
        request('POST', `schedules/${id}/run`),
        request('DELETE', 'projects/life'),
      ]);

      expect([
        [201, 409],
        [404, 204],
      ]).toContainEqual([started.status, deleted.status]);
      await sql.query('DELETE FROM "Workspace"');
      await sql.query(`DELETE FROM "Project" WHERE name = 'life'`);
      await createProject(database, LIFE);
    }
  });

  it('has branches in the repos that the project has then', async () => {
    const {id} = await create();
    await replaceProject(database, {...MEDIA, repos: MEDIA.repos.slice(1)});

    expect((await run(id)).branches).toEqual([{repo: 'docs', branch: 'main'}]);
  });
});
