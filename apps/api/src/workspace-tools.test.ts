import {WORKSPACE_TOOLS, type WorkspaceKind, type WorkspaceState} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {FakeMetorial} from '../test/fake-metorial.ts';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {createOutpost, type Outpost} from './outpost.ts';
import {PrivateToolRegistry} from './private-tools.ts';
import {createProject, setProjectPaused} from './project-store.ts';
import {listSchedules} from './schedule-store.ts';
import {WorkspaceSyncCoordinator} from './sync.ts';
import {createProposeWorkspaceTool, TriageManager} from './triage-manager.ts';
import {createWorkspace, findWorkspace, issueToken, listWorkspaces} from './workspace-store.ts';
import {registerWorkspaceTools} from './workspace-tools.ts';

/** The start of the names that Metorial gives to the tools of the provider. */
const PREFIX = 'sofa_workspaces_';
const TOOL_NAMES = Object.values(WORKSPACE_TOOLS).map(({name}) => name);

let database: Database;
let sql: Client;
let metorial: FakeMetorial;
let manager: TestManager;
let outpost: Outpost;
let app: Hono;
let deskId: string;
let token: string;
let logs: string[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  metorial = await FakeMetorial.start();
  metorial.toolPages = [['github_search', ...TOOL_NAMES.map(name => `${PREFIX}${name}`)]];
  manager = createTestManager(database, new FakeCluster());
  await startApi();

  const deskToolsUrl = `${metorial.origin}/connect/magic/desk`;
  await createProject(
    database,
    projectConfig({
      name: 'watch_club',
      repos: [{name: 'app', url: 'https://github.com/nat-e/app.git'}],
    }),
  );
  await createProject(database, projectConfig({name: 'life'}));
  // The config only takes https
  await sql.query('UPDATE "Project" SET "deskToolsUrl" = $1', [deskToolsUrl]);
  const desk = await manager.openDesk('watch_club');
  deskId = desk?.workspace.id ?? '';
  await setState('watch-club-desk', 'starting');
  token = (await issueToken(database, {id: deskId, version: 1})) ?? '';
  await setState('watch-club-desk', 'running');
});

afterEach(async () => {
  await outpost.close();
  metorial.close();
  await manager.stop();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();
});

/** Starts the Outpost and the internal listener, as when the API starts. */
async function startApi(): Promise<void> {
  const registry = new PrivateToolRegistry();
  registerWorkspaceTools(registry, {database, workspaces: manager, schedules: manager.schedules});
  const triages = new TriageManager({
    database,
    onWorkspaceQueued: () => Promise.resolve(),
    onWorkspaceProposed: () => undefined,
  });
  registry.register(createProposeWorkspaceTool(triages));
  const created = createOutpost(metorial.env, registry);
  if (!created) {
    throw new Error('There is no Outpost');
  }
  outpost = created;
  app = createInternalApp({
    database,
    workspaces: manager,
    syncs: new WorkspaceSyncCoordinator(),
    github: null,
    outpost,
  });
  const registered = logs.length;
  outpost.start();
  await vi.waitFor(() => {
    expect(logs.slice(registered).join('')).toContain('Outpost registered');
  });
}

async function setState(name: string, state: WorkspaceState): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
}

/** Creates a workspace in this state, and returns its ID. */
async function add(
  name: string,
  {
    project = 'watch_club',
    kind = 'task',
    state = 'asleep',
  }: {project?: string; kind?: WorkspaceKind; state?: WorkspaceState} = {},
): Promise<string> {
  const workspace = await createWorkspace(database, {project, name, prompt: `Do ${name}`});
  await sql.query('UPDATE "Workspace" SET kind = $2 WHERE name = $1', [name, kind]);
  await setState(name, state);
  return workspace?.id ?? '';
}

async function stateOf(name: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

/** Calls a tool as the desk of Watch Club, and returns the answer of the API. */
async function request(name: string, args: object = {}): Promise<Response> {
  const message = {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}};
  return app.request('/internal/mcp', {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body: JSON.stringify(message),
  });
}

