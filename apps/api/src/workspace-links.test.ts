import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type Workspace,
  type WorkspaceLink,
  type WorkspaceLinkInput,
  WorkspaceLinkSchema,
  WorkspaceSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {archiveFailedJob, completeAutonomousWorkspace} from './workspace-store.ts';

const PULL_REQUEST: WorkspaceLinkInput = {source: 'github', externalId: 'nat-e/app#1'};
const ISSUE: WorkspaceLinkInput = {source: 'linear', externalId: 'INF-75'};
const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';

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
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    podCommands: new PodCommandCoordinator(),
    version: 'dev',
  });
  await createProject(database, projectConfig({name: 'life'}));
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

/** Sends a request about workspaces as the CLI, and checks the status of its answer. */
async function request(
  method: string,
  path: string,
  status: number,
  body?: unknown,
): Promise<unknown> {
  const response = await app.request(`/v1/workspaces${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(status);
  return response.json();
}

async function create(name: string, links?: WorkspaceLinkInput[]): Promise<Workspace> {
  return WorkspaceSchema.parse(await request('POST', '', 201, {project: 'life', name, links}));
}

async function link(name: string, input: WorkspaceLinkInput): Promise<WorkspaceLink> {
  return WorkspaceLinkSchema.parse(await request('POST', `/${name}/links`, 201, input));
}

/** Returns the open links that the API shows for a workspace. */
async function openLinks(name: string): Promise<WorkspaceLink[]> {
  return WorkspaceSchema.parse(await request('GET', `/${name}`, 200)).links;
}

async function setWorkspace(name: string, columns: string): Promise<void> {
  await sql.query(`UPDATE "Workspace" SET ${columns} WHERE name = $1`, [name]);
}

describe('a new workspace', () => {
  it('has the links that it was created with', async () => {
    const {id, links} = await create('taxes', [ISSUE, PULL_REQUEST]);

    expect(links).toEqual([
      {
        ...PULL_REQUEST,
        id: expect.any(String),
        workspaceId: id,
        closedAt: null,
        createdAt: expect.any(String),
      },
      {
        ...ISSUE,
        id: expect.any(String),
        workspaceId: id,
        closedAt: null,
        createdAt: expect.any(String),
      },
    ]);
    expect(await openLinks('taxes')).toEqual(links);
  });

  it('is not created when another one has its link, whether or not it has a name', async () => {
    await create('taxes', [PULL_REQUEST]);

    for (const name of ['other', undefined]) {
      expect(
        await request('POST', '', 409, {project: 'life', name, links: [ISSUE, PULL_REQUEST]}),
      ).toMatchObject({
        error: {
          code: 'WORKSPACE_LINK_ALREADY_OPEN',
          message: 'A workspace already has an open link to github:nat-e/app#1',
        },
      });
    }
    expect((await sql.query('SELECT FROM "Workspace"')).rowCount).toBe(1);
    expect((await sql.query('SELECT FROM "WorkspaceLink"')).rowCount).toBe(1);
  });

  it('is created once by many requests with the same links', async () => {
    const statuses = await Promise.all(
      Array.from({length: 8}, async (_, index) => {
        const links = index % 2 === 0 ? [ISSUE, PULL_REQUEST] : [PULL_REQUEST, ISSUE];
        const response = await app.request('/v1/workspaces', {
          method: 'POST',
          headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
          body: JSON.stringify({project: 'life', name: `taxes-${index}`, links}),
        });
        return response.status;
      }),
    );

    expect(statuses.toSorted((a, b) => a - b)).toEqual([201, ...Array(7).fill(409)]);
  });

  it('is refused with the same link twice', async () => {
    const links = [PULL_REQUEST, {...PULL_REQUEST, externalId: 'Nat-E/App#1'}];

    expect(await request('POST', '', 400, {project: 'life', links})).toMatchObject({
      error: {details: [{path: 'links.1', message: 'Duplicate link github:nat-e/app#1'}]},
    });
  });
});

describe('POST /v1/workspaces/:idOrName/links', () => {
  it('links a workspace, by name or ID, after its other links', async () => {
    const {id} = await create('taxes');

    const first = await link('taxes', {...ISSUE, externalId: 'inf-75'});
    const second = await link(id, PULL_REQUEST);

    expect(first).toMatchObject({...ISSUE, workspaceId: id, closedAt: null});
    expect(await openLinks('taxes')).toEqual([first, second]);
  });

  it('refuses what is linked already, to another workspace or this one', async () => {
    await create('taxes', [PULL_REQUEST]);
    await create('other');

    for (const name of ['taxes', 'other']) {
      expect(await request('POST', `/${name}/links`, 409, PULL_REQUEST)).toMatchObject({
        error: {code: 'WORKSPACE_LINK_ALREADY_OPEN'},
      });
    }
  });

  it('refuses a workspace that was removed, a job and a triage', async () => {
    await create('taxes');

    for (const [columns, code] of [
      [`kind = 'job'`, 'WORKSPACE_NOT_MESSAGEABLE'],
      [`kind = 'triage'`, 'WORKSPACE_NOT_MESSAGEABLE'],
      [`state = 'archived'`, 'WORKSPACE_ARCHIVED'],
    ] as const) {
      await setWorkspace('taxes', columns);
      expect(await request('POST', '/taxes/links', 409, ISSUE)).toMatchObject({error: {code}});
    }
  });

  it('refuses an ID that the source cannot have, and a missing workspace', async () => {
    await create('taxes');

    expect(
      await request('POST', '/taxes/links', 400, {source: 'github', externalId: 'INF-75'}),
    ).toMatchObject({error: {code: 'VALIDATION_ERROR', details: [{path: 'externalId'}]}});
    await request('POST', '/missing/links', 404, ISSUE);
  });
});

describe('DELETE /v1/workspaces/:idOrName/links/:linkId', () => {
  it('closes a link, once', async () => {
    await create('taxes');
    const {id} = await link('taxes', ISSUE);

    const closed = WorkspaceLinkSchema.parse(await request('DELETE', `/taxes/links/${id}`, 200));

    expect(closed.closedAt).not.toBeNull();
    expect(await openLinks('taxes')).toEqual([]);
    expect(await request('DELETE', `/taxes/links/${id}`, 200)).toEqual(closed);
    await create('other', [ISSUE]);
  });

  it('answers with 404 for a link of another workspace, or none', async () => {
    const {links} = await create('taxes', [ISSUE]);
    await create('other');

    await request('DELETE', `/other/links/${links[0]?.id}`, 404);
    await request('DELETE', `/taxes/links/${UNKNOWN_ID}`, 404);
    await request('DELETE', '/taxes/links/1', 404);
    await request('DELETE', `/missing/links/${links[0]?.id}`, 404);
    expect(await openLinks('taxes')).toEqual(links);
  });
});

describe('the links of a workspace are closed', () => {
  it('when it is removed', async () => {
    await create('taxes', [ISSUE, PULL_REQUEST]);

    expect(await request('DELETE', '/taxes', 200)).toMatchObject({state: 'archived', links: []});

    await create('other', [ISSUE, PULL_REQUEST]);
  });

  it('when it is a job that succeeds', async () => {
    const {id} = await create('taxes', [ISSUE]);
    await setWorkspace('taxes', `kind = 'job', state = 'running', "tokenHash" = 'hash'`);

    expect(await completeAutonomousWorkspace(database, {id, tokenHash: 'other'})).toBe(false);
    expect(await openLinks('taxes')).toHaveLength(1);
    expect(await completeAutonomousWorkspace(database, {id, tokenHash: 'hash'})).toBe(true);

    expect(await openLinks('taxes')).toEqual([]);
  });

  it('when it is a job that failed long ago', async () => {
    const {id} = await create('taxes', [ISSUE]);
    await setWorkspace('taxes', `kind = 'job', state = 'failed'`);

    expect(await archiveFailedJob(database, {id, version: 2})).toBe(false);
    expect(await openLinks('taxes')).toHaveLength(1);
    expect(await archiveFailedJob(database, {id, version: 1})).toBe(true);

    expect(await openLinks('taxes')).toEqual([]);
  });
});
