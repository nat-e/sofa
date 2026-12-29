import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FakeMetorial} from '../test/fake-metorial.ts';
import {adaId, encryptionOptions, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {createMetorialTools, type MetorialTools} from './metorial-tools.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {requestPrepare} from './prepare-store.ts';
import {createProject} from './project-store.ts';
import {hashToken} from './token.ts';
import {createWorkspace, fillSlots, issueToken} from './workspace-store.ts';

const LIST = {jsonrpc: '2.0', id: 1, method: 'tools/list'};

let database: Database;
let sql: Client;
let metorial: FakeMetorial;
let tools: MetorialTools | null;
let app: Hono;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  metorial = await FakeMetorial.start();
  tools = createMetorialTools(metorial.env);
  app = createTestApp(tools);

  await createProject(database, projectConfig({name: 'life', setupCommand: 'make'}));
  await setToolsUrl(`${metorial.origin}/connect/magic/life`);
  const workspace = await createWorkspace(database, {project: 'life'}, await adaId(database));
  await fillSlots(database, async () => undefined);
  token = (workspace && (await issueToken(database, {id: workspace.id, version: 2}))) ?? '';
});

afterEach(async () => {
  tools?.close();
  metorial.close();
  await database.close();
  await sql.end();
});

function createTestApp(metorialTools: MetorialTools | null): Hono {
  return createInternalApp({
    database,
    ...encryptionOptions(database),
    podCommands: new PodCommandCoordinator(),
    github: null,
    metorial: metorialTools,
  });
}

async function setToolsUrl(url: string | null) {
  await sql.query('UPDATE "Project" SET "toolsUrl" = $1', [url]);
}

async function request(method = 'POST', bearer: string | null = token, target = app) {
  const response = await target.request('/internal/mcp', {
    method,
    headers: bearer === null ? {} : {authorization: `Bearer ${bearer}`},
    ...(method === 'POST' ? {body: JSON.stringify(LIST)} : {}),
  });
  const body = await response.json().catch(() => null);
  return {status: response.status, code: body?.error?.code, body};
}

it("answers a workspace with its project's tools", async () => {
  expect(await request()).toMatchObject({status: 200, body: {}});
  expect(metorial.requests).toMatchObject([
    {url: '/connect/magic/life', body: JSON.stringify(LIST)},
  ]);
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
  it('says that there is no Metorial', async () => {
    expect(await request('POST', token, createTestApp(null))).toMatchObject({
      status: 503,
      code: 'METORIAL_NOT_CONFIGURED',
    });
  });

  it('says that the project has no tools', async () => {
    await setToolsUrl(null);

    expect(await request()).toMatchObject({status: 404, code: 'TOOLS_NOT_CONFIGURED'});

    await setToolsUrl(`${metorial.origin}/connect/magic/other`);
    expect((await request()).status).toBe(200);
    expect(metorial.requests.at(-1)?.url).toBe('/connect/magic/other');
  });

  it('says that the URL is not that of an endpoint', async () => {
    await setToolsUrl('https://metorial.example/connect/magic/life');

    expect(await request()).toMatchObject({status: 422, code: 'INVALID_TOOLS_URL'});
  });

  it('says that Metorial failed', async () => {
    metorial.close();

    expect(await request('GET')).toMatchObject({status: 502, code: 'TOOLS_UPSTREAM_ERROR'});
  });
});
