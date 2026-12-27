import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Resources,
  type WorkspaceMessage,
  WorkspaceMessageListResponseSchema,
  WorkspaceMessageSchema,
  WorkspaceSchema,
  type WorkspaceState,
} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {PUBLIC_KEY, projectConfig} from '../test/fixtures.ts';
import {ADVISORY_LOCKS, Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {Reconciler} from './reconciler.ts';
import {findWorkspace, sleepIfIdle, type WorkspaceWakeLimitEvent} from './workspace-store.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const IDLE_SLEEP_MS = 30 * MINUTE;
const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let reconciler: Reconciler;
let podCommands: PodCommandCoordinator;
let revoked: string[];
let sleepActivityCount: number;
let onSleepActivity: () => void;
let wakeLimits: WorkspaceWakeLimitEvent[];

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  cluster.stopsSlowly = true;
  podCommands = new PodCommandCoordinator();
  revoked = [];
  sleepActivityCount = 0;
  onSleepActivity = () => undefined;
  wakeLimits = [];
  const onWorkspaceRevoked = (id: string) => {
    revoked.push(id);
  };
  manager = createTestManager(database, cluster, {
    onWorkspaceRevoked,
    onSleepActivity() {
      sleepActivityCount++;
      onSleepActivity();
    },
    onWorkspaceWakeLimit(event) {
      wakeLimits.push(event);
      throw new Error('Not announced');
    },
  });
  reconciler = new Reconciler({
    database,
    cluster,
    onWorkspaceFailed: () => undefined,
    onTriggerPaused: () => undefined,
    onWorkspaceRevoked,
    onPrepareRevoked: () => undefined,
    onPrepareFailed: () => undefined,
    onSlotsFreed: () => manager.requestSchedule(),
    intervalMs: 30 * SECOND,
    idleSleepMs: IDLE_SLEEP_MS,
    jobTimeoutMs: 120 * MINUTE,
  });
  await createProject(database, projectConfig({name: 'life'}));
  await createProject(database, projectConfig({name: 'watch_club'}));
  await manager.start();
});

