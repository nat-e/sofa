import {WORKSPACE_TOOLS, type WorkspaceState} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {adaId, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createProject, setProjectPaused} from './project-store.ts';
import {listSchedules} from './schedule-store.ts';
import type {Tool, ToolResult} from './tool-answers.ts';
import {
  createWorkspace,
  findWorkspace,
  listPendingMessages,
  listWorkspaces,
} from './workspace-store.ts';
import {createWorkspaceTools} from './workspace-tools.ts';

let database: Database;
let sql: Client;
let manager: TestManager;
let tools: Tool[];
let callerId: string;
let projectId: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  manager = createTestManager(database, new FakeCluster());
  tools = createWorkspaceTools({database, workspaces: manager, schedules: manager.schedules});

  ({id: projectId} = await createProject(
    database,
    projectConfig({
      name: 'watch_club',
      repos: [{name: 'app', url: 'https://github.com/nat-e/app.git'}],
    }),
  ));
  await createProject(database, projectConfig({name: 'life'}));
  callerId = await add('caller', {state: 'running'});
});

afterEach(async () => {
  await manager.stop();
  await database.close();
  await sql.end();
});

async function setState(name: string, state: WorkspaceState): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE name = $1', [name, state]);
}

/** Creates a workspace in this state, and returns its ID. */
async function add(
  name: string,
  {project = 'watch_club', state = 'asleep'}: {project?: string; state?: WorkspaceState} = {},
): Promise<string> {
  const workspace = await createWorkspace(
    database,
    {project, name, prompt: `Do ${name}`},
    await adaId(database),
  );
  await setState(name, state);
  return workspace?.id ?? '';
}

async function stateOf(name: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, name))?.state;
}

/** Calls a tool as the workspace `caller` of Watch Club, and returns the result. */
async function callTool(name: string, args: object = {}): Promise<ToolResult> {
  const result = await tools
    .find(tool => tool.name === name)
    ?.execute(args, {
      ...{workspaceId: callerId, workspaceName: 'caller', projectId, projectName: 'watch_club'},
      userId: await adaId(database),
      signal: new AbortController().signal,
    });
  if (!result) {
    throw new Error(`There is no tool ${name}`);
  }
  return result;
}

/** Calls a tool, and returns its text. That of a refusal starts with `!`. */
async function call(name: string, args: object = {}): Promise<string> {
  const {content, isError} = await callTool(name, args);
  const text = content.map(block => (block.type === 'text' ? block.text : '')).join('');
  return isError ? `!${text}` : text;
}

it('has all the tools of the contract', () => {
  expect(tools).toMatchObject(Object.values(WORKSPACE_TOOLS));
});

it('gives the log IDs and codes, but not what was said', async () => {
  const id = await add('fix');

  const read = await callTool('workspace_read', {workspace: 'fix'});
  expect(read.logFields).toEqual({targetWorkspaceId: id, outcome: 'OK'});
  const missing = await callTool('workspace_read', {workspace: 'secret-name'});
  expect(missing.logFields).toEqual({outcome: 'NOT_FOUND'});
  const invalid = await callTool('workspace_start', {prompt: 'Fix it', name: 'secret-Name'});
  expect(invalid.logFields).toEqual({outcome: 'VALIDATION_ERROR'});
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

    const names = ['broken', 'fix', 'caller', 'gone', 'taxes'].join('|');
    expect(text.match(new RegExp(`^(${names}): .*$`, 'gm'))).toEqual([
      'broken: failed',
      'fix: running, its agent is waiting',
      'caller: running, its agent is idle',
    ]);
    expect(text).toContain('newest first (3)');
    expect(text).toContain('Waits for an answer to: Deploy?');
    expect(text).toContain('Failed: Out of memory');
    expect(text).toContain('Branch: sofa/fix (app)');
    expect(await call('workspace_list', {includeArchived: true})).toContain('gone: archived');
  });

  it('says how many there are when it does not show them all', async () => {
    await add('fix');
    await add('taxes', {project: 'life'});

    const text = await call('workspace_list', {limit: 1});

    expect(text).toContain('newest first (1 of 2)');
    expect(text).toContain('fix: ');
    expect(text).not.toContain('caller');
  });
});

