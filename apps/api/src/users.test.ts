import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  PrepareConfigSchema,
  type User,
  type UserSettings,
  UserSettingsSchema,
  type Workspace,
  WorkspaceSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {encryptionOptions, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {PrivateToolRegistry} from './private-tools.ts';
import {createProject} from './project-store.ts';
import {findWorkspaceSettings, identifyUser} from './user-store.ts';
import {findWorkspace} from './workspace-store.ts';
import {registerWorkspaceTools} from './workspace-tools.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace Hopper'};
/** Text that a shell or Kubernetes could expand. */
const TRICKY = 'a "b" \'c\' `d` $(SOFA_WORKSPACE_TOKEN) $HOME \\\n\n  e\t\n';

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let manager: TestManager;
let app: Hono;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  manager = createTestManager(database, cluster);
  app = createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  await createProject(database, projectConfig({name: 'life', setupCommand: 'make'}));
});

afterEach(async () => {
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Returns the headers that Tailscale adds to the requests of a user, or to those of nobody. */
function headersOf(user: {login: string; name?: string} | null): Record<string, string> {
  return user
    ? {
        'tailscale-user-login': user.login,
        ...(user.name === undefined ? {} : {'tailscale-user-name': user.name}),
      }
    : {};
}

/** Sends a request as the CLI of a user. */
async function request(
  user: {login: string; name?: string} | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return app.request(`/v1/${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION, ...headersOf(user)},
    body: JSON.stringify(body),
  });
}

/** Sends a request that returns a workspace, and returns the user of that. */
async function userAfter(
  user: {login: string; name: string} | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Workspace['user']> {
  const response = await request(user, method, path, body);
  expect(response.ok).toBe(true);
  return WorkspaceSchema.parse(await response.json()).user;
}

async function readUsers(): Promise<unknown[]> {
  const {rows} = await sql.query(
    'SELECT "tailscaleLogin" AS login, name FROM "User" ORDER BY "createdAt"',
  );
  return rows;
}

async function setState(name: string, state: string): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
}

describe('the user of a request', () => {
  it('is stored once, also by two first requests at once', async () => {
    const answers = await Promise.all(
      Array.from({length: 5}, () => request(ADA, 'GET', 'settings')),
    );

    expect(answers.map(({status}) => status)).toEqual([200, 200, 200, 200, 200]);
    expect(await readUsers()).toEqual([ADA]);
  });

  it('is the same whatever the case of the login', async () => {
    await request(ADA, 'GET', 'settings');
    await request({...ADA, login: ' Ada@Example.COM '}, 'GET', 'projects');

    expect(await readUsers()).toEqual([ADA]);
  });

  it('is only written again when the name changes', async () => {
    const read = async () => (await sql.query('SELECT name, "updatedAt" FROM "User"')).rows[0];
    await request(ADA, 'GET', 'settings');
    const first = await read();
    await request(ADA, 'GET', 'settings');
    expect(await read()).toEqual(first);

    await request({...ADA, name: 'Ada King'}, 'GET', 'settings');
    expect((await read()).name).toBe('Ada King');
  });

  it.each([
    ['=?utf-8?q?Ad=C3=A9la=C3=AFde_=3D=5F=3F?=', 'Adélaïde =_?'],
    // Like Go, which cuts a long name between two characters
    ['=?utf-8?q?=E6=84=9B?= =?utf-8?q?=E5=AD=90_A?=', '愛子 A'],
    ['=?UTF-8?Q?=F0=9F=A6=8A?=', '🦊'],
    ['a = b?', 'a = b?'],
    // Without a name that can be stored, the login
    ['', ADA.login],
    ['=?utf-8?q?Ada=00?=', ADA.login],
    ['=?utf-8?q?Ada=0ALovelace?=', ADA.login],
    ['a'.repeat(257), ADA.login],
    [undefined, ADA.login],
  ])('has the name in the header %j', async (header, name) => {
    await request({login: ADA.login, name: header}, 'GET', 'settings');

    expect(await readUsers()).toEqual([{login: ADA.login, name}]);
  });

  it.each([null, {login: ' '}, {login: 'a'.repeat(257)}, {login: '=?utf-8?q?ada=00?='}])(
    'is nobody with the login of %j, who can own nothing',
    async user => {
      expect((await request(user, 'GET', 'projects')).status).toBe(200);
      const schedule = {name: 'daily', cron: '0 9 * * *', prompt: 'Look'};
      const rule = {source: 'linear', eventType: 'issue.created', prompt: 'Look'};
      for (const [method, path, body] of [
        ['GET', 'settings'],
        ['PUT', 'settings', {}],
        ['POST', 'workspaces', {project: 'life'}],
        ['POST', 'schedules', {project: 'life', ...schedule}],
        ['POST', 'event-rules', {project: 'life', ...rule}],
      ] as const) {
        const response = await request(user, method, path, body);
        expect(response.status).toBe(403);
        expect((await response.json()).error.code).toBe('USER_REQUIRED');
      }

      expect(await readUsers()).toEqual([]);
      expect((await sql.query('SELECT FROM "Workspace"')).rowCount).toBe(0);
    },
  );

  it('is not stored for a CLI that is too old', async () => {
    const headers = {[API_VERSION_HEADER]: '0.5.0', ...headersOf(ADA)};

    expect((await app.request('/v1/settings', {headers})).status).toBe(426);
    expect(await readUsers()).toEqual([]);
  });
});

describe('the settings', () => {
  it('are none at first, then what the user wrote', async () => {
    const first = await request(ADA, 'GET', 'settings');
    expect(await first.json()).toEqual({user: ADA, settings: {}});

    const settings: UserSettings = {
      devTools: ['neovim', 'github:sharkdp/bat[matching=gnu]'],
      shell: TRICKY,
      agents: {pi: {settings: {z: 1, a: {longer: [null, true, '\u2028']}, b: 'é'}}},
    };
    const replaced = await request(ADA, 'PUT', 'settings', settings);
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toEqual({user: ADA, settings});

    const text = await (await request(ADA, 'GET', 'settings')).text();
    // Also in the same order
    expect(text).toBe(JSON.stringify({user: ADA, settings}));
    const other = await request(GRACE, 'GET', 'settings');
    expect(await other.json()).toEqual({user: GRACE, settings: {}});
  });

  it('are replaced as a whole, unless they are invalid', async () => {
    await request(ADA, 'PUT', 'settings', {shell: 'a', tmux: 'b'});
    await request(ADA, 'PUT', 'settings', {tmux: 'c'});

    const refused = await request(ADA, 'PUT', 'settings', {devTools: ['--postinstall']});

    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{path: 'devTools.0'}],
    });
    const {settings} = await (await request(ADA, 'GET', 'settings')).json();
    expect(settings).toEqual({tmux: 'c'});
  });
});

describe('the user of a workspace', () => {
  it('is the one who creates it, whoever uses it then', async () => {
    const body = {project: 'life', name: 'taxes'};
    expect(await userAfter(ADA, 'POST', 'workspaces', body)).toEqual(ADA);

    await setState('taxes', 'asleep');
    expect(await userAfter(GRACE, 'POST', 'workspaces/taxes/wake')).toEqual(ADA);
    await setState('taxes', 'asleep');
    await request(GRACE, 'POST', 'workspaces/taxes/messages', {text: 'Hello'});
    await request(GRACE, 'GET', 'workspaces/taxes/connect');
    await setState('taxes', 'failed');
    expect(await userAfter(GRACE, 'POST', 'workspaces/taxes/retry')).toEqual(ADA);
    expect(await userAfter(null, 'GET', 'workspaces/taxes')).toEqual(ADA);
  });

  it('is that of the workspace whose agent starts it', async () => {
    const {id: projectId} = (await sql.query('SELECT id FROM "Project"')).rows[0];
    const registry = new PrivateToolRegistry();
    const register = vi.spyOn(registry, 'register');
    const {schedules} = manager;
    registerWorkspaceTools(registry, {database, workspaces: manager, schedules});
    const tool = register.mock.calls.find(([{name}]) => name === 'workspace_start')?.[0];
    const caller = {
      ...{workspaceId: projectId, workspaceName: 'taxes', projectId, projectName: 'life'},
      signal: new AbortController().signal,
    } as const;
    const {id: userId} = await identifyUser(database, ADA);

    await tool?.execute({prompt: 'Do it', name: 'mine'}, {...caller, userId});

    expect((await findWorkspace(database, 'mine'))?.user).toEqual(ADA);
  });

  it('is that of the schedule or event rule that starts it, whoever changes or runs that', async () => {
    const schedule = {project: 'life', name: 'daily', cron: '0 9 * * *', prompt: 'Look'};
    const {id} = await (await request(ADA, 'POST', 'schedules', schedule)).json();
    await request(GRACE, 'PUT', `schedules/${id}`, {prompt: 'Else'});
    expect(await userAfter(GRACE, 'POST', `schedules/${id}/run`)).toEqual(ADA);
    expect(await userAfter(null, 'POST', `schedules/${id}/run`)).toEqual(ADA);

    const rule = {project: 'life', source: 'custom', eventType: 'a', prompt: 'Look'};
    const {id: ruleId} = await (await request(ADA, 'POST', 'event-rules', rule)).json();
    await request(GRACE, 'PUT', `event-rules/${ruleId}`, {prompt: 'Else'});
    const event = {source: 'custom', eventType: 'a', title: 'Hi'};
    const {workspaceId} = await (await request(null, 'POST', 'events', event)).json();
    expect(await userAfter(null, 'GET', `workspaces/${workspaceId}`)).toEqual(ADA);
  });

  it('keeps the user from being deleted', async () => {
    await request(ADA, 'POST', 'workspaces', {project: 'life', name: 'taxes'});

    await expect(sql.query('DELETE FROM "User"')).rejects.toThrow('Workspace_userId_fkey');
  });

  it('is not needed to connect to it, to message it or to send an event about it', async () => {
    const link = {source: 'custom', externalId: 'nas'};
    await request(ADA, 'POST', 'workspaces', {project: 'life', name: 'taxes', links: [link]});

    // It only does not run yet
    expect((await request(null, 'GET', 'workspaces/taxes/connect')).status).toBe(409);
    const message = {text: 'Hello'};
    expect((await request(null, 'POST', 'workspaces/taxes/messages', message)).status).toBe(201);
    const event = {...link, eventType: 'backup.failed', title: 'Disk full'};
    const response = await request(null, 'POST', 'events', event);
    expect(await response.json()).toMatchObject({outcome: 'messaged_workspace'});
  });
});

describe('the pods', () => {
  /** Returns the variables of the only pod, as its container sees them. */
  function podVariables(): Map<string, string> {
    const [pod] = cluster.pods.values();
    const variables = pod?.spec.containers[0]?.env ?? [];
    return new Map(variables.map(({name, value}) => [name, value.replaceAll('$$', '$')]));
  }

  async function startPod(): Promise<Map<string, string>> {
    await manager.start();
    await expect.poll(() => cluster.pods.size).toBe(1);
    return podVariables();
  }

  function settingsOf(variables: Map<string, string>): UserSettings {
    return UserSettingsSchema.parse(JSON.parse(variables.get('SOFA_USER_SETTINGS') ?? ''));
  }

  it('get the settings of their user, who is the author of commits by default', async () => {
    await request(ADA, 'PUT', 'settings', {shell: TRICKY, git: {email: 'ada@work.example'}});
    await request(ADA, 'POST', 'workspaces', {project: 'life'});

    expect(settingsOf(await startPod())).toEqual({
      shell: TRICKY,
      git: {name: ADA.name, email: 'ada@work.example'},
    });
  });

  it('get who their user is without settings', async () => {
    await request(ADA, 'POST', 'workspaces', {project: 'life'});

    expect(settingsOf(await startPod())).toEqual({git: {name: ADA.name, email: ADA.login}});
  });

  it('get the address of the account on GitHub for commits, unless the settings have one', async () => {
    const {id} = await identifyUser(database, ADA);
    await sql.query(
      `INSERT INTO "GitHubLogin"
         ("userId", login, "githubId", "encryptedTokens", "expiresAt", "updatedAt")
       VALUES ($1, 'ada-l', '42', '', now(), now())`,
      [id],
    );
    const email = '42+ada-l@users.noreply.github.com';
    expect(await findWorkspaceSettings(database, id)).toEqual({git: {name: ADA.name, email}});

    await request(ADA, 'PUT', 'settings', {git: {email: 'ada@work.example'}});
    expect((await findWorkspaceSettings(database, id)).git?.email).toBe('ada@work.example');
  });

  it('get the largest settings', async () => {
    const git = {name: 'é'.repeat(256), email: 'é'.repeat(256)};
    const user = {login: 'a'.repeat(256), name: encode(git.name)};
    const response = await request(user, 'PUT', 'settings', {shell: 'a'.repeat(61_400)});
    expect(response.status).toBe(200);
    await request(user, 'POST', 'workspaces', {project: 'life'});

    expect(settingsOf(await startPod()).shell).toHaveLength(61_400);
  });

  it('get the different dev tools of all users for a prepared copy', async () => {
    await request(ADA, 'PUT', 'settings', {devTools: ['neovim', 'fzf']});
    await request(GRACE, 'PUT', 'settings', {devTools: ['fzf', 'fzf@0.77.0']});
    await request(null, 'POST', 'projects/life/prepare');

    const config = (await startPod()).get('SOFA_PREPARE_CONFIG') ?? '';

    expect(PrepareConfigSchema.parse(JSON.parse(config)).devTools).toEqual([
      'neovim',
      'fzf',
      'fzf@0.77.0',
    ]);
  });
});

/** Returns text as Tailscale writes it in a header. */
function encode(text: string): string {
  const hex = Buffer.from(text).toString('hex').toUpperCase();
  return `=?utf-8?q?${hex.replaceAll(/../g, '=$&')}?=`;
}
