import {randomBytes} from 'node:crypto';
import {
  API_VERSION_HEADER,
  InboxResponseSchema,
  LoginListResponseSchema,
  MIN_CLI_VERSION,
  type User,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {encryptionOptions, headersOf, PRIVATE_URL, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {ToolsProxy} from './tools-proxy.ts';
import {UserLogins} from './user-logins.ts';
import {identifyUser} from './user-store.ts';
import {createWorkspace, fillSlots, issueToken, type WorkspaceVersion} from './workspace-store.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace Hopper'};

let database: Database;
let sql: Client;
let server: FakeMcpServer;
/** Another server, which must get nothing that is for `server`. */
let other: FakeMcpServer;
let logins: UserLogins;
let toolsProxy: ToolsProxy;
let privateApp: Hono;
let internalApp: Hono;
let alerts: string[];
let logs: string;

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  alerts = [];
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  server = await FakeMcpServer.start();
  other = await FakeMcpServer.start();
  await createProject(database, projectConfig({name: 'life'}));
  await setToolsUrl('life', `${server.origin}/connect/life`);

  logins = new UserLogins({
    database,
    encryptionKey: randomBytes(32),
    callbackUrl: `${PRIVATE_URL}/login/callback`,
    serviceOf: url => new McpOAuth(url),
    onLoginNeeded(service) {
      alerts.push(service);
    },
  });
  toolsProxy = new ToolsProxy({database, userLogins: logins, privateUrl: PRIVATE_URL});
  const options = {...encryptionOptions(database), userLogins: logins, toolsProxy};
  const workspaces = createTestManager(database, new FakeCluster());
  privateApp = createPrivateApp({
    database,
    ...options,
    workspaces,
    schedules: workspaces.schedules,
    events: workspaces.events,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    ...options,
    podCommands: new PodCommandCoordinator(),
    github: null,
  });
});