/** Calls a tool as the desk of Watch Club, and returns its text. That of a refusal starts with `!`. */
async function call(name: string, args: object = {}): Promise<string> {
  const response = await request(`${PREFIX}${name}`, args);
  const {result} = await response.json();
  const text = result.content.map((block: {text: string}) => block.text).join('');
  return result.isError ? `!${text}` : text;
}

/** Returns the log of the last call. */
function lastCall(): Record<string, unknown> {
  const line = logs.findLast(entry => entry.includes('"Private tool call"')) ?? '{}';
  return JSON.parse(line);
}

describe('the Outpost', () => {
  it('answers all the tools itself, under the names that Metorial lists', async () => {
    await add('fix');
    for (const name of TOOL_NAMES) {
      const response = await request(`${PREFIX}${name}`, {workspace: 'fix'});
      expect(await response.json()).toMatchObject({result: {content: [{type: 'text'}]}});
    }

    expect(metorial.requestsOf('tools/call')).toEqual([]);
    expect(logs.filter(line => line.includes('"Private tool call"'))).toHaveLength(
      TOOL_NAMES.length,
    );
  });

  it('answers the first call after a restart of the API', async () => {
    await call('workspace_list');
    await outpost.close();
    await startApi();

    expect(await call('workspace_list')).toContain('watch-club-desk');
    expect(metorial.requestsOf('tools/call')).toEqual([]);
  });

  it('lets Metorial answer a tool that it did not list', async () => {
    metorial.toolPages = [[`${PREFIX}workspace_list`]];

    const response = await request(`${PREFIX}workspace_start`, {prompt: 'Fix it'});

    expect(await response.json()).toMatchObject({
      result: {content: [{text: `Metorial ran ${PREFIX}workspace_start`}]},
    });
    expect(await listWorkspaces(database, {includeArchived: true})).toHaveLength(1);
  });

  it.each(['sleeping', 'archived'] as const)('refuses a desk that is %s', async state => {
    await setState('watch-club-desk', state);

    expect((await request(`${PREFIX}workspace_list`)).status).toBe(401);
  });

  it('logs who called what, but not what was said', async () => {
    const id = await add('fix');
    await sql.query(`UPDATE "Workspace" SET "lastOutput" = 'secret-output'`);
    await call('workspace_read', {workspace: 'fix'});
    expect(lastCall()).toMatchObject({
      workspaceId: deskId,
      kind: 'desk',
      projectId: expect.any(String),
      tool: 'workspace_read',
      targetWorkspaceId: id,
      outcome: 'OK',
      ok: true,
    });

    await call('workspace_message', {workspace: 'fix', text: 'secret-message'});
    await call('workspace_start', {prompt: 'secret-prompt', name: 'new'});
    await call('workspace_start', {prompt: 'secret-prompt', name: 'secret-Name'});
    await call('workspace_read', {workspace: 'secret-name'});

    expect(lastCall()).toMatchObject({outcome: 'NOT_FOUND', ok: false});
    expect(logs.join('')).not.toContain('secret-');
    expect(logs.join('')).not.toContain(token);
  });
});

describe('workspace_list', () => {
  it("shows the project's workspaces, newest first", async () => {
    await add('fix', {state: 'running'});
    await sql.query(
      `UPDATE "Workspace" SET "agentState" = 'waiting', "waitingFor" = 'Deploy?' WHERE name = 'fix'`,
    );
    await add('broken', {state: 'failed'});
    await sql.query(
      `UPDATE "Workspace" SET "failureReason" = 'Out of memory' WHERE name = 'broken'`,
    );
    await add('gone', {state: 'archived'});
    await add('taxes', {project: 'life'});

    const text = await call('workspace_list');

    expect(text.match(/^\S+: \w+, .*$/gm)).toEqual([
      'broken: task, failed',
      'fix: task, running, its agent is waiting',
      'watch-club-desk: desk, running, its agent is idle',
    ]);
    expect(text).toContain('newest first (3)');
    expect(text).toContain('Waits for an answer to: Deploy?');
    expect(text).toContain('Failed: Out of memory');
    expect(text).toContain('Branch: sofa/fix (app)');
    expect(await call('workspace_list', {includeArchived: true})).toContain('gone: task, archived');
  });

  it('says how many there are when it does not show them all', async () => {
    await add('fix');
    await add('taxes', {project: 'life'});

    const text = await call('workspace_list', {limit: 1});

    expect(text).toContain('newest first (1 of 2)');
    expect(text).toContain('fix: ');
    expect(text).not.toContain('watch-club-desk');
  });
});

