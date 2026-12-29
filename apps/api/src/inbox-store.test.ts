import {
  API_VERSION_HEADER,
  type InboxItem,
  InboxResponseSchema,
  MIN_CLI_VERSION,
  type WorkspaceState,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {adaId, encryptionOptions, projectConfig} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {archiveWorkspace, createWorkspace, retryWorkspace} from './workspace-store.ts';

const HEADERS = {[API_VERSION_HEADER]: MIN_CLI_VERSION};

let database: Database;
let sql: Client;
let app: Hono;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const manager = createTestManager(database, new FakeCluster());
  app = createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  await createProject(database, projectConfig({name: 'life'}));
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

async function readInbox(): Promise<InboxItem[]> {
  const response = await app.request('/v1/inbox', {headers: HEADERS});
  expect(response.status).toBe(200);
  return InboxResponseSchema.parse(await response.json()).items;
}

interface WorkspaceFields {
  state: WorkspaceState;
  agentState?: string;
  waitingFor?: string;
  failureReason?: string;
  lastActiveAt?: string;
  updatedAt?: string;
}

/** Creates a workspace of the project `life` with these columns, and returns its ID. */
async function addWorkspace(name: string, fields: WorkspaceFields): Promise<string> {
  const workspace = await createWorkspace(database, {project: 'life', name}, await adaId(database));
  const id = workspace?.id ?? '';
  await update('Workspace', id, fields);
  return id;
}

async function update(table: 'Project' | 'Workspace', id: string, fields: object): Promise<void> {
  const columns = Object.keys(fields).map((column, index) => `"${column}" = $${index + 2}`);
  await sql.query(`UPDATE "${table}" SET ${columns.join(', ')} WHERE id = $1`, [
    id,
    ...Object.values(fields),
  ]);
}

/** Returns a time on the day of the tests' data. */
function at(hour: number): string {
  return `2026-12-25T${String(hour).padStart(2, '0')}:00:00.000Z`;
}

it('is empty when nothing needs the user', async () => {
  for (const agentState of ['idle', 'working', 'background', 'done', 'error']) {
    await addWorkspace(agentState, {state: 'running', agentState});
  }
  // Pi only waits for an answer in a workspace that runs
  for (const state of ['queued', 'starting', 'sleeping', 'asleep', 'archived'] as const) {
    await addWorkspace(state, {state, agentState: 'waiting', failureReason: 'Old'});
  }

  const response = await app.request('/v1/inbox', {headers: HEADERS});

  expect(await response.json()).toEqual({items: []});
});

it('has the most urgent kind first, then the newest, then the lowest ID', async () => {
  const broken = await createProject(database, projectConfig({name: 'broken'}));
  await update('Project', broken.id, {prepareError: 'npm failed', updatedAt: at(23)});
  const failed = await addWorkspace('failed', {
    state: 'failed',
    failureReason: 'Out of memory',
    updatedAt: at(21),
  });
  const waiting = {state: 'running', agentState: 'waiting', lastActiveAt: at(1)} as const;
  const first = await addWorkspace('first', waiting);
  const second = await addWorkspace('second', waiting);
  const newest = await addWorkspace('newest', {
    ...waiting,
    waitingFor: 'Which year?',
    lastActiveAt: at(2),
  });

  const item = {project: 'life', detail: null};
  expect(await readInbox()).toEqual([
    {
      ...item,
      kind: 'workspace_waiting',
      id: newest,
      name: 'newest',
      detail: 'Which year?',
      since: at(2),
    },
    // Their IDs start with their time of creation
    {...item, kind: 'workspace_waiting', id: first, name: 'first', since: at(1)},
    {...item, kind: 'workspace_waiting', id: second, name: 'second', since: at(1)},
    {
      ...item,
      kind: 'workspace_failed',
      id: failed,
      name: 'failed',
      detail: 'Out of memory',
      since: at(21),
    },
    {
      kind: 'prepare_failed',
      id: broken.id,
      name: 'broken',
      project: 'broken',
      detail: 'npm failed',
      since: at(23),
    },
  ]);
});

it.each([
  ['\n \u001b\r\n\t Fix\tthe\u001b[31m  login \r\nMore', 'Fix the [31m login More'],
  ['🦀'.repeat(200), '🦀'.repeat(120)],
  ['x'.repeat(121), 'x'.repeat(120)],
  [' \r\n\u0007 ', null],
])('shows the question %j as a short line', async (waitingFor, detail) => {
  await addWorkspace('waiting', {state: 'running', agentState: 'waiting', waitingFor});

  expect((await readInbox())[0]?.detail).toBe(detail);
});

it('shows an error with several lines as a short one', async () => {
  const failureReason = `Pod\r\n evicted:\u001b[31m ${'x'.repeat(200)}`;
  await addWorkspace('failed', {state: 'failed', failureReason});

  expect((await readInbox())[0]?.detail).toBe(`Pod evicted: [31m ${'x'.repeat(200)}`.slice(0, 120));
});

it('shows when a workspace failed', async () => {
  await addWorkspace('failed', {state: 'failed', updatedAt: at(3)});

  expect((await readInbox())[0]?.since).toBe(at(3));
});

it('forgets an item once its cause is gone', async () => {
  const broken = await createProject(database, projectConfig({name: 'broken'}));
  await update('Project', broken.id, {prepareError: 'npm failed'});
  const waiting = await addWorkspace('waiting', {state: 'running', agentState: 'waiting'});
  await addWorkspace('retried', {state: 'failed'});
  await addWorkspace('removed', {state: 'failed'});
  const names = async () => (await readInbox()).map(({name}) => name).sort();
  expect(await names()).toEqual(['broken', 'removed', 'retried', 'waiting']);

  await update('Workspace', waiting, {agentState: 'working'});
  expect(await names()).toEqual(['broken', 'removed', 'retried']);
  await retryWorkspace(database, 'retried');
  expect(await names()).toEqual(['broken', 'removed']);
  await archiveWorkspace(database, 'removed');
  expect(await names()).toEqual(['broken']);
  await update('Project', broken.id, {prepareError: null});
  expect(await names()).toEqual([]);
});

it('never shows the tokens of a workspace', async () => {
  const id = await addWorkspace('waiting', {state: 'running', agentState: 'waiting'});
  await update('Workspace', id, {tokenHash: 'secret-hash', previewToken: 'secret-preview'});

  const response = await app.request('/v1/inbox', {headers: HEADERS});

  expect(await response.text()).not.toContain('secret');
});

it('is only for CLIs that are recent enough, on the private listener', async () => {
  expect((await app.request('/v1/inbox')).status).toBe(426);

  const internalApp = createInternalApp({
    database,
    ...encryptionOptions(database),
    github: null,
    podCommands: new PodCommandCoordinator(),
  });
  for (const other of [createApp('public'), internalApp]) {
    expect((await other.request('/v1/inbox', {headers: HEADERS})).status).toBe(404);
  }
});