afterEach(async () => {
  podCommands.close();
  await reconciler.stop();
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Asks the control plane, as the CLI, for an action on a workspace. */
async function post(path: string, body?: unknown): Promise<Response> {
  const app = createPrivateApp({
    database,
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    podCommands,
    version: 'dev',
  });
  return app.request(`/v1/workspaces/${path}`, {
    method: 'POST',
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
}

/** Sends a message to the workspace `taxes`, and returns it. */
async function send(text: string): Promise<WorkspaceMessage> {
  const response = await post('taxes/messages', {text});
  expect(response.status).toBe(201);
  return WorkspaceMessageSchema.parse(await response.json());
}

/** Sends a request as the pod with this token. */
async function requestAsPod(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<Response> {
  return createInternalApp({
    database,
    workspaces: manager,
    github: null,
    podCommands,
  }).request(`/internal/${path}`, {
    method,
    headers: {authorization: `Bearer ${token}`},
    body: JSON.stringify(body),
  });
}

function report(token: string, fields: Record<string, unknown> = {}): Promise<Response> {
  return requestAsPod(token, 'POST', 'report', {ready: true, agentState: 'idle', ...fields});
}

/** Returns the texts of the messages that wait for the pod with this token. */
async function pendingTexts(token: string): Promise<string[]> {
  const response = await requestAsPod(token, 'GET', 'messages');
  expect(response.status).toBe(200);
  const {messages} = WorkspaceMessageListResponseSchema.parse(await response.json());
  return messages.map(({text}) => text);
}

function acknowledge(token: string, messageId: string): Promise<Response> {
  return requestAsPod(token, 'POST', `messages/${messageId}/ack`);
}

async function errorCode(response: Response): Promise<unknown> {
  return (await response.json()).error.code;
}

function podToken(id: string): string | undefined {
  const env = cluster.pods.get(`ws-${id}`)?.spec.containers[0]?.env ?? [];
  return env.find(({name}) => name === 'SOFA_WORKSPACE_TOKEN')?.value;
}

/** Waits until a workspace has a pod, makes the pod ready, and returns its token. */
async function becomeReady(id: string): Promise<string> {
  await expect.poll(() => podToken(id)).toBeDefined();
  const token = podToken(id) ?? '';
  expect((await report(token, {sshHostPublicKey: PUBLIC_KEY})).status).toBe(200);
  return token;
}

/** Creates a workspace that runs, and returns its ID and token. */
async function run(name = 'taxes', project = 'life'): Promise<{id: string; token: string}> {
  const id = (await manager.create({project, name}))?.id ?? '';
  return {id, token: await becomeReady(id)};
}

async function stateOf(name = 'taxes'): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

/** Returns the columns of the workspace `taxes`, those that the API does not show included. */
async function readRow(): Promise<Record<string, unknown>> {
  return (await sql.query(`SELECT * FROM "Workspace" WHERE name = 'taxes'`)).rows[0];
}

async function setState(state: string): Promise<void> {
  await sql.query(`UPDATE "Workspace" SET state = $1 WHERE name = 'taxes'`, [state]);
}

/** Makes workspaces look like nobody used or changed them for an hour. */
async function age(): Promise<void> {
  await sql.query(
    `UPDATE "Workspace" SET "lastActiveAt" = now() - interval '1 hour',
       "updatedAt" = now() - interval '1 hour'`,
  );
}

/** Lets the pod of a workspace finish to stop, longer ago than a pass waits for. */
async function finishStopping(id: string): Promise<void> {
  cluster.losePod(`ws-${id}`);
  await sql.query(`UPDATE "Workspace" SET "updatedAt" = now() - interval '3 s' WHERE id = $1`, [
    id,
  ]);
}

/** Runs `change` while another transaction, which holds a workspace, commits `statement`. */
async function whileLocked<Result>(
  statement: string,
  change: () => Promise<Result>,
): Promise<Result> {
  await sql.query('BEGIN');
  await sql.query(statement);
  const result = change();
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
  return result;
}

async function pauseProjects(): Promise<void> {
  await sql.query('UPDATE "Project" SET paused = true');
}

describe('POST /v1/workspaces/:idOrName/sleep', () => {
  it('revokes the token, and stops the pod gracefully but keeps the volume', async () => {
    const {id, token} = await run();
    await report(token, {agentState: 'waiting', waitingFor: 'Which year?'});

    const response = await post('taxes/sleep');

    expect(response.status).toBe(200);
    expect(WorkspaceSchema.parse(await response.json())).toMatchObject({id, state: 'sleeping'});
    expect(await readRow()).toMatchObject({
      state: 'sleeping',
      agentState: 'idle',
      waitingFor: null,
      wakeRequested: false,
      tokenHash: null,
      sshHostPublicKey: null,
      version: 4,
    });
    expect((await report(token)).status).toBe(401);
    expect(revoked).toEqual([id]);
    expect(cluster.deletions).toEqual([{method: 'deletePod', name: `ws-${id}`, uid: undefined}]);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
    expect(sleepActivityCount).toBe(1);
  });

  it('can be repeated, even at the same time', async () => {
    const {id} = await run();

    const responses = await Promise.all(Array.from({length: 4}, () => post('taxes/sleep')));

    expect(responses.map(({status}) => status)).toEqual([200, 200, 200, 200]);
    expect(await readRow()).toMatchObject({state: 'sleeping', version: 4});
    expect(cluster.deletions).toHaveLength(1);
    expect(revoked).toEqual([id]);

    await setState('asleep');
    const response = await post('taxes/sleep');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({state: 'asleep'});
  });

  it.each(['queued', 'proposed', 'starting', 'failed', 'archived'])(
    'refuses a workspace that is %s',
    async state => {
      await run();
      await setState(state);

      const response = await post('taxes/sleep');

      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe('WORKSPACE_NOT_SLEEPABLE');
      expect(await stateOf()).toBe(state);
      expect(cluster.deletions).toEqual([]);
    },
  );

  it('leaves the pod to the next pass when Kubernetes does not answer', async () => {
    const {id} = await run();
    const {uid} = (await cluster.getPod(`ws-${id}`)) ?? {};
    cluster.before = method => {
      if (method === 'deletePod') {
        cluster.before = () => undefined;
        throw new Error('No answer');
      }
    };

    expect((await post('taxes/sleep')).status).toBe(200);
    expect((await cluster.getPod(`ws-${id}`))?.deletionTimestamp).toBeNull();
    await reconciler.reconcileOnce();

    expect(cluster.deletions.at(-1)).toEqual({method: 'deletePod', name: `ws-${id}`, uid});
    expect((await cluster.getPod(`ws-${id}`))?.deletionTimestamp).not.toBeNull();
    expect(await stateOf()).toBe('sleeping');
  });
});

describe('an idle workspace', () => {
  it.each(['idle', 'done'])('falls asleep when Pi is %s', async agentState => {
    const {id, token} = await run();
    await report(token, {agentState});
    await age();
    const {uid} = (await cluster.getPod(`ws-${id}`)) ?? {};

    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({
      state: 'sleeping',
      agentState: 'idle',
      tokenHash: null,
      sshHostPublicKey: null,
    });
    expect(revoked).toEqual([id]);
    expect(cluster.deletions).toEqual([{method: 'deletePod', name: `ws-${id}`, uid}]);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  });

  it.each(['waiting', 'error', 'working', 'background'])(
    'stays awake when Pi is %s',
    async agentState => {
      const {token} = await run();
      await report(token, {agentState});
      await age();

      await reconciler.reconcileOnce();

      expect(await stateOf()).toBe('running');
      expect(cluster.deletions).toEqual([]);
    },
  );

  it.each([
    [29, 'running'],
    [31, 'sleeping'],
  ])('that was active %i minutes ago is %s', async (minutes, state) => {
    await run();
    await sql.query(`UPDATE "Workspace" SET "lastActiveAt" = now() - make_interval(mins => $1)`, [
      minutes,
    ]);

    await reconciler.reconcileOnce();

    expect(await stateOf()).toBe(state);
  });

  it('stays awake while a message waits', async () => {
    const {token} = await run();
    const {id} = await send('Do it');
    await age();

    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('running');

    await acknowledge(token, id);
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('sleeping');
  });

  it('stays awake while the Mac runs its build, but not while one waits or once it ended', async () => {
    const {id} = await run();
    const other = await run('other');
    await age();
    const {rows} = await sql.query(
      `INSERT INTO "Build" (id, "projectId", "workspaceId", platform, cpu, repo, command,
         "outputGlob", state, "lastUsedAt", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), "projectId", id, 'ios', 'arm64', 'app', 'make', '*.app',
         CASE WHEN id = $1 THEN 'running' ELSE 'queued' END, now(), now(), now()
       FROM "Workspace" WHERE id IN ($1, $2) RETURNING id, "workspaceId"`,
      [id, other.id],
    );
    expect(rows).toHaveLength(2);

    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('running');
    expect(await stateOf('other')).toBe('sleeping');

    await sql.query(`UPDATE "Build" SET state = 'failed'`);
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('sleeping');
  });

  it.each([
    ['a key press', `UPDATE "Workspace" SET "lastActiveAt" = now()`],
    ['work', `UPDATE "Workspace" SET "agentState" = 'working'`],
    ['a sleep', `UPDATE "Workspace" SET state = 'sleeping'`],
    [
      'a message',
      `WITH locked AS (SELECT id FROM "Workspace" FOR UPDATE)
       INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
       SELECT gen_random_uuid(), id, 'Do it', now() FROM locked`,
    ],
  ])('is not put to sleep when %s comes first', async (_name, statement) => {
    const {id} = await run();
    await age();

    const hasSlept = await whileLocked(statement, () =>
      sleepIfIdle(database, id, new Date(Date.now() - IDLE_SLEEP_MS)),
    );

    expect(hasSlept).toBe(false);
  });
});

describe('a pod that a sleep overtakes', () => {
  const fallAsleep = `UPDATE "Workspace" SET state = 'sleeping', "tokenHash" = NULL`;

  it('can no longer report', async () => {
    const {token} = await run();

    const response = await whileLocked(fallAsleep, () => report(token, {agentState: 'working'}));

    expect(response.status).toBe(401);
    expect(await readRow()).toMatchObject({state: 'sleeping', agentState: 'idle'});
  });

  it('can no longer acknowledge a message, which is then delivered again', async () => {
    const {token} = await run();
    const {id} = await send('Do it');

    const response = await whileLocked(fallAsleep, () => acknowledge(token, id));

    expect(response.status).toBe(401);
    const {rows} = await sql.query('SELECT "deliveredAt" FROM "Message"');
    expect(rows).toEqual([{deliveredAt: null}]);
  });
});

describe('a sleeping workspace', () => {
  it('is asleep once its pod is gone, which frees its slot', async () => {
    const running = await Promise.all(
      ['l1', 'l2', 'l3', 'l4'].map(name => run(name, 'watch_club')),
    );
    await manager.create({project: 'watch_club', name: 'l5'});
    const id = running[0]?.id ?? '';
    await post('l1/sleep');
    await sql.query(`UPDATE "Workspace" SET "updatedAt" = now() - interval '1 minute'`);

    // Its pod still stops
    await reconciler.reconcileOnce();
    expect(await stateOf('l1')).toBe('sleeping');
    expect(await stateOf('l5')).toBe('queued');
    expect(cluster.deletions).toHaveLength(1);

    await finishStopping(id);
    await reconciler.reconcileOnce();

    expect(await stateOf('l1')).toBe('asleep');
    await expect.poll(() => stateOf('l5')).toBe('starting');
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  });

  it('stays so for 2 seconds after a change, as the pods may have been listed before', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    cluster.losePod(`ws-${id}`);

    await reconciler.reconcileOnce();

    expect(await stateOf()).toBe('sleeping');
  });

  it('is never failed, however its pod ends', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await age();
    cluster.changePod(`ws-${id}`, {phase: 'Failed', reason: 'Error'});

    await reconciler.reconcileOnce();

    expect(await stateOf()).toBe('sleeping');
  });

  describe('ends its sleep within seconds', () => {
    let id: string;

    beforeEach(async () => {
      ({id} = await run());
      onSleepActivity = () => {
        reconciler.onSleepActivity();
      };
    });

    async function sleepAndStop(): Promise<void> {
      await post('taxes/sleep');
      cluster.losePod(`ws-${id}`);
    }

    it('if it began between two passes', async () => {
      reconciler.start();
      await expect.poll(() => cluster.calls).toContain('listPvcs');
      // The pass has ended once it no longer holds its lock
      await expect
        .poll(async () => {
          const {rowCount} = await sql.query(
            // Other databases of this Postgres can have the same lock
            `SELECT FROM pg_locks JOIN pg_database ON pg_database.oid = pg_locks.database
             WHERE locktype = 'advisory' AND objid = $1 AND datname = current_database()`,
            [ADVISORY_LOCKS.reconcile],
          );
          return rowCount;
        })
        .toBe(0);

      await sleepAndStop();

      await expect.poll(() => stateOf(), {timeout: 10 * SECOND}).toBe('asleep');
    });

    it('if it began during a pass that had already read the workspaces', async () => {
      const crashed = await run('crashed');
      cluster.changePod(`ws-${crashed.id}`, {phase: 'Failed'});
      const reached = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      cluster.before = async method => {
        if (method === 'deletePod') {
          cluster.before = () => undefined;
          reached.resolve();
          await finished.promise;
        }
      };
      reconciler.start();
      await reached.promise;

      await sleepAndStop();
      finished.resolve();

      await expect.poll(() => stateOf(), {timeout: 10 * SECOND}).toBe('asleep');
    });

    it('if Kubernetes does not answer the next pass', async () => {
      await sleepAndStop();
      cluster.before = method => {
        if (method === 'listPods') {
          cluster.before = () => undefined;
          throw new Error('No answer');
        }
      };
      reconciler.start();

      await expect.poll(() => stateOf(), {timeout: 10 * SECOND}).toBe('asleep');
    });
  });
});

describe('POST /v1/workspaces/:idOrName/wake', () => {
  it('starts a workspace that is asleep again, on its volume', async () => {
    const {id, token} = await run();
    const pvc = cluster.pvcs.get(`ws-${id}`);
    await post('taxes/sleep');
    await finishStopping(id);
    await reconciler.reconcileOnce();
    await age();

    const response = await post('taxes/wake');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({state: 'queued'});
    const newToken = await becomeReady(id);
    expect(newToken).not.toBe(token);
    expect(await stateOf()).toBe('running');
    expect(cluster.pvcs.get(`ws-${id}`)).toBe(pvc);
    // Its activity counts from the wake, so it does not fall asleep again
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('running');
  });

  it('gives the workspace the new CPU and memory of its project, but not the new storage', async () => {
    const {id} = await run();
    const pvc = cluster.pvcs.get(`ws-${id}`);
    await post('taxes/sleep');
    await finishStopping(id);
    await reconciler.reconcileOnce();
    const resources: Resources = {
      requests: {cpu: '1', memory: '4Gi'},
      limits: {cpu: '2', memory: '16Gi'},
      storage: '50Gi',
    };
    await manager.replaceProject(projectConfig({name: 'life', resources}));

    await post('taxes/wake');
    await becomeReady(id);

    const {requests, limits} = resources;
    expect(cluster.pods.get(`ws-${id}`)?.spec.resources).toEqual({requests, limits});
    expect(cluster.pvcs.get(`ws-${id}`)).toBe(pvc);
  });

  it('makes a sleeping workspace start once its pod is gone', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await age();
    const {lastActiveAt} = await readRow();

    const response = await post('taxes/wake');

    expect(await response.json()).toMatchObject({state: 'sleeping'});
    expect(sleepActivityCount).toBe(2);
    expect(await readRow()).toMatchObject({wakeRequested: true, version: 4, lastActiveAt});

    await finishStopping(id);
    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({wakeRequested: false});
    await becomeReady(id);
    expect(await stateOf()).toBe('running');
    expect(await readRow()).toMatchObject({version: 7});
  });

  it('does not delay the end of the sleep when it is repeated', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await post('taxes/wake');
    await finishStopping(id);
    const before = await readRow();

    await post('taxes/wake');
    await send('Do it');

    expect(await readRow()).toEqual(before);
    await reconciler.reconcileOnce();
    expect(await stateOf()).not.toBe('sleeping');
  });

  it.each(['queued', 'starting', 'running'])('leaves one that is %s as it is', async state => {
    await run();
    await setState(state);
    const before = await readRow();

    const response = await post('taxes/wake');

    expect(response.status).toBe(200);
    expect((await readRow()).version).toBeGreaterThanOrEqual(Number(before.version));
    expect((await readRow()).wakeRequested).toBe(false);
  });

  it.each([
    ['proposed', 'wake', 'WORKSPACE_NOT_WAKEABLE'],
    ['failed', 'wake', 'WORKSPACE_NOT_WAKEABLE'],
    ['archived', 'wake', 'WORKSPACE_NOT_WAKEABLE'],
    ['proposed', 'messages', 'WORKSPACE_NOT_MESSAGEABLE'],
    ['failed', 'messages', 'WORKSPACE_NOT_MESSAGEABLE'],
    ['archived', 'messages', 'WORKSPACE_NOT_MESSAGEABLE'],
  ])('refuses one that is %s, and so does /%s', async (state, path, code) => {
    await run();
    await setState(state);

    const response = await post(`taxes/${path}`, {text: 'Do it'});

    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe(code);
    expect((await sql.query('SELECT FROM "Message"')).rowCount).toBe(0);
  });
});

it('refuses to use a triage like a workspace of the user', async () => {
  const {id} = await run();
  await sql.query(`UPDATE "Workspace" SET kind = 'triage'`);
  const before = await readRow();

  const answers = [
    await post('taxes/sleep'),
    await post('taxes/messages', {text: 'Do it'}),
    await post('taxes/sync'),
    await post('taxes/retry'),
  ];
  await expect(manager.connect(id)).rejects.toMatchObject({
    code: 'WORKSPACE_NOT_ATTACHABLE',
    message: 'Workspace taxes is a triage, which nobody can attach to',
  });
  expect(await readRow()).toEqual(before);
  await setState('failed');
  answers.push(await post('taxes/retry'));

  expect(answers.map(({status}) => status)).toEqual([409, 409, 409, 409, 409]);
  const errors = await Promise.all(answers.map(async answer => (await answer.json()).error));
  expect(errors).toEqual([
    {
      code: 'WORKSPACE_NOT_SLEEPABLE',
      message: 'Workspace taxes is a triage, which cannot sleep',
    },
    {
      code: 'WORKSPACE_NOT_MESSAGEABLE',
      message: 'Workspace taxes is a triage, which cannot get messages',
    },
    {code: 'WORKSPACE_NOT_SYNCABLE', message: 'Workspace taxes is a triage, which cannot sync'},
    {
      code: 'WORKSPACE_NOT_FAILED',
      message: 'Workspace taxes is a triage, which cannot be retried',
    },
    {
      code: 'WORKSPACE_NOT_FAILED',
      message: 'Workspace taxes is a triage, which cannot be retried',
    },
  ]);
  expect((await sql.query('SELECT FROM "Message"')).rowCount).toBe(0);
});

describe('while its project is paused', () => {
  it('a workspace does not wake', async () => {
    await run();
    await pauseProjects();

    for (const state of ['asleep', 'sleeping']) {
      await setState(state);
      for (const path of ['wake', 'messages']) {
        const response = await post(`taxes/${path}`, {text: 'Do it'});
        expect(response.status).toBe(409);
        expect(await errorCode(response)).toBe('PROJECT_PAUSED');
      }
      expect(await readRow()).toMatchObject({state, wakeRequested: false});
    }
    expect((await sql.query('SELECT FROM "Message"')).rowCount).toBe(0);
  });

  it('a workspace that had to wake falls asleep', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await post('taxes/wake');
    await pauseProjects();

    await finishStopping(id);
    await reconciler.reconcileOnce();

    expect(await readRow()).toMatchObject({state: 'asleep', wakeRequested: false});
  });

  it('a running workspace still gets messages', async () => {
    const {token} = await run();
    await pauseProjects();

    await send('Do it');

    expect(await pendingTexts(token)).toEqual(['Do it']);
  });
});

