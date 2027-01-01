import {execFileSync} from 'node:child_process';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../../test/fake-cluster.ts';
import {Database} from '../database.ts';
import {databaseUrl} from '../db-url.ts';

const PROJECT_ID = '0197f3a0-0000-7000-8000-000000000001';
const SERVICE_ID = '0197f3a0-0000-7000-8000-000000000002';
const WORKSPACE_ID = '0197f3a0-0000-7000-8000-000000000003';
const USER_ID = '0197f3a0-0000-7000-8000-000000000005';

let sql: Client;

/** Inserts a row, with a new ID unless its table has another key, whatever its columns are called. */
async function insert(table: string, row: Record<string, unknown>): Promise<void> {
  const values =
    'provider' in row || table === 'ProjectSecret' ? row : {id: crypto.randomUUID(), ...row};
  const columns = Object.keys(values).map(name => `"${name}"`);
  const parameters = columns.map((_, index) => `$${index + 1}`);
  await sql.query(
    `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${parameters.join(', ')})`,
    Object.values(values),
  );
}

const NOW = new Date();
const RUN_ID = '0197f3a0-0000-7000-8000-000000000004';
const PROJECT = {
  name: 'life',
  cpuRequest: '100m',
  memoryRequest: '128Mi',
  memoryLimit: '1Gi',
  storage: '5Gi',
  createdAt: NOW,
  updatedAt: NOW,
};
const RUN = {preparedRunId: RUN_ID, preparingRunId: RUN_ID, prepareTokenHash: 'hash'};
const SECRET = {projectId: PROJECT_ID, name: 'A', encryptedValue: 'v1:', updatedAt: NOW};
const REPO = {projectId: PROJECT_ID, name: 'app', url: 'https://github.com/nat-e/app', position: 0};
const SERVICE = {projectId: PROJECT_ID, name: 'db', image: 'postgres:18'};
const VARIABLE = {serviceId: SERVICE_ID, name: 'A', value: ''};
const MOUNT = {serviceId: SERVICE_ID, path: '/data', folder: 'data'};
const PREVIEW = {projectId: PROJECT_ID, name: 'web', port: 80};
const USER = {tailscaleLogin: 'ada@example.com', name: 'Ada', createdAt: NOW, updatedAt: NOW};
const SCHEDULE = {
  projectId: PROJECT_ID,
  userId: USER_ID,
  name: 'morning',
  cron: '0 9 * * *',
  prompt: 'Look',
  createdAt: NOW,
  updatedAt: NOW,
};
const EVENT_RULE = {
  projectId: PROJECT_ID,
  userId: USER_ID,
  source: 'linear',
  eventType: 'issue.created',
  label: 'Bug',
  prompt: 'Look',
  createdAt: NOW,
  updatedAt: NOW,
};
const WORKSPACE = {
  projectId: PROJECT_ID,
  userId: USER_ID,
  name: 'fix',
  tokenHash: 'hash',
  previewToken: 'token',
  lastActiveAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
};
const OTHER_WORKSPACE = {...WORKSPACE, name: 'a', tokenHash: null, previewToken: 'a'};
const BRANCH = {workspaceId: WORKSPACE_ID, repo: 'app', branch: 'sofa/fix'};
const PROVIDER_TOKEN = {
  provider: 'openai',
  encryptedBlob: 'v1:',
  expiresAt: NOW,
  revision: RUN_ID,
  updatedAt: NOW,
};
const LINK = {
  workspaceId: WORKSPACE_ID,
  source: 'github',
  externalId: 'nat-e/app#1',
  createdAt: NOW,
  updatedAt: NOW,
};
const EVENT = {dedupKey: 'private:1', source: 'custom', eventType: 'a', receivedAt: NOW};
const MESSAGE = {workspaceId: WORKSPACE_ID, text: 'Do it', createdAt: NOW};

beforeEach(async () => {
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();

  await insert('Project', {id: PROJECT_ID, ...PROJECT, ...RUN});
  await insert('ProjectSecret', SECRET);
  await insert('Repo', REPO);
  await insert('Service', {id: SERVICE_ID, ...SERVICE});
  await insert('ServiceVariable', VARIABLE);
  await insert('ServiceMount', MOUNT);
  await insert('Preview', PREVIEW);
  await insert('User', {id: USER_ID, ...USER});
  await insert('Schedule', SCHEDULE);
  await insert('EventRule', EVENT_RULE);
  await insert('Workspace', {id: WORKSPACE_ID, ...WORKSPACE});
  await insert('WorkspaceBranch', BRANCH);
  await insert('WorkspaceLink', LINK);
  await insert('Message', MESSAGE);
  await insert('ReceivedEvent', EVENT);
});

