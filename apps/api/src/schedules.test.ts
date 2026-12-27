import {
  API_VERSION_HEADER,
  type CreateScheduleRequest,
  type JobResult,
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
import {
  containerStatus,
  createTestManager,
  FakeCluster,
  type TestManager,
} from '../test/fake-cluster.ts';
import {PUBLIC_KEY, projectConfig} from '../test/fixtures.ts';
import {ADVISORY_LOCKS, Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import type {ClusterPod} from './k8s.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, replaceProject} from './project-store.ts';
import {Reconciler} from './reconciler.ts';
import {findSchedule, listSchedules, spawnScheduledWorkspace} from './schedule-store.ts';
import type {TriggerPausedEvent} from './trigger-failures.ts';
import {authenticateWorkspace, findWorkspace} from './workspace-store.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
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

// Makes two jobs get the same random suffix
const random = vi.hoisted((): {suffixes: string[]} => ({suffixes: []}));
vi.mock('node:crypto', async importOriginal => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomBytes: (size: number) => {
      const suffix = size === 4 ? random.suffixes.shift() : undefined;
      return suffix === undefined ? crypto.randomBytes(size) : Buffer.from(suffix, 'hex');
    },
  };
});

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let reconciler: Reconciler;
let failedNames: string[];
let pauses: TriggerPausedEvent[];
let revoked: string[];

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await sql.query(`DELETE FROM pgboss.schedule WHERE name = 'schedule.trigger'`).catch(() => null);
  cluster = new FakeCluster();
  failedNames = [];
  pauses = [];
  revoked = [];
  random.suffixes = [];
  const listeners = {
    onWorkspaceFailed: ({workspaceName}: {workspaceName: string}) => {
      failedNames.push(workspaceName);
    },
    onTriggerPaused: async (event: TriggerPausedEvent) => {
      pauses.push(event);
      await manager.schedules.applyChanges([event.triggerId]);
    },
    onWorkspaceRevoked: (id: string) => {
      revoked.push(id);
    },
  };
  manager = createTestManager(database, cluster, listeners);
  reconciler = new Reconciler({
    ...listeners,
    database,
    cluster,
    onPrepareRevoked: () => undefined,
    onPrepareFailed: () => undefined,
    onSlotsFreed: () => manager.requestSchedule(),
    intervalMs: 30_000,
    idleSleepMs: 30 * MINUTE,
    jobTimeoutMs: 2 * HOUR,
  });
  await createProject(database, MEDIA);
  await createProject(database, LIFE);
  await manager.start();
});