describe('messages', () => {
  it('keep a running workspace awake, and come in order', async () => {
    const {id, token} = await run();
    await age();

    const message = await send(' first\n');
    await send('/second');

    expect(message).toEqual({
      id: expect.any(String),
      workspaceId: id,
      text: 'first',
      deliveredAt: null,
      createdAt: expect.any(String),
    });
    expect(await pendingTexts(token)).toEqual(['first', '/second']);
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('running');
  });

  it('that arrive during the sleep wait for the next pod', async () => {
    const {id} = await run();
    await post('taxes/sleep');

    await send('first');
    expect(await readRow()).toMatchObject({state: 'sleeping', wakeRequested: true});
    await send('second');
    await finishStopping(id);
    await reconciler.reconcileOnce();

    expect(await pendingTexts(await becomeReady(id))).toEqual(['first', 'second']);
  });

  it('wake a workspace that is asleep', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await finishStopping(id);
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('asleep');

    await send('Do it');

    expect(await pendingTexts(await becomeReady(id))).toEqual(['Do it']);
  });

  it('are delivered once they are acknowledged, however often', async () => {
    const {token} = await run();
    const {id} = await send('Do it');
    const deliveredAt = async () => {
      const {rows} = await sql.query('SELECT "deliveredAt" FROM "Message"');
      return rows[0].deliveredAt;
    };

    const response = await acknowledge(token, id);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ok: true});
    expect(await pendingTexts(token)).toEqual([]);
    const first = await deliveredAt();
    expect(first).toBeInstanceOf(Date);
    expect((await acknowledge(token, id)).status).toBe(200);
    expect(await deliveredAt()).toEqual(first);
  });

  it('belong to one workspace', async () => {
    await run();
    const other = await run('other');
    const {id} = await send('Do it');

    expect(await pendingTexts(other.token)).toEqual([]);
    const response = await acknowledge(other.token, id);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('NOT_FOUND');
    const {rows} = await sql.query('SELECT "deliveredAt" FROM "Message"');
    expect(rows).toEqual([{deliveredAt: null}]);
  });

  it.each([UNKNOWN_ID, 'missing', 'foo%00bar'])('do not include %s', async messageId => {
    const {token} = await run();

    const response = await acknowledge(token, messageId);

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('NOT_FOUND');
  });

  it('need a token that works', async () => {
    const {token} = await run();
    const {id} = await send('Do it');
    await post('taxes/sleep');

    expect((await requestAsPod(token, 'GET', 'messages')).status).toBe(401);
    expect((await acknowledge(token, id)).status).toBe(401);
    expect((await acknowledge('wrong', 'missing')).status).toBe(401);
  });

  it.each([{}, {text: ' '}, {text: 'a\0'}, {text: 'a'.repeat(32_769)}, {text: 'a', to: 'b'}])(
    'are refused with 400 when they are %j',
    async body => {
      const response = await post('taxes/messages', body);

      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('VALIDATION_ERROR');
    },
  );

  it('are refused with 404 without a workspace', async () => {
    const response = await post('missing/messages', {text: 'Do it'});

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('NOT_FOUND');
  });
});