describe('workspace_read', () => {
  it('shows the prompt, the last answer and the messages', async () => {
    const id = await add('fix');
    await sql.query(`UPDATE "Workspace" SET "lastOutput" = 'It works now' WHERE name = 'fix'`);
    await call('workspace_message', {workspace: 'fix', text: 'And test it'});
    await sql.query('UPDATE "Message" SET "deliveredAt" = now()');
    await call('workspace_message', {workspace: 'fix', text: 'Then merge it'});

    const text = await call('workspace_read', {workspace: id});

    expect(text).toContain('# Opening prompt\n\nDo fix\n');
    expect(text).toContain('# Last answer of its agent\n\nIt works now\n');
    expect(text).toContain('(all, oldest first)');
    expect(text).toMatch(/, delivered\]\nAnd test it\n\n\[.*, not delivered yet\]\nThen merge it$/);
  });

  it('shows the 20 latest messages, oldest first', async () => {
    const id = await add('fix');
    for (let index = 1; index <= 25; index++) {
      await sql.query(
        `INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
         VALUES (gen_random_uuid(), $1, $2, now() + $3 * interval '1 second')`,
        [id, `message-${index}`, index],
      );
    }

    const text = await call('workspace_read', {workspace: 'fix'});

    const expected = Array.from({length: 20}, (_, index) => `message-${index + 6}`);
    expect(text.match(/message-\d+/g)).toEqual(expected);
    expect(text).toContain('(latest 20 of 25, oldest first)');
  });

  it('cuts long texts, and says so', async () => {
    const id = await add('fix');
    await sql.query('UPDATE "Workspace" SET prompt = $1, "lastOutput" = $2', [
      '🙂'.repeat(1_000),
      'a'.repeat(4_000),
    ]);
    for (let index = 1; index <= 20; index++) {
      await sql.query(
        `INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
         VALUES (gen_random_uuid(), $1, $2, now() + $3 * interval '1 second')`,
        [id, `${index} ${'b'.repeat(2_000)}`, index],
      );
    }

    const text = await call('workspace_read', {workspace: 'fix'});

    expect(text.length).toBeLessThanOrEqual(16_000);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain('🙂… [cut, 2000 characters in all]');
    expect(text).toContain('a'.repeat(4_000));
    expect(text).toMatch(/\(latest \d+ of 20, oldest first\)/);
    // The latest one comes last
    expect(text).toMatch(/\n20 b+… \[cut, 2003 characters in all\]$/);
  });

  it.each(['job', 'triage'] as const)('says that a %s has no last answer', async kind => {
    await add('look', {kind, state: 'running'});

    expect(await call('workspace_read', {workspace: 'look'})).toContain(
      `None, as this is a ${kind}`,
    );
  });
});

