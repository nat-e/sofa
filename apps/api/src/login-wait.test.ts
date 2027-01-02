import {randomBytes} from 'node:crypto';
import {
  API_VERSION_HEADER,
  type InboxItem,
  InboxResponseSchema,
  MIN_CLI_VERSION,
  type User,
  type WorkspaceState,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {encryptionOptions, headersOf, projectConfig} from '../test/fixtures.ts';
import type {Alert} from './alerts.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {LoginAlerts} from './login-alerts.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {UserLogins} from './user-logins.ts';
import {identifyUser} from './user-store.ts';
import {createWorkspace, findWorkspace} from './workspace-store.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace'};

let database: Database;
let sql: Client;
let server: FakeMcpServer;
let metorialUrl: string;
let manager: TestManager;
let logins: UserLogins;
let app: Hono;
let alerts: Alert[];

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  server = await FakeMcpServer.start();
  metorialUrl = `${server.origin}/connect/life`;
  await createMetorialProject('life');

  // Wired like in `main.ts`
  alerts = [];
  const loginAlerts = new LoginAlerts(database, {
    notify(alert) {
      alerts.push(alert);
    },
    drain: () => Promise.resolve(),
  });
  manager = createTestManager(database, new FakeCluster(), {
    onLoginAwaited: (userId, service) => loginAlerts.notify(userId, service),
  });
  logins = new UserLogins({
    database,
    encryptionKey: randomBytes(32),
    callbackUrl: 'https://sofa.example/login/callback',
    serviceOf: url => new McpOAuth(url),
    onLoginNeeded: (userId, service) => loginAlerts.notify(userId, service),
    onSignedIn(userId, service) {
      loginAlerts.forget(userId, service);
      return manager.requestSchedule();
    },
  });
  app = createPrivateApp({
    database,
    ...encryptionOptions(database),
    userLogins: logins,
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  await manager.start();
});

afterEach(async () => {
  await manager.stop();
  server.close();
  await database.close();
  await sql.end();
});

/** Creates a project with one slot and the Metorial of `server`, whose URL `projectConfig` would refuse. */
async function createMetorialProject(name: string): Promise<void> {
  await createProject(database, projectConfig({name, maxWorkspaces: 1}));
  await sql.query('UPDATE "Project" SET "metorialUrl" = $2 WHERE name = $1', [name, metorialUrl]);
}