afterEach(() => sql.end());

it.each([
  ['Project', {...PROJECT, name: 'a', maxWorkspaces: 0}, 'project_max_workspaces_positive'],
  ['Repo', {...REPO, name: 'a', position: -1}, 'repo_position_non_negative'],
  ['Repo', {...REPO, name: 'a', position: 1, access: 'direct'}, 'Repo_access_check'],
  ['Preview', {...PREVIEW, name: 'a', port: 0}, 'preview_port_range'],
  ['Preview', {...PREVIEW, name: 'a', port: 65_536}, 'preview_port_range'],
  ['Project', PROJECT, 'Project_name_key'],
  ['Project', {...PROJECT, name: 'a', prepareRequest: 'partial'}, 'Project_prepareRequest_check'],
  ['Project', {...PROJECT, name: 'a', preparedRunId: RUN_ID}, 'Project_preparedRunId_key'],
  ['Project', {...PROJECT, name: 'a', preparingRunId: RUN_ID}, 'Project_preparingRunId_key'],
  ['Project', {...PROJECT, name: 'a', prepareTokenHash: 'hash'}, 'Project_prepareTokenHash_key'],
  ['ProjectSecret', SECRET, 'ProjectSecret_pkey'],
  ['Repo', {...REPO, position: 1}, 'Repo_projectId_name_key'],
  ['Repo', {...REPO, name: 'a'}, 'Repo_projectId_position_key'],
  ['Service', SERVICE, 'Service_projectId_name_key'],
  ['ServiceVariable', VARIABLE, 'ServiceVariable_serviceId_name_key'],
  ['ServiceMount', MOUNT, 'ServiceMount_serviceId_path_key'],
  ['Preview', {...PREVIEW, port: 81}, 'Preview_projectId_name_key'],
  ['Preview', {...PREVIEW, name: 'a'}, 'Preview_projectId_port_key'],
  ['Schedule', SCHEDULE, 'Schedule_projectId_name_key'],
  ['Schedule', {...SCHEDULE, name: 'a', projectId: SERVICE_ID}, 'Schedule_projectId_fkey'],
  ['Schedule', {...SCHEDULE, name: 'a', userId: SERVICE_ID}, 'Schedule_userId_fkey'],
  ['Schedule', {...SCHEDULE, name: 'a', userId: null}, '"userId"'],
  ['Workspace', {...OTHER_WORKSPACE, version: 0}, 'workspace_version_positive'],
  ['Workspace', {...OTHER_WORKSPACE, state: 'stopped'}, 'Workspace_state_check'],
  ['Workspace', {...OTHER_WORKSPACE, agentState: 'busy'}, 'Workspace_agentState_check'],
  ['Workspace', {...OTHER_WORKSPACE, name: 'fix'}, 'Workspace_name_key'],
  ['Workspace', {...OTHER_WORKSPACE, tokenHash: 'hash'}, 'Workspace_tokenHash_key'],
  ['Workspace', {...OTHER_WORKSPACE, previewToken: 'token'}, 'Workspace_previewToken_key'],
  ['Workspace', {...OTHER_WORKSPACE, projectId: SERVICE_ID}, 'Workspace_projectId_fkey'],
  ['Workspace', {...OTHER_WORKSPACE, userId: SERVICE_ID}, 'Workspace_userId_fkey'],
  ['Workspace', {...OTHER_WORKSPACE, userId: null}, '"userId"'],
  ['WorkspaceBranch', BRANCH, 'WorkspaceBranch_workspaceId_repo_key'],
  ['Message', {...MESSAGE, workspaceId: SERVICE_ID}, 'Message_workspaceId_fkey'],
  ['EventRule', {...EVENT_RULE, label: 'bug'}, 'event_rule_unique_'],
  ['EventRule', {...EVENT_RULE, label: 'a', source: 'gitlab'}, 'EventRule_source_check'],
  ['EventRule', {...EVENT_RULE, label: 'a', projectId: SERVICE_ID}, 'EventRule_projectId_fkey'],
  ['EventRule', {...EVENT_RULE, label: 'a', userId: SERVICE_ID}, 'EventRule_userId_fkey'],
  ['EventRule', {...EVENT_RULE, label: 'a', userId: null}, '"userId"'],
  ['WorkspaceLink', LINK, 'workspace_link_open_'],
  ['WorkspaceLink', {...LINK, source: 'gitlab'}, 'WorkspaceLink_source_check'],
  ['WorkspaceLink', {...LINK, workspaceId: SERVICE_ID, externalId: 'a'}, 'workspaceId_fkey'],
  ['ReceivedEvent', EVENT, 'ReceivedEvent_dedupKey_key'],
  ['ProviderToken', {...PROVIDER_TOKEN, provider: 'mistral'}, 'provider_token_provider_valid'],
])('refuses the %s %j', async (table, row, constraint) => {
  await expect(insert(table, row)).rejects.toThrow(constraint);
});