describe('workspace_start', () => {
  it('creates a task in the project of the caller', async () => {
    const text = await call('workspace_start', {prompt: 'Fix the login', name: 'login'});

    expect(text).toContain('login: task, queued');
    expect(await findWorkspace(database, 'login')).toMatchObject({
      project: 'watch_club',
      kind: 'task',
      state: 'queued',
      prompt: 'Fix the login',
      branches: [{repo: 'app', branch: 'sofa/login'}],
    });
  });

  it.each(['project', 'kind'])('refuses a %s', async field => {
    expect(await call('workspace_start', {prompt: 'Fix it', [field]: 'life'})).toBe(
      `!VALIDATION_ERROR: ${field}: Unknown field`,
    );
    expect(await listWorkspaces(database, {includeArchived: true})).toHaveLength(1);
  });

  it('refuses a name that is taken, also in another project', async () => {
    await add('taxes', {project: 'life'});

    expect(await call('workspace_start', {prompt: 'Fix it', name: 'taxes'})).toMatch(
      /^!WORKSPACE_ALREADY_EXISTS: /,
    );
  });

  it('refuses while the project is paused', async () => {
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    expect(await call('workspace_start', {prompt: 'Fix it'})).toBe(
      '!PROJECT_PAUSED: Project watch_club is paused',
    );
  });

  it('refuses an 11th open task, until one is removed', async () => {
    for (let index = 1; index <= 8; index++) {
      await add(`task-${index}`, {state: index % 2 === 0 ? 'failed' : 'asleep'});
    }
    await add('job', {kind: 'job'});
    await add('gone', {state: 'archived'});
    await add('taxes', {project: 'life'});

    const answers = await Promise.all(
      Array.from({length: 4}, () => call('workspace_start', {prompt: 'Fix it'})),
    );
    const refused = answers.filter(answer => answer.startsWith('!DESK_TASK_LIMIT_REACHED: '));
    expect(refused).toHaveLength(2);

    await manager.remove('task-1');
    expect(await call('workspace_start', {prompt: 'Fix it'})).toContain('Created a task');
    // The user has no such limit
    await expect(manager.create({project: 'watch_club'})).resolves.not.toBeNull();
  });

  it('creates none in a project other than that of the scope', async () => {
    const {rows} = await sql.query(`SELECT id FROM "Project" WHERE name = 'watch_club'`);
    const scope = {projectId: String(rows[0].id)};

    expect(await manager.create({project: 'life'}, scope)).toBeNull();
    expect(await manager.create({project: 'watch_club'}, scope)).toMatchObject({
      project: 'watch_club',
    });
  });
});

describe('workspace_message', () => {
  it('wakes the workspace, which then gets the message', async () => {
    const id = await add('fix');

    expect(await call('workspace_message', {workspace: 'fix', text: 'And test it'})).toContain(
      'Stored the message',
    );

    expect(await stateOf('fix')).toBe('queued');
    const {rows} = await sql.query('SELECT "workspaceId", text, "deliveredAt" FROM "Message"');
    expect(rows).toEqual([{workspaceId: id, text: 'And test it', deliveredAt: null}]);
  });

  it('refuses to wake it while the project is paused', async () => {
    await add('fix');
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    expect(await call('workspace_message', {workspace: 'fix', text: 'Hi'})).toMatch(
      /^!PROJECT_PAUSED: /,
    );
    expect((await sql.query('SELECT FROM "Message"')).rowCount).toBe(0);
  });

  it('refuses to message the caller itself', async () => {
    for (const workspace of ['watch-club-desk', deskId]) {
      expect(await call('workspace_message', {workspace, text: 'Hi'})).toMatch(
        /^!CANNOT_MESSAGE_SELF: /,
      );
    }
  });
});

it('wakes a workspace without a message', async () => {
  await add('fix');

  expect(await call('workspace_wake', {workspace: 'fix'})).toContain('fix: task, queued');
  expect(await stateOf('fix')).toBe('queued');
});

it.each([
  ['job', 'asleep'],
  ['triage', 'asleep'],
  ['job', 'running'],
  ['task', 'failed'],
  ['task', 'archived'],
  ['task', 'proposed'],
] as const)(
  'refuses to message or wake a %s that is %s, even before a pause',
  async (kind, state) => {
    await add('other', {kind, state});
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    expect(await call('workspace_message', {workspace: 'other', text: 'Hi'})).toMatch(
      /^!WORKSPACE_NOT_MESSAGEABLE: /,
    );
    expect(await call('workspace_wake', {workspace: 'other'})).toMatch(
      /^!WORKSPACE_NOT_WAKEABLE: /,
    );
  },
);

