import {ProjectConfigSchema} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {FakeMetorial} from '../test/fake-metorial.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {createOutpost, type Outpost} from './outpost.ts';
import {requestPrepare} from './prepare-store.ts';
import {PrivateToolRegistry} from './private-tools.ts';
import {createProject} from './project-store.ts';
import {WorkspaceSyncCoordinator} from './sync.ts';
import {hashToken} from './token.ts';
import {createWorkspace, fillSlots, issueToken} from './workspace-store.ts';

const LIST = {jsonrpc: '2.0', id: 1, method: 'tools/list'};

let database: Database;
let sql: Client;
let metorial: FakeMetorial;
let outpost: Outpost | null;
let app: Hono;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  metorial = await FakeMetorial.start();
  outpost = createOutpost(metorial.env, new PrivateToolRegistry());
  app = createTestApp(outpost);

  await createProject(database, ProjectConfigSchema.parse({name: 'life', setupCommand: 'make'}));
  await setToolsUrl('writeToolsUrl', `${metorial.origin}/connect/magic/life`);
  const workspace = await createWorkspace(database, {project: 'life'});
  await fillSlots(database, async () => undefined);
  token = (workspace && (await issueToken(database, {id: workspace.id, version: 2}))) ?? '';
});

afterEach(async () => {
  await outpost?.close();
  metorial.close();
  await database.close();
  await sql.end();
});

function createTestApp(appOutpost: Outpost | null): Hono {
  return createInternalApp({
    database,
    workspaces: createTestManager(database, new FakeCluster()),
    syncs: new WorkspaceSyncCoordinator(),
    github: null,
    outpost: appOutpost,
  });
}

async function setToolsUrl(column: 'readToolsUrl' | 'writeToolsUrl', url: string | null) {
  await sql.query(`UPDATE "Project" SET "${column}" = $1`, [url]);
}

async function request(method = 'POST', bearer: string | null = token, target = app) {
  const response = await target.request('/internal/mcp', {
    method,
    headers: bearer === null ? {} : {authorization: `Bearer ${bearer}`},
    ...(method === 'POST' ? {body: JSON.stringify(LIST)} : {}),
  });
  const body = await response.json().catch(() => null);
  return {status: response.status, code: body?.error?.code, headers: response.headers, body};
}

async function startOutpost(): Promise<void> {
  outpost?.start();
  await vi.waitFor(async () => {
    expect((await request()).code).not.toBe('TOOLS_UNAVAILABLE');
  });
}

it("answers a workspace with its project's tools", async () => {
  metorial.toolPages = [['github_search']];
  await startOutpost();

  expect(await request()).toMatchObject({
    status: 200,
    body: {id: 1, result: {tools: [{name: 'github_search'}]}},
  });
  expect(JSON.stringify(metorial.requests)).not.toContain(token);
});

describe('the token', () => {
  it.each(['sleeping', 'asleep', 'failed', 'archived', 'queued'])(
    'is refused to a workspace that is %s',
    async state => {
      await sql.query('UPDATE "Workspace" SET state = $1', [state]);
      expect(await request()).toMatchObject({status: 401, code: 'UNAUTHORIZED'});
    },
  );

  it('is refused when it is missing or unknown', async () => {
    expect((await request('GET', null)).status).toBe(401);
    expect((await request('DELETE', 'other')).status).toBe(401);
  });

  it('is refused when it is that of a prepare', async () => {
    await requestPrepare(database, 'life', {fresh: false});
    await sql.query(
      `UPDATE "Project" SET "preparingRunId" = gen_random_uuid(), "preparingStartedAt" = now(),
       "prepareTokenHash" = $1`,
      [hashToken('prepare-token')],
    );
    const credential = await app.request('/internal/git-credential', {
      method: 'POST',
      headers: {authorization: 'Bearer prepare-token'},
    });
    // It works for the route that prepares can use
    expect(credential.status).toBe(503);

    expect((await request('POST', 'prepare-token')).status).toBe(401);
  });
});

it.each(['PUT', 'PATCH', 'OPTIONS'])('has no route for %s', async method => {
  expect(await request(method)).toMatchObject({status: 404, code: 'NOT_FOUND'});
});

describe('a refusal', () => {
  it('says that there is no Outpost', async () => {
    expect(await request('POST', token, createTestApp(null))).toMatchObject({
      status: 503,
      code: 'METORIAL_NOT_CONFIGURED',
    });
  });

  it('says that the Outpost is not registered yet', async () => {
    const {status, code, headers} = await request();
    expect([status, code, headers.get('connection')]).toEqual([503, 'TOOLS_UNAVAILABLE', null]);
  });

  it('closes the connection once the API stops', async () => {
    await startOutpost();
    await outpost?.close();

    const {status, code, headers} = await request();
    expect([status, code, headers.get('connection')]).toEqual([503, 'TOOLS_UNAVAILABLE', 'close']);
  });

  it('says that the project has no tools for this kind of workspace', async () => {
    await startOutpost();
    await sql.query(`UPDATE "Workspace" SET kind = 'triage'`);

    expect(await request()).toMatchObject({status: 404, code: 'TOOLS_NOT_CONFIGURED'});

    await setToolsUrl('readToolsUrl', `${metorial.origin}/connect/magic/read`);
    expect((await request()).status).toBe(200);
    expect(metorial.requests.at(-1)?.url).toBe('/connect/magic/read');
  });

  it('says that the URL is not that of an endpoint', async () => {
    await startOutpost();
    await setToolsUrl('writeToolsUrl', 'https://metorial.example/connect/magic/life');

    expect(await request()).toMatchObject({status: 422, code: 'INVALID_TOOLS_URL'});
  });

  it('says that Metorial failed', async () => {
    await startOutpost();
    metorial.close();

    expect(await request('GET')).toMatchObject({status: 502, code: 'TOOLS_UPSTREAM_ERROR'});
  });
});
