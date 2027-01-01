import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {adaId, encryptionOptions, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {MetorialProxy} from './metorial-proxy.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {requestPrepare} from './prepare-store.ts';
import {createProject} from './project-store.ts';
import {hashToken} from './token.ts';
import {UserLogins} from './user-logins.ts';
import {createWorkspace, fillSlots, issueToken} from './workspace-store.ts';

const LIST = {jsonrpc: '2.0', id: 1, method: 'tools/list'};

let database: Database;
let sql: Client;
let server: FakeMcpServer;
let userLogins: UserLogins;
let metorialProxy: MetorialProxy;
let app: Hono;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  server = await FakeMcpServer.start();
  const options = encryptionOptions(database);
  userLogins = new UserLogins({
    database,
    encryptionKey: options.encryptionKey,
    callbackUrl: `${options.privateUrl}/login/callback`,
    serviceOf: url => new McpOAuth(url),
    onLoginNeeded: () => undefined,
    onSignedIn: () => undefined,
  });
  metorialProxy = new MetorialProxy({userLogins, privateUrl: options.privateUrl});
  app = createInternalApp({
    database,
    ...options,
    metorialProxy,
    podCommands: new PodCommandCoordinator(),
    github: null,
  });

  await createProject(database, projectConfig({name: 'life', setupCommand: 'make'}));
  await setMetorialUrl(`${server.origin}/connect/life`);
  const userId = await adaId(database);
  await server.signIn(userLogins, userId, `${server.origin}/connect/life`);
  const workspace = await createWorkspace(database, {project: 'life'}, userId);
  await fillSlots(database, async () => undefined);
  token = (workspace && (await issueToken(database, {id: workspace.id, version: 2}))) ?? '';
});

afterEach(async () => {
  metorialProxy.close();
  server.close();
  await userLogins.drain();
  await database.close();
  await sql.end();
});

async function setMetorialUrl(url: string | null) {
  await sql.query('UPDATE "Project" SET "metorialUrl" = $1', [url]);
}

async function request(method = 'POST', bearer: string | null = token) {
  const response = await app.request('/internal/mcp', {
    method,
    headers: bearer === null ? {} : {authorization: `Bearer ${bearer}`},
    ...(method === 'POST' ? {body: JSON.stringify(LIST)} : {}),
  });
  const body = await response.json().catch(() => null);
  return {status: response.status, code: body?.error?.code, body};
}

it("answers a workspace with its project's Metorial", async () => {
  expect(await request()).toMatchObject({status: 200, body: {}});
  expect(server.requests).toMatchObject([{url: '/connect/life', body: JSON.stringify(LIST)}]);
  expect(JSON.stringify(server.requests)).not.toContain(token);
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
  it('says that the project has no Metorial', async () => {
    await setMetorialUrl(null);

    expect(await request()).toMatchObject({status: 404, code: 'METORIAL_NOT_CONFIGURED'});
  });

  it('says that Metorial failed', async () => {
    server.close();

    expect(await request('GET')).toMatchObject({status: 502, code: 'METORIAL_UPSTREAM_ERROR'});
  });
});