describe("another project's workspace", () => {
  it.each([
    ['workspace_read', {}],
    ['workspace_message', {text: 'Hi'}],
    ['workspace_wake', {}],
  ])('is not found by %s, which never locks it', async (name, args) => {
    const id = await add('taxes', {project: 'life'});
    await sql.query('BEGIN');
    await sql.query(`SELECT FROM "Workspace" WHERE name = 'taxes' FOR UPDATE`);

    const answers = await Promise.all([
      call(name, {...args, workspace: 'taxes'}),
      call(name, {...args, workspace: id}),
      call(name, {...args, workspace: 'missing'}),
    ]);

    await sql.query('ROLLBACK');
    expect(answers).toEqual([
      '!NOT_FOUND: Workspace taxes not found in this project',
      `!NOT_FOUND: Workspace ${id} not found in this project`,
      '!NOT_FOUND: Workspace missing not found in this project',
    ]);
    expect(await stateOf('taxes')).toBe('asleep');
  });
});

describe('the schedule tools', () => {
  const morning = {name: 'morning', cron: '0 9 * * *', prompt: 'Look for stuck downloads'};

  beforeEach(() => manager.start());

  it("manage the project's schedules", async () => {
    expect(await call('schedule_create', morning)).toMatch(
      /^Created a schedule\.\n\nmorning: 0 9 \* \* \* \(UTC\)\n/,
    );
    expect(await call('schedule_list')).toMatch(
      /\(1\)\n\nmorning: .*\nID: .*\nLast run: never\nNext run: .*T09:00:00\.000Z\nPrompt: Look for/,
    );

    const changes = {cron: '30 8 * * *', timeZone: 'Europe/Paris'};
    expect(await call('schedule_update', {schedule: 'morning', ...changes})).toContain(
      'morning: 30 8 * * * (Europe/Paris)',
    );
    expect(await call('schedule_control', {schedule: 'morning', action: 'pause'})).toContain(
      'Next run: none, as it is paused',
    );
    const run = await call('schedule_control', {schedule: 'morning', action: 'run'});
    expect(run).toMatch(/\nmorning-[0-9a-f]{8}: job, /);
    expect(lastCall()).toMatchObject({
      targetScheduleId: expect.any(String),
      targetWorkspaceId: expect.any(String),
    });
    expect(await call('schedule_control', {schedule: 'morning', action: 'run'})).toMatch(
      /^!SCHEDULE_ALREADY_RUNNING: /,
    );
    const [schedule] = await listSchedules(database);
    expect(schedule).toMatchObject({project: 'watch_club', ...morning, ...changes, paused: true});
    expect(await call('schedule_control', {schedule: schedule?.id, action: 'resume'})).toMatch(
      /Next run: 20/,
    );

    expect(await call('schedule_delete', {schedule: 'morning'})).toBe(
      'Deleted the schedule morning.',
    );
    expect(await listSchedules(database)).toEqual([]);
  });

  it('refuse a wrong cron and a name in use', async () => {
    await call('schedule_create', morning);
    await call('schedule_create', {...morning, name: 'evening'});

    expect(await call('schedule_create', morning)).toBe(
      '!SCHEDULE_ALREADY_EXISTS: Schedule morning already exists',
    );
    expect(await call('schedule_update', {schedule: 'evening', name: 'morning'})).toMatch(
      /^!SCHEDULE_ALREADY_EXISTS: /,
    );
    expect(await call('schedule_create', {...morning, name: 'a', cron: '99 * * * *'})).toMatch(
      /^!VALIDATION_ERROR: cron: Invalid minute "99"/,
    );
    expect(await call('schedule_create', {...morning, name: 'a', project: 'life'})).toBe(
      '!VALIDATION_ERROR: project: Unknown field',
    );
  });

  it("do not see another project's schedules", async () => {
    const other = await manager.schedules.create({...morning, project: 'life', timeZone: 'UTC'});

    expect(await call('schedule_list')).toBe('The schedules of this project (0)');
    for (const schedule of ['morning', other?.id]) {
      for (const [name, args] of [
        ['schedule_update', {cron: '0 8 * * *'}],
        ['schedule_control', {action: 'run'}],
        ['schedule_delete', {}],
      ] as const) {
        expect(await call(name, {...args, schedule})).toBe(
          `!NOT_FOUND: Schedule ${schedule} not found in this project`,
        );
      }
    }
    expect(await listSchedules(database)).toEqual([other]);
  });
});