afterEach(async () => {
  await reconciler.stop();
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
    events: manager.events,
    podCommands: new PodCommandCoordinator(),
    version: 'dev',
  }).request(`/v1/${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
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

/** Starts a job of a schedule like `sofa schedules run`. */
async function run(scheduleId: string): Promise<Workspace> {
  const response = await request('POST', `schedules/${scheduleId}/run`);
  expect(response.status).toBe(201);
  return WorkspaceSchema.parse(await response.json());
}

function podToken(id: string): string | undefined {
  const env = cluster.pods.get(`ws-${id}`)?.spec.containers[0]?.env ?? [];
  return env.find(({name}) => name === 'SOFA_WORKSPACE_TOKEN')?.value;
}

/** Starts a job, and waits for its pod. Returns the ID of its workspace and the pod's token. */
async function startJob(scheduleId: string): Promise<{id: string; name: string; token: string}> {
  const {id, name} = await run(scheduleId);
  await expect.poll(() => podToken(id)).toBeDefined();
  return {id, name, token: podToken(id) ?? ''};
}

/** Starts a job whose pod says that it is ready. */
async function startRunningJob(scheduleId: string) {
  const job = await startJob(scheduleId);
  expect((await report(job.token)).status).toBe(200);
  return job;
}

/** Reports as the pod with this token. */
async function report(token: string, fields: Record<string, unknown> = {}): Promise<Response> {
  return createInternalApp({
    database,
    workspaces: manager,
    github: null,
    podCommands: new PodCommandCoordinator(),
  }).request('/internal/report', {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body: JSON.stringify({ready: true, agentState: 'working', ...fields}),
  });
}

function finish(token: string, jobResult: JobResult): Promise<Response> {
  return report(token, {agentState: jobResult.status === 'failed' ? 'error' : 'done', jobResult});
}

const FAILURE: JobResult = {status: 'failed', reason: 'Pi failed (exit code 1)'};

async function read(id: string): Promise<Schedule> {
  return requestSchedule('GET', id);
}

async function errorOf(response: Response): Promise<{code: string; message: string}> {
  return (await response.json()).error;
}

async function readRow(id: string): Promise<Record<string, unknown>> {
  return (await sql.query('SELECT * FROM "Workspace" WHERE id = $1', [id])).rows[0];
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

async function jobCount(): Promise<number | null> {
  return (await sql.query(`SELECT FROM "Workspace" WHERE kind = 'job'`)).rowCount;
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
      failuresInARow: 0,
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
    await sql.query('UPDATE "Schedule" SET "failuresInARow" = 2');

    for (let time = 0; time < 2; time++) {
      expect(await requestSchedule('POST', `${id}/pause`)).toMatchObject({
        paused: true,
        failuresInARow: 2,
      });
      expect(await readCrons()).toEqual({});
    }
    // Does not end the pause
    await requestSchedule('PUT', id, {cron: '0 10 * * *'});
    expect(await readCrons()).toEqual({});

    for (let time = 0; time < 2; time++) {
      expect(await requestSchedule('POST', `${id}/resume`)).toMatchObject({
        paused: false,
        failuresInARow: 0,
      });
      expect(await readCrons()).toEqual({[id]: '0 10 * * * Europe/Paris'});
    }
  });

  it('delete a schedule, but not its job that runs', async () => {
    const schedule = await create();
    const job = await startRunningJob(schedule.id);

    expect(await requestSchedule('DELETE', schedule.id)).toMatchObject({id: schedule.id});

    expect(await readCrons()).toEqual({});
    expect((await request('GET', `schedules/${schedule.id}`)).status).toBe(404);
    expect(await findWorkspace(database, job.id)).toMatchObject({
      state: 'running',
      scheduleId: null,
    });
    expect((await finish(job.token, FAILURE)).status).toBe(200);
    expect(pauses).toEqual([]);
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
  expect(await schedules.create({...STUCK, name: 'other'}, scope)).toBeNull();
  expect(await schedules.update(stuck.id, {prompt: 'Else'}, scope)).toBeNull();
  expect(await schedules.pause(stuck.id, scope)).toBeNull();
  expect(await schedules.resume(stuck.id, scope)).toBeNull();
  expect(await schedules.runNow(stuck.id, scope)).toBeNull();
  expect(await schedules.remove(stuck.id, scope)).toBeNull();
  expect(await read(stuck.id)).toEqual(stuck);

  expect(await schedules.create({...STUCK, project: 'life'}, scope)).toMatchObject({
    name: STUCK.name,
  });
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

describe('a job', () => {
  it('runs the prompt on a branch of its own, in a pod that runs once', async () => {
    const schedule = await create();

    const response = await request('POST', `schedules/${schedule.id}/run`);

    expect(response.status).toBe(201);
    const workspace = WorkspaceSchema.parse(await response.json());
    expect(response.headers.get('location')).toBe(`/v1/workspaces/${workspace.name}`);
    expect(workspace).toMatchObject({
      name: expect.stringMatching(/^stuck-downloads-[0-9a-f]{8}$/),
      project: 'media',
      kind: 'job',
      state: 'queued',
      prompt: STUCK.prompt,
      scheduleId: schedule.id,
      endedAt: null,
      branches: [
        {repo: 'app', branch: `sofa/${workspace.name}`},
        {repo: 'docs', branch: 'main'},
      ],
    });
    expect((await read(schedule.id)).lastRunAt).toEqual(expect.any(String));

    await expect.poll(() => cluster.pods.has(`ws-${workspace.id}`)).toBe(true);
    expect(cluster.pods.get(`ws-${workspace.id}`)?.spec).toMatchObject({
      restartPolicy: 'Never',
      activeDeadlineSeconds: 7_200,
    });
  });

  it('has a short name whatever that of its schedule is, and another one if it is taken', async () => {
    const {id} = await create({project: 'life', name: `${'a'.repeat(20)}-${'b'.repeat(42)}`});
    random.suffixes = ['00000001', '00000001', '00000001', '00000002'];

    const first = await run(id);
    await setState(first.id, 'archived');
    const second = await run(id);

    expect([first.name, second.name]).toEqual([
      `${'a'.repeat(20)}-00000001`,
      `${'a'.repeat(20)}-00000002`,
    ]);
    const long = await create({project: 'life', name: 'c'.repeat(63)});
    const {name} = await run(long.id);
    expect(name).toHaveLength(30);
    expect(WorkspaceNameSchema.safeParse(name).success).toBe(true);
  });

  it('starts when pg-boss triggers its schedule', async () => {
    const {id} = await create();

    await trigger(id);

    expect(await jobCount()).toBe(1);
    await expect.poll(() => cluster.pods.size).toBe(1);
  });

  it.each(['queued', 'starting', 'running', 'sleeping'] as const)(
    'does not start next to one that is %s',
    async state => {
      const {id} = await create();
      const workspace = await run(id);
      await setState(workspace.id, state);

      await trigger(id);
      const response = await request('POST', `schedules/${id}/run`);

      expect(response.status).toBe(409);
      expect(await errorOf(response)).toMatchObject({
        code: 'SCHEDULE_ALREADY_RUNNING',
        message: expect.stringContaining(workspace.name),
      });
      expect(await jobCount()).toBe(1);
    },
  );

  it.each(['failed', 'archived'] as const)('starts after one that is %s', async state => {
    const {id} = await create();
    await setState((await run(id)).id, state);

    await trigger(id);

    expect(await jobCount()).toBe(2);
  });

  it('starts once, however many ask for it at the same time', async () => {
    const {id} = await create();

    const responses = await Promise.all(
      Array.from({length: 8}, () => request('POST', `schedules/${id}/run`)),
    );

    expect(responses.map(({status}) => status).sort()).toEqual([
      201,
      ...Array.from({length: 7}, () => 409),
    ]);
    expect(await jobCount()).toBe(1);
  });

  it('does not start while its project is paused', async () => {
    const {id} = await create();
    await sql.query('UPDATE "Project" SET paused = true');

    await trigger(id);
    const response = await request('POST', `schedules/${id}/run`);

    expect(response.status).toBe(409);
    expect((await errorOf(response)).code).toBe('PROJECT_PAUSED');
    expect(await jobCount()).toBe(0);
    expect((await read(id)).lastRunAt).toBeNull();
  });

  it('only starts by hand while its schedule is paused, which stays so', async () => {
    const {id} = await create();
    await requestSchedule('POST', `${id}/pause`);

    await trigger(id);
    expect(await jobCount()).toBe(0);
    const {token} = await startRunningJob(id);
    await sql.query('UPDATE "Schedule" SET "failuresInARow" = 5');
    await finish(token, {status: 'succeeded'});

    expect(await read(id)).toMatchObject({paused: true, failuresInARow: 0});
  });

  it('does not start for a schedule that is gone', async () => {
    await trigger(UNKNOWN_ID);

    expect(await spawnScheduledWorkspace(database, UNKNOWN_ID, {trigger: 'user'})).toBeNull();
    expect(await jobCount()).toBe(0);
  });

  it('starts or not while its project is deleted, without a deadlock', async () => {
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

  it('cannot be used like a workspace of the user', async () => {
    const {id} = await create();
    const {name, token} = await startJob(id);
    await report(token, {sshHostPublicKey: PUBLIC_KEY});

    const answers = [
      await request('POST', `workspaces/${name}/sleep`),
      await request('POST', `workspaces/${name}/messages`, {text: 'Hello'}),
      await request('GET', `workspaces/${name}/connect`),
      await request('POST', `workspaces/${name}/sync`),
      await request('POST', `workspaces/${name}/retry`),
    ];
    await finish(token, FAILURE);
    answers.push(await request('POST', `workspaces/${name}/retry`));

    expect(answers.map(({status}) => status)).toEqual([409, 409, 409, 409, 409, 409]);
    const errors = await Promise.all(answers.map(answer => errorOf(answer)));
    expect(errors.map(({code}) => code)).toEqual([
      'WORKSPACE_NOT_SLEEPABLE',
      'WORKSPACE_NOT_MESSAGEABLE',
      'WORKSPACE_NOT_ATTACHABLE',
      'WORKSPACE_NOT_SYNCABLE',
      'WORKSPACE_NOT_FAILED',
      'WORKSPACE_NOT_FAILED',
    ]);
    expect(errors.at(-1)?.message).toBe('Scheduled jobs cannot be retried; use sofa schedules run');
  });
});

describe('the result of a job', () => {
  it('archives one that succeeded, and deletes its pod and volume', async () => {
    const {id: scheduleId} = await create();
    const {id, token} = await startRunningJob(scheduleId);
    await sql.query('UPDATE "Schedule" SET "failuresInARow" = 2');

    const response = await finish(token, {status: 'succeeded'});

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ok: true});
    expect(await readRow(id)).toMatchObject({
      state: 'archived',
      agentState: 'done',
      waitingFor: null,
      failureReason: null,
      tokenHash: null,
      sshHostPublicKey: null,
      endedAt: expect.any(Date),
      version: 4,
    });
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 0, paused: false});
    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(0);
    expect(revoked).toEqual([id]);
    expect((await finish(token, {status: 'succeeded'})).status).toBe(401);
    // The next one can start
    await run(scheduleId);
  });

  it('fails one that failed, and keeps its volume', async () => {
    const {id: scheduleId} = await create();
    const {id, name, token} = await startRunningJob(scheduleId);

    expect((await finish(token, FAILURE)).status).toBe(200);

    expect(await readRow(id)).toMatchObject({
      state: 'failed',
      agentState: 'idle',
      failureReason: 'Pi failed (exit code 1)',
      tokenHash: null,
      endedAt: expect.any(Date),
      version: 4,
    });
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 1, paused: false});
    expect(cluster.pods.size).toBe(0);
    expect([...cluster.pvcs.keys()]).toEqual([`ws-${id}`]);
    expect(failedNames).toEqual([name]);
    expect(revoked).toContain(id);
    expect((await finish(token, FAILURE)).status).toBe(401);
    expect((await read(scheduleId)).failuresInARow).toBe(1);
  });

  it('counts although the pod was never ready', async () => {
    const {id: scheduleId} = await create();
    const {id, token} = await startJob(scheduleId);

    expect((await finish(token, {status: 'failed', reason: 'git failed'})).status).toBe(200);

    expect(await findWorkspace(database, id)).toMatchObject({state: 'failed'});
  });

  it('is not lost when another report changes the workspace meanwhile', async () => {
    const {id: scheduleId} = await create();
    for (let round = 0; round < 8; round++) {
      const {id, token} = await startJob(scheduleId);

      const [, finished] = await Promise.all([report(token), finish(token, {status: 'succeeded'})]);

      expect(finished.status).toBe(200);
      expect(await findWorkspace(database, id)).toMatchObject({state: 'archived'});
    }
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 0});
  });

  it('is not lost when its version is older than that of the workspace', async () => {
    const {id: scheduleId} = await create();
    const {id, token} = await startJob(scheduleId);
    const stale = await authenticateWorkspace(database, token);
    expect(stale).toMatchObject({state: 'starting', version: 2});
    await report(token);

    expect(stale && (await manager.finishJob(stale, FAILURE))).toBe(true);

    expect(await findWorkspace(database, id)).toMatchObject({state: 'failed'});
  });

  it.each(['task', 'desk'])('is refused from a %s', async kind => {
    const task = await manager.create({project: 'life', name: 'taxes'});
    const id = task?.id ?? '';
    await expect.poll(() => podToken(id)).toBeDefined();
    await sql.query('UPDATE "Workspace" SET kind = $1', [kind]);

    const response = await finish(podToken(id) ?? '', {status: 'succeeded'});

    expect(response.status).toBe(400);
    expect(await errorOf(response)).toMatchObject({details: [{path: 'jobResult'}]});
    expect(await findWorkspace(database, id)).toMatchObject({state: 'starting'});
  });

  it.each([
    [{status: 'succeeded'}, 'archived'],
    [FAILURE, 'failed'],
  ] as const)('is taken from a triage: %j', async (result, state) => {
    const triage = await manager.create({project: 'life', name: 'look'});
    const id = triage?.id ?? '';
    await expect.poll(() => podToken(id)).toBeDefined();
    await sql.query(`UPDATE "Workspace" SET kind = 'triage'`);

    expect((await finish(podToken(id) ?? '', result)).status).toBe(200);

    expect(await findWorkspace(database, id)).toMatchObject({state});
    expect(cluster.pods.has(`ws-${id}`)).toBe(false);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(state === 'failed');
  });

  it('counts at most once with a timeout at the same time', async () => {
    const {id: scheduleId} = await create();
    for (let round = 1; round <= 2; round++) {
      const {id, token} = await startRunningJob(scheduleId);
      cluster.changePod(`ws-${id}`, {createdAt: new Date(Date.now() - 3 * HOUR)});

      await Promise.all([finish(token, FAILURE), reconciler.reconcileOnce()]);

      expect(await read(scheduleId)).toMatchObject({failuresInARow: round});
      expect(failedNames).toHaveLength(round);
    }
  });

  it('does not deadlock with the deletion of the schedule', async () => {
    for (let round = 0; round < 10; round++) {
      const schedule = await create({name: `round-${round}`});
      const {id, token} = await startJob(schedule.id);

      const responses = await Promise.all([
        finish(token, FAILURE),
        request('DELETE', `schedules/${schedule.id}`),
      ]);

      expect(responses.map(({status}) => status)).toEqual([200, 200]);
      expect(await findWorkspace(database, id)).toMatchObject({state: 'failed', scheduleId: null});
    }
  });
});

describe('failures in a row', () => {
  const podFailures: Array<[string, Partial<ClusterPod>, string]> = [
    [
      'runs out of memory',
      {
        phase: 'Failed',
        containers: [
          containerStatus('workspace', {terminatedReason: 'OOMKilled', terminatedExitCode: 137}),
        ],
      },
      'Out of memory (container: workspace)',
    ],
    [
      'crashes',
      {
        phase: 'Failed',
        containers: [
          containerStatus('workspace', {terminatedReason: 'Error', terminatedExitCode: 1}),
        ],
      },
      'Workspace container exited (Error, exit code 1)',
    ],
    ['ends without a result', {phase: 'Succeeded'}, 'Pod exited unexpectedly'],
    [
      'is stopped by Kubernetes at the limit',
      {phase: 'Failed', reason: 'DeadlineExceeded', message: 'Pod was active too long'},
      'Job timed out after 2 hours',
    ],
    [
      'takes longer than the limit',
      {createdAt: new Date(Date.now() - 2 * HOUR - MINUTE)},
      'Job timed out after 2 hours',
    ],
  ];

  it.each(podFailures)('count a job that %s', async (_name, changes, failureReason) => {
    const {id: scheduleId} = await create();
    const {id} = await startRunningJob(scheduleId);
    cluster.changePod(`ws-${id}`, changes);

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({state: 'failed', failureReason});
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 1});
    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(1);
  });

  it('leave a job and a task alone that take less, or have no limit', async () => {
    const {id: scheduleId} = await create();
    const job = await startRunningJob(scheduleId);
    cluster.changePod(`ws-${job.id}`, {createdAt: new Date(Date.now() - 2 * HOUR + MINUTE)});
    const task = await manager.create({project: 'life', name: 'taxes'});
    const id = task?.id ?? '';
    await expect.poll(() => podToken(id)).toBeDefined();
    await report(podToken(id) ?? '');
    cluster.changePod(`ws-${id}`, {createdAt: new Date(Date.now() - 3 * HOUR)});

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, job.id)).toMatchObject({state: 'running'});
    expect(await findWorkspace(database, id)).toMatchObject({state: 'running'});
  });

  it('pause the schedule once at the third, whatever their cause, and keep the volumes', async () => {
    const schedule = await create();
    const reported = await startRunningJob(schedule.id);
    await finish(reported.token, FAILURE);
    const crashed = await startRunningJob(schedule.id);
    cluster.changePod(`ws-${crashed.id}`, podFailures[0]?.[1] ?? {});
    await reconciler.reconcileOnce();
    expect(pauses).toEqual([]);
    expect(await readCrons()).not.toEqual({});

    const late = await startRunningJob(schedule.id);
    cluster.changePod(`ws-${late.id}`, {phase: 'Failed', reason: 'DeadlineExceeded'});
    await reconciler.reconcileOnce();

    expect(await read(schedule.id)).toMatchObject({paused: true, failuresInARow: 3});
    expect(pauses).toEqual([
      {
        kind: 'schedule',
        triggerId: schedule.id,
        triggerName: 'stuck-downloads',
        projectName: 'media',
        failuresInARow: 3,
        lastFailureReason: 'Job timed out after 2 hours',
        occurredAt: expect.any(Date),
      },
    ]);
    expect(await readCrons()).toEqual({});
    expect(cluster.pvcs.size).toBe(3);

    // One more by hand does not announce it again
    await finish((await startRunningJob(schedule.id)).token, FAILURE);
    expect(await read(schedule.id)).toMatchObject({paused: true, failuresInARow: 4});
    expect(pauses).toHaveLength(1);

    await requestSchedule('POST', `${schedule.id}/resume`);
    expect(Object.keys(await readCrons())).toEqual([schedule.id]);
    await finish((await startRunningJob(schedule.id)).token, FAILURE);
    expect(await read(schedule.id)).toMatchObject({paused: false, failuresInARow: 1});
  });

  it('count a job that cannot start', async () => {
    const {id} = await create({project: 'life', prompt: '€'.repeat(30_000)});

    const workspace = await run(id);

    await expect
      .poll(async () => (await findWorkspace(database, workspace.id))?.state)
      .toBe('failed');
    expect(await read(id)).toMatchObject({failuresInARow: 1});
  });

  it('do not count a job that the user removed', async () => {
    const {id: scheduleId} = await create();
    const {id, name} = await startRunningJob(scheduleId);

    expect((await request('DELETE', `workspaces/${name}`)).status).toBe(200);

    expect(await readRow(id)).toMatchObject({state: 'archived', endedAt: expect.any(Date)});
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 0});
  });
});

describe('the end of a workspace', () => {
  it('keeps the time of its failure when it is removed later', async () => {
    const {id: scheduleId} = await create();
    const {id, name, token} = await startRunningJob(scheduleId);
    await finish(token, FAILURE);
    const {endedAt} = await readRow(id);

    await request('DELETE', `workspaces/${name}`);

    expect(await readRow(id)).toMatchObject({state: 'archived', endedAt});
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 1});
  });

  it('is forgotten when a task is tried again', async () => {
    const task = await manager.create({project: 'life', name: 'taxes'});
    await sql.query(`UPDATE "Workspace" SET state = 'failed', "endedAt" = now()`);

    const response = await request('POST', 'workspaces/taxes/retry');

    expect(await response.json()).toMatchObject({id: task?.id, endedAt: null});
  });
});

describe('the volume of a failed job', () => {
  /** Makes a job fail, and returns its ID. */
  async function failLongAgo(scheduleId: string, milliseconds: number): Promise<string> {
    const {id, token} = await startRunningJob(scheduleId);
    await finish(token, FAILURE);
    await sql.query('UPDATE "Workspace" SET "endedAt" = $2 WHERE id = $1', [
      id,
      new Date(Date.now() - milliseconds),
    ]);
    return id;
  }

  it('is deleted after 7 days, in one pass', async () => {
    const {id: scheduleId} = await create();
    const old = await failLongAgo(scheduleId, 7 * DAY);
    const recent = await failLongAgo(scheduleId, 7 * DAY - MINUTE);
    const before = await readRow(old);

    await reconciler.reconcileOnce();

    expect(await readRow(old)).toMatchObject({
      state: 'archived',
      version: Number(before.version) + 1,
      endedAt: before.endedAt,
    });
    expect(await findWorkspace(database, recent)).toMatchObject({state: 'failed'});
    expect([...cluster.pvcs.keys()]).toEqual([`ws-${recent}`]);
    expect(cluster.deletions.at(-1)).toEqual({
      method: 'deletePvc',
      name: `ws-${old}`,
      uid: expect.any(String),
    });
    expect(await read(scheduleId)).toMatchObject({failuresInARow: 2});
  });

  it('stays if the workspace is a task', async () => {
    const task = await manager.create({project: 'life', name: 'taxes'});
    const id = task?.id ?? '';
    await expect.poll(() => cluster.pvcs.has(`ws-${id}`)).toBe(true);
    await sql.query(
      `UPDATE "Workspace" SET state = 'failed', "endedAt" = now() - interval '30 days'`,
    );

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({state: 'failed'});
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  });
});

it('does not put a job to sleep that seems idle', async () => {
  const {id: scheduleId} = await create();
  const {id, token} = await startRunningJob(scheduleId);
  await report(token, {agentState: 'idle'});
  await sql.query(`UPDATE "Workspace" SET "lastActiveAt" = now() - interval '1 hour'`);

  await reconciler.reconcileOnce();

  expect(await findWorkspace(database, id)).toMatchObject({state: 'running'});
});

it('keeps the branches of the repos that the project has when the job starts', async () => {
  const {id} = await create();
  await replaceProject(database, {...MEDIA, repos: MEDIA.repos.slice(1)});

  expect((await run(id)).branches).toEqual([{repo: 'docs', branch: 'main'}]);
});