it('stores a mount without a folder', async () => {
  await insert('ServiceMount', {...MOUNT, path: '/run', folder: null});
});

it('creates a workspace that is queued', async () => {
  const {rows} = await sql.query(
    'SELECT state, "agentState", "wakeRequested", version FROM "Workspace"',
  );

  expect(rows).toEqual([{state: 'queued', agentState: 'idle', wakeRequested: false, version: 1}]);
});

it('creates a schedule that is active, in UTC', async () => {
  const {rows} = await sql.query('SELECT "timeZone", paused, "lastRunAt" FROM "Schedule"');

  expect(rows).toEqual([{timeZone: 'UTC', paused: false, lastRunAt: null}]);
});

it('gives the schedules of two projects the same name', async () => {
  const projectId = '0197f3a0-0000-7000-8000-000000000006';
  await insert('Project', {...PROJECT, id: projectId, name: 'media'});

  await insert('Schedule', {...SCHEDULE, projectId});
});

it('has one rule without a label for the same events, next to those with one', async () => {
  const unlabeled = {...EVENT_RULE, label: null};
  await insert('EventRule', unlabeled);
  await insert('EventRule', {...EVENT_RULE, label: 'chore'});

  await expect(insert('EventRule', unlabeled)).rejects.toThrow('event_rule_unique_');
  await insert('EventRule', {...unlabeled, eventType: 'issue.updated'});
  const projectId = '0197f3a0-0000-7000-8000-000000000006';
  await insert('Project', {...PROJECT, id: projectId, name: 'media'});
  await insert('EventRule', {...unlabeled, projectId});
});

it.each(['Workspace', 'Schedule', 'EventRule'])('keeps a user who has a %s', async table => {
  const others = ['Workspace', 'Schedule', 'EventRule'].filter(other => other !== table);
  for (const other of others) {
    await sql.query(`DELETE FROM "${other}"`);
  }
  await expect(sql.query('DELETE FROM "User"')).rejects.toThrow(`${table}_userId_fkey`);

  await sql.query(`DELETE FROM "${table}"`);
  await sql.query('DELETE FROM "User"');
});

it('links a thing again once its link is closed', async () => {
  await sql.query('UPDATE "WorkspaceLink" SET "closedAt" = now()');

  await insert('WorkspaceLink', LINK);
  await insert('WorkspaceLink', {...LINK, source: 'custom'});
  await expect(insert('WorkspaceLink', LINK)).rejects.toThrow('workspace_link_open_');
});

it('creates a message that waits', async () => {
  const {rows} = await sql.query('SELECT text, "deliveredAt" FROM "Message"');

  expect(rows).toEqual([{text: 'Do it', deliveredAt: null}]);
});

it('keeps a project that has a workspace', async () => {
  await expect(sql.query('DELETE FROM "Project"')).rejects.toThrow('Workspace_projectId_fkey');
});

it.each(['WorkspaceBranch', 'WorkspaceLink', 'Message'])(
  'deletes the rows of %s with their workspace',
  async table => {
    expect((await sql.query(`SELECT FROM "${table}"`)).rowCount).toBe(1);

    await sql.query('DELETE FROM "Workspace"');

    expect((await sql.query(`SELECT FROM "${table}"`)).rowCount).toBe(0);
  },
);

it('deletes the config of a project with it', async () => {
  await sql.query('DELETE FROM "Workspace"');
  await sql.query('DELETE FROM "Project"');

  const tables = [
    'ProjectSecret',
    'Repo',
    'Service',
    'ServiceVariable',
    'ServiceMount',
    'Preview',
    'Schedule',
    'EventRule',
  ];
  for (const table of tables) {
    const {rowCount} = await sql.query(`SELECT FROM "${table}"`);
    expect(rowCount, table).toBe(0);
  }
});