afterEach(async () => {
  toolsProxy.close();
  server.close();
  other.close();
  await logins.drain();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();

  // Whatever a test does
  expect(logs).not.toMatch(/secret|state=|127\.0\.0\.1|connect\//);
});

async function setToolsUrl(project: string, url: string | null): Promise<void> {
  await sql.query('UPDATE "Project" SET "toolsUrl" = $2 WHERE name = $1', [project, url]);
}

/** Opens a page in the browser of a user. */
async function openPage(user: User | null, url: string | URL): Promise<Response> {
  return privateApp.request(String(url), {headers: headersOf(user)});
}

/** Starts a sign-in to the tools of a project, and returns the page that the user gets to. */
async function startSignIn(user: User, project = 'life'): Promise<string> {
  const response = await openPage(user, `/login/tools/${project}`);
  expect(response.status).toBe(302);
  return response.headers.get('location') ?? '';
}

async function signIn(user: User, project = 'life', target = server): Promise<void> {
  const page = await openPage(user, target.approve(await startSignIn(user, project)));
  expect(page.status).toBe(200);
  expect(await page.text()).not.toMatch(/secret|127\.0\.0\.1/);
}

/** Sends a request of the CLI of a user. */
async function call(user: User | null, method: string, path: string) {
  const response = await privateApp.request(`/v1/${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION, ...headersOf(user)},
  });
  return {status: response.status, body: await response.json()};
}

/** Returns the state of each login that a user can have, by project. */
async function statusOf(user: User): Promise<Record<string, string>> {
  const {body} = await call(user, 'GET', 'logins');
  const entries = LoginListResponseSchema.parse(body).logins.map(({project, status}) => [
    project,
    status,
  ]);
  return Object.fromEntries(entries);
}

/** Starts a workspace of a user without a pod, and returns its token. */
async function startWorkspace(user: User, project = 'life'): Promise<string> {
  const {id: userId} = await identifyUser(database, user);
  await createWorkspace(database, {project}, userId);
  const started: WorkspaceVersion[] = [];
  await fillSlots(database, async (_transaction, workspace) => {
    started.push(workspace);
  });
  const [workspace] = started;
  return (workspace && (await issueToken(database, workspace))) ?? '';
}

/** Calls a tool like Pi in a workspace, and returns the answer as Pi gets it. */
async function callTool(token: string): Promise<[status: number, text: string]> {
  const response = await internalApp.request('/internal/mcp', {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
  });
  return [response.status, await response.text()];
}

/** Returns the access tokens that the requests to an MCP server had, oldest first. */
function tokensAt(target: FakeMcpServer): Array<string | undefined> {
  return target.requests.map(({headers}) => headers.authorization?.replace('Bearer ', ''));
}

async function readRows() {
  return (await sql.query('SELECT * FROM "UserLogin" ORDER BY "updatedAt"')).rows;
}

describe('the sign-in to the tools of a project', () => {
  it('makes them work in a workspace that already runs', async () => {
    const token = await startWorkspace(ADA);
    expect(await callTool(token)).toEqual([
      403,
      `Not signed in to the tools of life. Ada Lovelace must open ${PRIVATE_URL}/login/tools/life, then run "/mcp reconnect sofa" here.`,
    ]);

    await signIn(ADA);

    expect(await callTool(token)).toEqual([200, '{}']);
    expect(JSON.stringify(await readRows())).not.toContain('secret');
  });

  it('gives each user a token of their own', async () => {
    await signIn(ADA);
    await signIn(GRACE);

    await callTool(await startWorkspace(ADA));
    await callTool(await startWorkspace(GRACE));

    const tokens = tokensAt(server);
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens).size).toBe(2);
  });

  it('of one user does not help another one', async () => {
    await signIn(ADA);

    expect((await callTool(await startWorkspace(GRACE)))[0]).toBe(403);
    expect(server.requests).toEqual([]);
  });

  it('replaces the last one', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    await callTool(token);

    await signIn(ADA);
    await callTool(token);

    const [first, second] = tokensAt(server);
    expect(second).not.toBe(first);
    expect(server.clients).toHaveLength(2);
    expect(await readRows()).toHaveLength(1);
  });

  it('only counts for its own server, user and project', async () => {
    await createProject(database, projectConfig({name: 'work'}));
    await setToolsUrl('work', `${other.origin}/connect/work`);
    const ofLife = server.approve(await startSignIn(ADA, 'life'));
    const ofWork = other.approve(await startSignIn(ADA, 'work'));
    expect(ofLife.pathname).not.toBe(ofWork.pathname);

    // As if one server had sent the browser to the address of the other one
    const mixedUp = new URL(ofWork);
    mixedUp.search = ofLife.search;
    const asGitHub = new URL(ofLife);
    asGitHub.pathname = '/login/callback/github';
    for (const [user, url] of [
      [ADA, mixedUp],
      [ADA, asGitHub],
      [GRACE, ofLife],
    ] as const) {
      expect((await openPage(user, url)).status).toBe(400);
    }
    expect([...server.tokenRequests, ...other.tokenRequests]).toEqual([]);
    expect(await readRows()).toEqual([]);

    expect((await openPage(ADA, ofLife)).status).toBe(200);
    expect(await statusOf(ADA)).toEqual({life: 'ready', work: 'not_configured'});
  });

  it('only starts for a project with tools', async () => {
    await createProject(database, projectConfig({name: 'work'}));

    for (const project of ['work', 'missing', '%00', '%3Cscript%3E']) {
      const page = await openPage(ADA, `/login/tools/${project}`);
      expect(page.status).toBe(404);
      expect(await page.text()).toContain('There is no such project with tools');
    }
  });

  it('does not start because another website asks for it', async () => {
    const response = await privateApp.request('/login/tools/life', {
      headers: {...headersOf(ADA), 'sec-fetch-site': 'cross-site'},
    });

    const text = await response.text();
    expect(text).toContain('Do you want to sign in to the tools of life?');
    expect(text).toContain('<a href="/login/tools/life">Continue</a>');
    expect(server.clients).toEqual([]);
  });

  it('says so if the server does not answer', async () => {
    server.close();

    const page = await openPage(ADA, '/login/tools/life');

    expect(page.status).toBe(502);
    expect(await page.text()).toContain('does not answer as it should');
    expect(logs).toContain('Sign-in failed');
  });
});

describe('the tools', () => {
  it('get one refresh for ten requests at once with a token that ends soon', async () => {
    server.expiresInSec = 59;
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    server.expiresInSec = 3600;

    const answers = await Promise.all(Array.from({length: 10}, () => callTool(token)));

    expect(answers.map(([status]) => status)).toEqual(Array.from({length: 10}, () => 200));
    expect(server.tokenRequests.map(fields => fields.grant_type)).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
    expect(new Set(tokensAt(server)).size).toBe(1);
  });

  it('get no token of the last server after their URL has changed', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);

    await setToolsUrl('life', `${other.origin}/connect/life`);
    expect((await callTool(token))[0]).toBe(403);
    expect(other.requests).toEqual([]);
    await setToolsUrl('life', `${server.origin}/connect/other`);
    expect((await callTool(token))[0]).toBe(403);
    expect(server.requests).toEqual([]);

    await setToolsUrl('life', `${other.origin}/connect/life`);
    await signIn(ADA, 'life', other);
    expect((await callTool(token))[0]).toBe(200);
  });
});

describe('/v1/logins', () => {
  it('has all projects with tools, also before the first sign-in', async () => {
    await createProject(database, projectConfig({name: 'without'}));
    await createProject(database, projectConfig({name: 'art'}));
    await setToolsUrl('art', `${other.origin}/connect/art`);
    await signIn(ADA);

    const tools = {service: 'tools', account: null};
    expect(await call(ADA, 'GET', 'logins')).toEqual({
      status: 200,
      body: {
        logins: [
          {
            ...tools,
            project: 'art',
            status: 'not_configured',
            loginUrl: `${PRIVATE_URL}/login/tools/art`,
          },
          {
            ...tools,
            project: 'life',
            status: 'ready',
            loginUrl: `${PRIVATE_URL}/login/tools/life`,
          },
        ],
      },
    });
    expect(await statusOf(GRACE)).toEqual({art: 'not_configured', life: 'not_configured'});
  });

  it('ends a login, for all projects with the same URL', async () => {
    await createProject(database, projectConfig({name: 'work'}));
    await setToolsUrl('work', `${server.origin}/connect/life`);
    await signIn(ADA);
    await signIn(GRACE);
    expect(await statusOf(ADA)).toEqual({life: 'ready', work: 'ready'});

    expect(await call(ADA, 'DELETE', 'logins/tools/work')).toEqual({
      status: 200,
      body: {
        service: 'tools',
        project: 'work',
        account: null,
        status: 'not_configured',
        loginUrl: `${PRIVATE_URL}/login/tools/work`,
      },
    });

    expect(await statusOf(ADA)).toEqual({life: 'not_configured', work: 'not_configured'});
    expect(await statusOf(GRACE)).toEqual({life: 'ready', work: 'ready'});
  });

  it('ends none for a project without tools, or for nobody', async () => {
    expect(await call(ADA, 'DELETE', 'logins/tools/missing')).toMatchObject({
      status: 404,
      body: {error: {code: 'NOT_FOUND'}},
    });
    expect(await call(null, 'DELETE', 'logins/tools/life')).toMatchObject({status: 403});
  });
});

describe('a login that the server refuses', () => {
  /** Ends the login of a user as the server can do at any time. */
  async function endLogin(user: User, project: string, target: FakeMcpServer): Promise<void> {
    await signIn(user, project, target);
    target.accessTokens.clear();
    target.answerTokens = response => {
      response
        .writeHead(400, {'content-type': 'application/json'})
        .end('{"error":"invalid_grant"}');
    };
    expect((await callTool(await startWorkspace(user, project)))[0]).toBe(403);
    target.answerTokens = null;
  }

  async function readInbox() {
    const {body} = await call(ADA, 'GET', 'inbox');
    return InboxResponseSchema.parse(body).items;
  }

  it('is in the inbox with the name of its project, until the next sign-in', async () => {
    await createProject(database, projectConfig({name: 'work'}));
    await setToolsUrl('work', `${other.origin}/connect/work`);
    await endLogin(ADA, 'life', server);
    await endLogin(ADA, 'work', other);
    await endLogin(GRACE, 'work', other);

    const items = await readInbox();

    expect(items.map(({name, detail}) => [name, detail])).toEqual([
      ['tools work', 'Login of Grace Hopper ended'],
      ['tools work', 'Login of Ada Lovelace ended'],
      ['tools life', 'Login of Ada Lovelace ended'],
    ]);
    expect(items[0]).toMatchObject({kind: 'provider_login', project: null});
    expect(new Set(items.map(({id}) => id)).size).toBe(3);
    expect(JSON.stringify(items)).not.toContain('127.0.0.1');
    expect(alerts).toHaveLength(3);
    expect(await statusOf(ADA)).toEqual({life: 'needs_login', work: 'needs_login'});

    await signIn(ADA);
    expect((await readInbox()).map(({name}) => name)).toEqual(['tools work', 'tools work']);
  });

  it('has one item for projects that share it, and none once no project has its URL', async () => {
    await createProject(database, projectConfig({name: 'art'}));
    await setToolsUrl('art', `${server.origin}/connect/life`);
    await endLogin(ADA, 'life', server);
    expect((await readInbox()).map(({name}) => name)).toEqual(['tools art']);

    await setToolsUrl('art', null);
    expect((await readInbox()).map(({name}) => name)).toEqual(['tools life']);

    await setToolsUrl('life', null);
    expect(await readInbox()).toEqual([]);
  });
});