describe('events', () => {
  /** Sends a message to the workspace `taxes` as an event does. */
  function sendEvent(text = 'CI failed'): Promise<WorkspaceMessage | null> {
    return manager.sendMessage('taxes', text, {source: 'event'});
  }

  /** Makes the workspace `taxes` fall asleep as if nobody used it, and waits until its pod is gone. */
  async function fallAsleep(id: string): Promise<void> {
    await sql.query('UPDATE "Message" SET "deliveredAt" = now()');
    await age();
    expect(await sleepIfIdle(database, id, new Date())).toBe(true);
    await finishStopping(id);
    await reconciler.reconcileOnce();
    expect(await stateOf()).toBe('asleep');
  }

  /** Stores that events woke the workspace `taxes` this often, and whether one more told the user. */
  async function setAutoWakes(count: number, isLimited = false): Promise<void> {
    await sql.query(
      `UPDATE "Workspace" SET "autoWakesInARow" = $1,
         "autoWakeLimitedAt" = CASE WHEN $2 THEN now() END`,
      [count, isLimited],
    );
  }

  it('wake a workspace 5 times in a row, then leave it asleep and tell the user once', async () => {
    const {id} = await run();
    for (let count = 1; count <= 5; count++) {
      await fallAsleep(id);
      await sendEvent();
      await becomeReady(id);
      // Neither the event that arrives now nor the work of Pi matters
      await sendEvent();
      await report(podToken(id) ?? '', {agentState: 'working', activity: true});
      await report(podToken(id) ?? '');
      expect(await readRow()).toMatchObject({
        state: 'running',
        autoWakesInARow: count,
        autoWakeLimitedAt: null,
      });
    }
    await fallAsleep(id);
    expect(await readRow()).toMatchObject({autoWakesInARow: 5});
    const requestSchedule = vi.spyOn(manager, 'requestSchedule');
    const {version} = await readRow();

    expect(await sendEvent('sixth')).toMatchObject({text: 'sixth', deliveredAt: null});
    const limited = await readRow();
    await sendEvent('seventh');

    expect(limited).toMatchObject({
      state: 'asleep',
      autoWakesInARow: 5,
      autoWakeLimitedAt: expect.any(Date),
      wakeRequested: false,
      version,
    });
    expect(await readRow()).toEqual(limited);
    expect(requestSchedule).not.toHaveBeenCalled();
    expect(wakeLimits).toEqual([
      {
        workspaceId: id,
        workspaceName: 'taxes',
        projectName: 'life',
        occurredAt: limited.autoWakeLimitedAt,
      },
    ]);

    expect(await (await post('taxes/wake')).json()).toMatchObject({
      state: 'queued',
      autoWakesInARow: 0,
      autoWakeLimitedAt: null,
    });
    expect(await pendingTexts(await becomeReady(id))).toEqual(['sixth', 'seventh']);
  });

  it('count once during a sleep, whose end they do not delay', async () => {
    await run();
    await post('taxes/sleep');

    await sendEvent();
    const before = await readRow();
    expect(before).toMatchObject({state: 'sleeping', wakeRequested: true, autoWakesInARow: 1});

    await sendEvent();
    expect(await readRow()).toEqual(before);
  });

  it('do not wake a workspace that still falls asleep after the limit', async () => {
    const {id} = await run();
    await post('taxes/sleep');
    await setAutoWakes(5);
    sleepActivityCount = 0;

    await Promise.all([sendEvent(), sendEvent(), sendEvent()]);

    expect(await readRow()).toMatchObject({state: 'sleeping', wakeRequested: false});
    expect(sleepActivityCount).toBe(0);
    expect(wakeLimits).toHaveLength(1);
    expect((await sql.query('SELECT FROM "Message"')).rowCount).toBe(3);

    await finishStopping(id);
    await reconciler.reconcileOnce();
    expect(await readRow()).toMatchObject({
      state: 'asleep',
      autoWakesInARow: 5,
      autoWakeLimitedAt: expect.any(Date),
    });
  });

  it('are refused while its project is paused', async () => {
    await run();
    await setState('asleep');
    await pauseProjects();

    for (const count of [0, 5]) {
      await setAutoWakes(count);
      await expect(sendEvent()).rejects.toMatchObject({code: 'PROJECT_PAUSED'});
      expect(await readRow()).toMatchObject({autoWakesInARow: count, autoWakeLimitedAt: null});
    }
  });

  describe('can wake a workspace again after', () => {
    let token: string;

    beforeEach(async () => {
      ({token} = await run());
      await setAutoWakes(5, /* isLimited= */ true);
    });

    async function expectReset(): Promise<void> {
      expect(await readRow()).toMatchObject({autoWakesInARow: 0, autoWakeLimitedAt: null});
    }

    it.each(['asleep', 'sleeping', 'running'])('a wake while %s', async state => {
      await setState(state);
      await post('taxes/wake');
      await expectReset();
    });

    it.each(['asleep', 'sleeping', 'running'])('a message of the user while %s', async state => {
      await setState(state);
      await send('Do it');
      await expectReset();
    });

    it('a wake during a sleep that an event ends', async () => {
      await setState('sleeping');
      await sql.query('UPDATE "Workspace" SET "wakeRequested" = true');
      await post('taxes/wake');
      await expectReset();
    });

    it('a connection', async () => {
      await manager.connect('taxes');
      await expectReset();
    });

    it('a retry', async () => {
      await setState('failed');
      await post('taxes/retry');
      await expectReset();
    });

    it('a sleep that the user asks for', async () => {
      await post('taxes/sleep');
      await expectReset();
    });

    it('a key press, which also keeps the workspace awake', async () => {
      await age();
      await report(token, {userActivity: true});

      await expectReset();
      await reconciler.reconcileOnce();
      expect(await stateOf()).toBe('running');
    });
  });

  it('cannot wake a workspace again after a connection that fails', async () => {
    const {id} = await run();
    await setAutoWakes(5);
    cluster.losePod(`ws-${id}`);

    await expect(manager.connect('taxes')).rejects.toThrow('does not accept connections');

    expect(await readRow()).toMatchObject({autoWakesInARow: 5});
  });

  it.each(['asleep', 'sleeping'])(
    'cannot wake a workspace again after a sleep while it is %s',
    async state => {
      await run();
      await setState(state);
      await setAutoWakes(5, /* isLimited= */ true);
      const before = await readRow();

      expect((await post('taxes/sleep')).status).toBe(200);

      expect(await readRow()).toEqual(before);
    },
  );

  it('leave no limit on a workspace that is removed', async () => {
    await run();
    await setAutoWakes(5, /* isLimited= */ true);

    await manager.remove('taxes');

    expect(await readRow()).toMatchObject({autoWakeLimitedAt: null});
  });
});

it('forgets a wake when the workspace is removed', async () => {
  await run();
  await post('taxes/sleep');
  await post('taxes/wake');

  await manager.remove('taxes');

  expect(await readRow()).toMatchObject({state: 'archived', wakeRequested: false});
});