it('stores one login for each provider, which works at first', async () => {
  await insert('ProviderToken', PROVIDER_TOKEN);

  await expect(insert('ProviderToken', PROVIDER_TOKEN)).rejects.toThrow('ProviderToken_pkey');
  const {rows} = await sql.query('SELECT "needsLogin", "lastError" FROM "ProviderToken"');
  expect(rows).toEqual([{needsLogin: false, lastError: null}]);
});

it('stores no JSON but the settings of users, in the order in which they wrote them', async () => {
  const {rows} = await sql.query(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('json', 'jsonb')`,
  );

  // `jsonb` would sort the keys
  expect(rows).toEqual([{table_name: 'User', column_name: 'settings', data_type: 'json'}]);
});

it('matches the contract, and can migrate again, next to the tables of the jobs', async () => {
  const database = new Database(databaseUrl());
  const manager = createTestManager(database, new FakeCluster());
  await manager.start();
  await manager.stop();
  await database.close();
  expect((await sql.query('SELECT FROM pgboss.queue')).rowCount).toBeGreaterThan(0);

  // Both throw when they fail
  execFileSync('prisma', ['db', 'verify'], {stdio: 'pipe'});
  execFileSync('prisma', ['db', 'migrate', '--no-advance-ref'], {stdio: 'pipe'});
});

/**
 * Runs `test` with a new database that has the migrations up to this one, and what adds the others, or
 * those up to another one.
 */
async function withOldDatabase(
  lastMigration: string,
  test: (old: Client, migrate: (lastMigration?: string) => void) => Promise<void>,
): Promise<void> {
  const name = `sofa_test_old_${process.pid}`;
  const url = new URL(databaseUrl());
  url.pathname = name;
  const migrate = (...args: string[]) => {
    execFileSync('prisma', ['db', 'migrate', '--no-advance-ref', ...args], {
      stdio: 'pipe',
      env: {...process.env, DATABASE_URL: url.href},
    });
  };
  await sql.query(`CREATE DATABASE ${name}`);
  const old = new Client({connectionString: url.href});
  try {
    migrate('--to', lastMigration);
    await old.connect();
    await test(old, (nextMigration?: string) => {
      migrate(...(nextMigration === undefined ? [] : ['--to', nextMigration]));
    });
  } finally {
    await old.end();
    await sql.query(`DROP DATABASE ${name} WITH (FORCE)`);
  }
}

it('migrates workspaces that have run, so that they never start from a prepared copy', async () => {
  await withOldDatabase('20261225T2302_add_sleep_wake_and_messages', async (old, migrate) => {
    await old.query(
      `INSERT INTO "Project" (id, name, "createdAt", "updatedAt")
       VALUES ('${PROJECT_ID}', 'life', now(), now())`,
    );
    await old.query(
      `INSERT INTO "Workspace"
         (id, "projectId", name, state, "previewToken", "lastActiveAt", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), '${PROJECT_ID}', state, state, state, now(), '2026-01-01', now()
       FROM unnest(ARRAY['queued', 'starting', 'running', 'sleeping', 'asleep', 'failed']) state`,
    );

    migrate('20261226T0725_add_prepared_copies');

    const {rows} = await old.query(
      `SELECT state FROM "Workspace" WHERE "firstStartedAt" = "createdAt" ORDER BY state`,
    );
    expect(rows.map(({state}) => state)).toEqual(['asleep', 'running', 'sleeping']);
  });
});

it('gives projects the resources of their size, and does not change when they were edited', async () => {
  const lastMigration = '20261226T1052_add_limits_and_auto_wake_tracking';
  await withOldDatabase(lastMigration, async (old, migrate) => {
    const updatedAt = new Date('2026-01-01T00:00:00Z');
    await old.query(
      `INSERT INTO "Project" (id, name, size, "createdAt", "updatedAt")
       SELECT gen_random_uuid(), size, size, $1, $1 FROM unnest(ARRAY['small', 'large']) size`,
      [updatedAt],
    );
    await old.query('INSERT INTO "Settings" (paused, "updatedAt") VALUES (true, now())');

    migrate();

    const {rows} = await old.query(
      `SELECT name, "cpuRequest", "memoryRequest", "cpuLimit", "memoryLimit", storage, "updatedAt"
       FROM "Project" ORDER BY name DESC`,
    );
    expect(rows).toEqual([
      {
        name: 'small',
        cpuRequest: '100m',
        memoryRequest: '128Mi',
        cpuLimit: null,
        memoryLimit: '1Gi',
        storage: '5Gi',
        updatedAt,
      },
      {
        name: 'large',
        cpuRequest: '250m',
        memoryRequest: '256Mi',
        cpuLimit: null,
        memoryLimit: '8Gi',
        storage: '25Gi',
        updatedAt,
      },
    ]);
  });
});

describe('the migration to one kind of workspace', () => {
  const lastMigration = '20261228T1520_add_github_logins';

  /** Stores a workspace before the migration, with a message. */
  async function addOldWorkspace(
    old: Client,
    name: string,
    fields: {kind: string; state: string; userId: string | null},
  ): Promise<void> {
    const {rows} = await old.query(
      `INSERT INTO "Workspace"
         (id, "projectId", name, "previewToken", kind, state, "userId", prompt, "lastActiveAt",
          "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), $1, $2, $2, $3, $4, $5, 'Look', now(), now(), now())
       RETURNING id`,
      [PROJECT_ID, name, fields.kind, fields.state, fields.userId],
    );
    await old.query(
      `INSERT INTO "Message" (id, "workspaceId", text, "createdAt")
       VALUES (gen_random_uuid(), $1, 'Hello', now())`,
      [rows[0].id],
    );
  }

  /** Stores a user, and a project with a Metorial URL and workspaces that can be migrated. */
  async function fillOldDatabase(old: Client): Promise<void> {
    await old.query(
      `INSERT INTO "User" (id, "tailscaleLogin", name, "createdAt", "updatedAt")
       VALUES ($1, 'ada@example.com', 'Ada', now(), now())`,
      [USER_ID],
    );
    await old.query(
      `INSERT INTO "Project"
         (id, name, "cpuRequest", "memoryRequest", "memoryLimit", storage, "writeToolsUrl",
          "createdAt", "updatedAt")
       VALUES ($1, 'life', '1', '1Gi', '1Gi', '5Gi', 'https://metorial.example', now(), now())`,
      [PROJECT_ID],
    );
    await addOldWorkspace(old, 'old-job', {kind: 'job', state: 'archived', userId: null});
    await addOldWorkspace(old, 'old-task', {kind: 'task', state: 'archived', userId: null});
    await old.query(
      `UPDATE "Workspace" SET "proposedByWorkspaceId" =
         (SELECT id FROM "Workspace" WHERE name = 'old-job') WHERE name = 'old-task'`,
    );
    await addOldWorkspace(old, 'old-of-ada', {kind: 'desk', state: 'archived', userId: USER_ID});
    await addOldWorkspace(old, 'of-ada', {kind: 'task', state: 'asleep', userId: USER_ID});
  }

  it('only deletes the archived workspaces without a user, and keeps the Metorial URL', async () => {
    await withOldDatabase(lastMigration, async (old, migrate) => {
      await fillOldDatabase(old);

      migrate();

      const workspaces = await old.query('SELECT name FROM "Workspace" ORDER BY name');
      expect(workspaces.rows).toEqual([{name: 'of-ada'}, {name: 'old-of-ada'}]);
      expect((await old.query('SELECT FROM "Message"')).rowCount).toBe(2);
      const projects = await old.query('SELECT "metorialUrl" FROM "Project"');
      expect(projects.rows).toEqual([{metorialUrl: 'https://metorial.example'}]);
    });
  });

  it.each<[string, (old: Client) => Promise<unknown>]>([
    ...['queued', 'running', 'asleep', 'failed'].map(
      (state): [string, (old: Client) => Promise<unknown>] => [
        `a workspace that is ${state}`,
        old => addOldWorkspace(old, 'open', {kind: 'job', state, userId: null}),
      ],
    ),
    [
      'a schedule',
      old =>
        old.query(
          `INSERT INTO "Schedule" (id, "projectId", name, cron, prompt, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1, 'daily', '0 9 * * *', 'Look', now(), now())`,
          [PROJECT_ID],
        ),
    ],
    [
      'an event rule',
      old =>
        old.query(
          `INSERT INTO "EventRule"
             (id, "projectId", source, "eventType", prompt, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1, 'linear', 'issue.created', 'Look', now(), now())`,
          [PROJECT_ID],
        ),
    ],
  ])('fails and changes nothing if %s has no user', async (_name, add) => {
    await withOldDatabase(lastMigration, async (old, migrate) => {
      await fillOldDatabase(old);
      await add(old);
      const read = async () => (await old.query('SELECT * FROM "Workspace" ORDER BY id')).rows;
      const before = await read();

      expect(() => {
        migrate();
      }).toThrow('"userId"');

      expect(await read()).toEqual(before);
    });
  });
});