/** Sends a request as the CLI of Ada, and returns the answer, which must be a success. */
async function request(method: string, path: string, body?: unknown) {
  const response = await app.request(`/v1/${path}`, {
    method,
    headers: {...headersOf(ADA), [API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function userIdOf(user: User): Promise<string> {
  return (await identifyUser(database, user)).id;
}

async function signIn(user: User): Promise<void> {
  await server.signIn(logins, await userIdOf(user), metorialUrl);
}

/** Makes the server refuse the login of a user, and Sofa notice it. */
async function endLogin(user: User): Promise<void> {
  const userId = await userIdOf(user);
  const token = (await logins.getAccessToken(userId, metorialUrl)) ?? '';
  server.answerTokens = response => {
    response.writeHead(400, {'content-type': 'application/json'}).end('{"error":"invalid_grant"}');
  };
  expect(await logins.getAccessToken(userId, metorialUrl, token)).toBeNull();
  server.answerTokens = null;
}

/** Creates a workspace of a user, in this state if it is given. */
async function add(user: User, name: string, project = 'life', state?: WorkspaceState) {
  await createWorkspace(database, {project, name}, await userIdOf(user));
  if (state) {
    await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
  }
}

async function stateOf(name: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

/**
 * Runs the scheduler until it has looked for free slots after all that came before, which a workspace of
 * another project shows by starting.
 */
async function runScheduler(): Promise<void> {
  const name = `probe-${randomBytes(4).toString('hex')}`;
  await createProject(database, projectConfig({name}));
  await add(ADA, name, name);
  await manager.requestSchedule();
  await expect.poll(() => stateOf(name)).toBe('starting');
}

async function readInbox(): Promise<InboxItem[]> {
  return InboxResponseSchema.parse(await request('GET', 'inbox')).items;
}

const RULE = {project: 'life', source: 'custom', eventType: 'backup.failed', prompt: 'Look'};

describe('a workspace whose user must sign in to Metorial', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['that is new', () => request('POST', 'workspaces', {project: 'life', name: 'taxes'})],
    [
      'that wakes',
      async () => {
        await add(ADA, 'taxes', 'life', 'asleep');
        await request('POST', 'workspaces/taxes/wake');
      },
    ],
    [
      'that restarts',
      async () => {
        await add(ADA, 'taxes', 'life', 'asleep');
        await request('POST', 'workspaces/taxes/restart');
      },
    ],
    [
      'that wakes for a message',
      async () => {
        await add(ADA, 'taxes', 'life', 'asleep');
        await manager.sendMessage('taxes', 'Go on');
      },
    ],
    [
      'that is retried',
      async () => {
        await add(ADA, 'taxes', 'life', 'failed');
        await request('POST', 'workspaces/taxes/retry');
      },
    ],
    [
      'of a schedule',
      async () => {
        const schedule = {project: 'life', name: 'daily', cron: '0 9 * * *', prompt: 'Look'};
        const {id} = await request('POST', 'schedules', {...schedule, timeZone: 'UTC'});
        await request('POST', `schedules/${id}/run`);
      },
    ],
    [
      'of an event',
      async () => {
        await request('POST', 'event-rules', RULE);
        await request('POST', 'events', {
          source: 'custom',
          eventType: 'backup.failed',
          title: 'Disk full',
        });
      },
    ],
  ])('%s waits, and starts after the sign-in', async (_kind, launch) => {
    await launch();
    await runScheduler();
    const readRow = async () => {
      const {rows} = await sql.query(
        `SELECT w.name, w.state FROM "Workspace" w JOIN "Project" p ON p.id = w."projectId"
         WHERE p.name = 'life'`,
      );
      return rows[0];
    };
    const {name, state} = await readRow();
    expect(state).toBe('queued');
    expect(await request('GET', `workspaces/${name}`)).toMatchObject({waitsForLogin: true});

    await signIn(ADA);

    await expect.poll(async () => (await readRow()).state).toBe('starting');
    expect(await request('GET', `workspaces/${name}`)).toMatchObject({waitsForLogin: false});
  });

  it('does not start with the login of another user, and takes no slot from them', async () => {
    await add(ADA, 'first');
    await add(GRACE, 'second');

    await signIn(GRACE);

    // The project has one slot
    await expect.poll(() => stateOf('second')).toBe('starting');
    expect(await stateOf('first')).toBe('queued');
  });

  it('waits again once the login has ended, while one that runs goes on', async () => {
    await signIn(ADA);
    await add(ADA, 'running', 'life', 'running');
    await sql.query('UPDATE "Project" SET "maxWorkspaces" = NULL');
    await endLogin(ADA);

    await add(ADA, 'next');
    await runScheduler();

    expect(await findWorkspace(database, 'next')).toMatchObject({
      state: 'queued',
      waitsForLogin: true,
    });
    expect(await findWorkspace(database, 'running')).toMatchObject({
      state: 'running',
      waitsForLogin: false,
    });
  });

  it('starts once its project has no Metorial anymore', async () => {
    await add(ADA, 'taxes');
    await runScheduler();
    expect(await stateOf('taxes')).toBe('queued');

    await request('PUT', 'projects/life', projectConfig({name: 'life'}));

    await expect.poll(() => stateOf('taxes')).toBe('starting');
  });

  it('needs both the sign-in and the end of the pause', async () => {
    await add(ADA, 'taxes');
    await request('POST', 'projects/life/pause');
    await runScheduler();
    // A login would not start it now
    expect(await request('GET', 'workspaces/taxes')).toMatchObject({waitsForLogin: false});
    expect([alerts, await readInbox()]).toEqual([[], []]);

    await request('POST', 'projects/life/resume');
    await expect.poll(() => alerts).toHaveLength(1);
    expect(await request('GET', 'workspaces/taxes')).toMatchObject({waitsForLogin: true});

    await request('POST', 'projects/life/pause');
    await signIn(ADA);
    await runScheduler();
    expect(await stateOf('taxes')).toBe('queued');

    await request('POST', 'projects/life/resume');
    await expect.poll(() => stateOf('taxes')).toBe('starting');
  });
});

describe('a login that workspaces wait for', () => {
  it('has one alert and one inbox item, without its URL, until the sign-in', async () => {
    await createMetorialProject('art');
    await add(ADA, 'first');
    await add(ADA, 'second');
    await add(ADA, 'third', 'art');
    await runScheduler();
    await runScheduler();

    expect(alerts).toEqual([{kind: 'provider_login', provider: 'metorial art'}]);
    expect(await readInbox()).toEqual([
      {
        kind: 'provider_login',
        id: `${await userIdOf(ADA)}:metorial art`,
        name: 'metorial art',
        project: null,
        detail: '3 workspaces wait for the login of Ada',
        since: expect.any(String),
      },
    ]);

    await signIn(ADA);
    expect(await readInbox()).toEqual([]);
  });

  it('has no second alert or item if it has ended, and a new alert after a sign-in', async () => {
    await signIn(ADA);
    await endLogin(ADA);
    await add(ADA, 'taxes');
    await runScheduler();

    expect(alerts).toHaveLength(1);
    expect((await readInbox()).map(({detail}) => detail)).toEqual([
      '1 workspace waits for the login of Ada',
    ]);

    await signIn(ADA);
    await endLogin(ADA);
    expect(alerts).toHaveLength(2);
  });

  it('has an alert and an item for each user', async () => {
    await add(ADA, 'first');
    await add(GRACE, 'second');
    await runScheduler();

    await expect.poll(() => alerts).toHaveLength(2);
    expect(await readInbox()).toHaveLength(2);
  });
});