describe('workspace_read', () => {
  it('shows the last answer and the messages, with the prompt as the first one', async () => {
    const id = await add('fix');
    await sql.query(`UPDATE "Workspace" SET "lastOutput" = 'It works now' WHERE name = 'fix'`);
    await call('workspace_message', {workspace: 'fix', text: 'And test it'});
    await sql.query('UPDATE "Message" SET "deliveredAt" = now()');
    await call('workspace_message', {workspace: 'fix', text: 'Then merge it'});

    const text = await call('workspace_read', {workspace: id});

    expect(text).toContain('# Last answer of its agent\n\nIt works now\n');
    expect(text).toContain('(all, oldest first)');
    expect(text).toMatch(
      /, delivered\]\nDo fix\n\n\[.*, delivered\]\nAnd test it\n\n\[.*, not delivered yet\]\nThen merge it$/,
    );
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
    expect(text).toContain('(latest 20 of 26, oldest first)');
  });

  it('cuts long texts, and says so', async () => {
    const id = await add('fix');
    await sql.query('UPDATE "Workspace" SET "lastOutput" = $1', ['a'.repeat(4_000)]);
    for (let index = 1; index <= 20; index++) {
      await sql.query(
        `INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
         VALUES (gen_random_uuid(), $1, $2, now() + $3 * interval '1 second')`,
        [id, index === 19 ? '🙂'.repeat(1_000) : `${index} ${'b'.repeat(2_000)}`, index],
      );
    }

    const text = await call('workspace_read', {workspace: 'fix'});

    expect(text.length).toBeLessThanOrEqual(16_000);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain('🙂… [cut, 2000 characters in all]');
    expect(text).toContain('a'.repeat(4_000));
    expect(text).toMatch(/\(latest \d+ of 21, oldest first\)/);
    // The latest one comes last
    expect(text).toMatch(/\n20 b+… \[cut, 2003 characters in all\]$/);
  });
});

describe('workspace_start', () => {
  it('creates a workspace in the project of the caller', async () => {
    const text = await call('workspace_start', {prompt: 'Fix the login', name: 'login'});

    expect(text).toContain('login: queued');
    expect(await findWorkspace(database, 'login')).toMatchObject({
      project: 'watch_club',
      state: 'queued',
      branches: [{repo: 'app', branch: 'sofa/login'}],
    });
  });

  it.each(['project', 'user'])('refuses a %s', async field => {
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
});

describe('workspace_message', () => {
  it('wakes the workspace, which then gets the message', async () => {
    const id = await add('fix');

    expect(await call('workspace_message', {workspace: 'fix', text: 'And test it'})).toContain(
      'Stored the message',
    );

    expect(await stateOf('fix')).toBe('queued');
    const messages = await listPendingMessages(database, id);
    expect(messages.map(({text}) => text)).toEqual(['Do fix', 'And test it']);
  });

  it('refuses to wake it while the project is paused', async () => {
    const id = await add('fix');
    await setProjectPaused(database, 'watch_club', /* paused= */ true);

    expect(await call('workspace_message', {workspace: 'fix', text: 'Hi'})).toMatch(
      /^!PROJECT_PAUSED: /,
    );
    expect(await listPendingMessages(database, id)).toHaveLength(1);
  });

  it('refuses to message the caller itself', async () => {
    for (const workspace of ['caller', callerId]) {
      expect(await call('workspace_message', {workspace, text: 'Hi'})).toMatch(
        /^!CANNOT_MESSAGE_SELF: /,
      );
    }
  });
});

it('wakes a workspace without a message', async () => {
  await add('fix');

  expect(await call('workspace_wake', {workspace: 'fix'})).toContain('fix: queued');
  expect(await stateOf('fix')).toBe('queued');
});

it.each(['failed', 'archived'] as const)(
  'refuses to message or wake a workspace that is %s, even before a pause',
  async state => {
    await add('other', {state});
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
    expect(await call('schedule_control', {schedule: 'morning', action: 'run'})).toMatch(
      /\nmorning-[0-9a-f]{8}: queued\n/,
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
    const other = await manager.schedules.create(
      {...morning, project: 'life', timeZone: 'UTC'},
      await adaId(database),
    );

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
