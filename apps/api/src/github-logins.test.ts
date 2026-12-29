import {generateKeyPairSync, randomBytes} from 'node:crypto';
import {
  API_VERSION_HEADER,
  GitHubLoginResponseSchema,
  MIN_CLI_VERSION,
  type SaveGitHubLoginRequest,
  type User,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {GitHubApp} from './github.ts';
import {GitHubLogins} from './github-logins.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {identifyUser} from './user-store.ts';
import {createWorkspace, fillSlots, issueToken, type WorkspaceVersion} from './workspace-store.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace Hopper'};
const KEY = randomBytes(32);
const PRIVATE_KEY = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey;
const MINUTE_MS = 60_000;

const TOKENS = 'POST https://github.com/login/oauth/access_token';
const NARROW = 'POST https://api.github.com/applications/client-id/token/scoped';
const END = 'DELETE https://api.github.com/applications/client-id/grant';
const ACCOUNT = 'GET https://api.github.com/user';
const APP_TOKEN = 'POST https://api.github.com/app/installations/2/access_tokens';

const SIGNED_IN = {clientId: 'client-id', login: {name: 'ada-l', needsLogin: false}};
const SIGNED_OUT = {clientId: 'client-id', login: null};

/** A request that reached GitHub. */
interface Sent {
  request: string;
  init: RequestInit;
  /** The fields of its JSON or form. */
  body: Record<string, unknown>;
}

let database: Database;
let sql: Client;
let logins: GitHubLogins;
let privateApp: Hono;
let internalApp: Hono;
/** The requests to GitHub so far. */
let sent: Sent[];
/** The answers of GitHub, by request. */
let answers: Record<string, () => Response | Promise<Response>>;
let alertCount: number;
let logs: string;

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  alertCount = 0;
  sent = [];
  answers = {
    [ACCOUNT]: () => Response.json({id: 42, login: 'ada-l'}),
    [TOKENS]: () => {
      const count = requestsOf(TOKENS).length;
      return Response.json({
        access_token: `secret-access-${count}`,
        refresh_token: `secret-refresh-${count}`,
        expires_in: 28_800,
      });
    },
    [NARROW]: () => tokenAnswer(`secret-user-${requestsOf(NARROW).length}`, 200),
    [APP_TOKEN]: () => tokenAnswer('secret-app', 201),
    [END]: () => new Response(null, {status: 204}),
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = `${init.method} ${url}`;
    const {body} = init;
    const fields = body instanceof URLSearchParams ? Object.fromEntries(body) : null;
    sent.push({request, init, body: fields ?? JSON.parse(String(body ?? '{}'))});
    const answer = answers[request];
    if (!answer) {
      throw new Error(`Unexpected request: ${request}`);
    }
    return answer();
  });

  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  logins = new GitHubLogins({
    database,
    encryptionKey: KEY,
    client: {id: 'client-id', secret: 'secret-client'},
    onLoginNeeded() {
      alertCount++;
    },
  });
  const workspaces = createTestManager(database, new FakeCluster());
  privateApp = createPrivateApp({
    database,
    workspaces,
    schedules: workspaces.schedules,
    events: workspaces.events,
    githubLogins: logins,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    podCommands: new PodCommandCoordinator(),
    github: new GitHubApp(
      {appId: '1', installationId: '2', owner: 'nat-e', privateKey: PRIVATE_KEY},
      logins,
    ),
  });
  await createProject(
    database,
    projectConfig({
      name: 'life',
      repos: [
        {name: 'app', url: 'https://github.com/nat-e/app.git'},
        {name: 'site', url: 'https://github.com/nat-e/site.git'},
        {name: 'docs', url: 'https://github.com/nat-e/docs.git', access: 'read'},
      ],
    }),
  );
});

afterEach(async () => {
  await logins.drain();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();

  // Whatever a test does
  expect(logs).not.toContain('secret');
  expect(logs).not.toContain(Buffer.from('client-id:secret-client').toString('base64'));
  for (const {init} of sent) {
    expect(init).toMatchObject({redirect: 'error', signal: expect.any(AbortSignal)});
  }
});

function tokenAnswer(token: string, status: number): Response {
  const expiresAt = new Date(Date.now() + 8 * 60 * MINUTE_MS).toISOString();
  return Response.json({token, expires_at: expiresAt}, {status});
}

function requestsOf(request: string): Sent[] {
  return sent.filter(({request: other}) => other === request);
}

/** Makes GitHub answer a request only once the result is called. */
function holdAnswer(request: string): () => void {
  const {promise, resolve} = Promise.withResolvers<void>();
  const answer = answers[request];
  answers[request] = async () => {
    await promise;
    return answer?.() ?? Response.error();
  };
  return resolve;
}

/** Returns the body of a login whose access token lasts this many minutes. */
function loginBody(minutes = 480): SaveGitHubLoginRequest {
  return {
    accessToken: 'secret-access-0',
    refreshToken: 'secret-refresh-0',
    expiresAt: new Date(Date.now() + minutes * MINUTE_MS).toISOString(),
  };
}

/** Sends a request about the login of a user, or of nobody. */
async function call(user: User | null, method: string, body?: object) {
  const response = await privateApp.request('/v1/github-login', {
    method,
    headers: {
      [API_VERSION_HEADER]: MIN_CLI_VERSION,
      ...(user
        ? {'tailscale-user-login': user.login, 'tailscale-user-name': user.name}
        : undefined),
    },
    body: body && JSON.stringify(body),
  });
  return {status: response.status, body: await response.json()};
}

async function signIn(user: User, minutes?: number): Promise<void> {
  expect((await call(user, 'PUT', loginBody(minutes))).status).toBe(200);
}

/** Starts a workspace of a user, or of nobody, without a pod, and returns its token. */
async function startWorkspace(user: User | null): Promise<string> {
  const userId = user && (await identifyUser(database, user)).id;
  await createWorkspace(database, {project: 'life'}, userId);
  const started: WorkspaceVersion[] = [];
  await fillSlots(database, async (_transaction, workspace) => {
    started.push(workspace);
  });
  const [workspace] = started;
  return (workspace && (await issueToken(database, workspace))) ?? '';
}

/** Asks for a credential like Git in a workspace, and returns the token or the HTTP status. */
async function requestToken(token: string, path?: string): Promise<string | number> {
  const response = await internalApp.request('/internal/git-credential', {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body: JSON.stringify({host: 'github.com', path}),
  });
  return response.ok ? (await response.json()).password : response.status;
}

async function readRow() {
  return (await sql.query('SELECT * FROM "GitHubLogin"')).rows[0];
}

describe('the login of a user', () => {
  it('is stored encrypted, with the account that GitHub says', async () => {
    expect(await call(ADA, 'GET')).toEqual({status: 200, body: SIGNED_OUT});

    expect(await call(ADA, 'PUT', loginBody())).toEqual({status: 200, body: SIGNED_IN});

    const answer = await call(ADA, 'GET');
    expect(GitHubLoginResponseSchema.parse(answer.body)).toEqual(SIGNED_IN);
    expect((await call(GRACE, 'GET')).body).toEqual(SIGNED_OUT);
    const row = await readRow();
    expect(row).toMatchObject({login: 'ada-l', githubId: '42', needsLogin: false});
    expect(JSON.stringify(row)).not.toContain('secret');
    const [request] = sent;
    expect(request?.init.headers).toMatchObject({authorization: 'Bearer secret-access-0'});
  });

  it.each([
    ['refuses the token', () => Response.json({message: 'secret'}, {status: 401})],
    ['says no account', () => Response.json({login: 'secret'})],
    ['gives a name that is none', () => Response.json({id: 1, login: 'secret name'})],
    ['answers with a text', () => new Response('secret')],
    [
      'does not answer',
      () => {
        throw new TypeError('secret');
      },
    ],
  ])('is not stored if GitHub %s', async (_problem, answer) => {
    answers[ACCOUNT] = answer;

    const {status, body} = await call(ADA, 'PUT', loginBody());

    expect(status).toBe(502);
    expect(body.error.code).toBe('GITHUB_API_ERROR');
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(await readRow()).toBeUndefined();
  });

  it('is not stored with invalid fields', async () => {
    expect(await call(ADA, 'PUT', {...loginBody(), accessToken: ''})).toMatchObject({
      status: 400,
      body: {error: {code: 'VALIDATION_ERROR', details: [{path: 'accessToken'}]}},
    });
  });

  it.each(['GET', 'PUT', 'DELETE'])('needs a user for %s', async method => {
    expect(await call(null, method, method === 'GET' ? undefined : loginBody())).toMatchObject({
      status: 403,
      body: {error: {code: 'USER_REQUIRED'}},
    });
  });

  it('needs a GitHub App and an encryption key', async () => {
    const workspaces = createTestManager(database, new FakeCluster());
    privateApp = createPrivateApp({
      database,
      workspaces,
      schedules: workspaces.schedules,
      events: workspaces.events,
      version: 'dev',
    });

    expect(await call(ADA, 'GET')).toMatchObject({
      status: 503,
      body: {error: {code: 'GITHUB_NOT_CONFIGURED'}},
    });
  });
});

describe('the end of a login', () => {
  it('ends all its tokens at GitHub', async () => {
    await signIn(ADA);

    expect(await call(ADA, 'DELETE')).toEqual({status: 200, body: SIGNED_OUT});

    expect(requestsOf(END).map(({body}) => body)).toEqual([{access_token: 'secret-access-0'}]);
    expect(await readRow()).toBeUndefined();
  });

  it('refreshes an access token that has expired, which GitHub needs', async () => {
    await signIn(ADA, -1);

    await call(ADA, 'DELETE');

    expect(requestsOf(END).map(({body}) => body)).toEqual([{access_token: 'secret-access-1'}]);
  });

  it.each([
    [
      'does not answer',
      END,
      () => {
        throw new TypeError('secret');
      },
    ],
    ['fails', END, () => new Response('secret', {status: 500})],
    ['refuses to refresh it', TOKENS, () => Response.json({error: 'bad_refresh_token'})],
  ])('forgets it even if GitHub %s', async (_problem, request, answer) => {
    await signIn(ADA, -1);
    answers[request] = answer;

    expect(await call(ADA, 'DELETE')).toEqual({status: 200, body: SIGNED_OUT});

    expect(await readRow()).toBeUndefined();
    expect(alertCount).toBe(0);
    expect(logs).toContain('GitHub login not ended at GitHub');
  });

  it('does nothing without a login', async () => {
    expect(await call(ADA, 'DELETE')).toEqual({status: 200, body: SIGNED_OUT});
    expect(sent).toEqual([]);
  });
});

describe('the token of a workspace', () => {
  it('is one of its user, narrowed to the repos and rights of its project', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);

    expect(await requestToken(token)).toBe('secret-user-1');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');
    expect(await requestToken(token, 'nat-e/docs')).toBe('secret-user-3');

    const write = {contents: 'write', pull_requests: 'write', workflows: 'write'};
    const target = {access_token: 'secret-access-0', target: 'nat-e'};
    expect(requestsOf(NARROW).map(({body}) => body)).toEqual([
      {...target, repositories: ['app', 'site'], permissions: expect.objectContaining(write)},
      {...target, repositories: ['app'], permissions: expect.objectContaining(write)},
      {
        ...target,
        repositories: ['docs'],
        permissions: expect.objectContaining({contents: 'read', pull_requests: 'read'}),
      },
    ]);
    const basic = Buffer.from('client-id:secret-client').toString('base64');
    expect(requestsOf(NARROW)[0]?.init.headers).toMatchObject({authorization: `Basic ${basic}`});
  });

  it('is used again until it is about to expire', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    await requestToken(token);

    expect(await requestToken(token)).toBe('secret-user-1');

    const expiresAt = new Date(Date.now() + 4 * MINUTE_MS).toISOString();
    answers[NARROW] = () => Response.json({token: 'secret-short', expires_at: expiresAt});
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-short');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-short');
    expect(requestsOf(NARROW)).toHaveLength(3);
  });

  it('is one of the app for another user, nobody and a job', async () => {
    await signIn(ADA);
    const job = await startWorkspace(null);
    await sql.query(`UPDATE "Workspace" SET kind = 'job'`);

    for (const token of [job, await startWorkspace(GRACE), await startWorkspace(null)]) {
      expect(await requestToken(token)).toBe('secret-app');
    }
    expect(requestsOf(NARROW)).toEqual([]);
  });

  it('follows a login and a logout while the workspace runs', async () => {
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-app');

    await signIn(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    await signIn(ADA);
    expect(await requestToken(token)).toBe('secret-user-2');

    await call(ADA, 'DELETE');
    expect(await requestToken(token)).toBe('secret-app');
  });

  it('is refused for a repo that the project does not have, before GitHub is asked', async () => {
    await signIn(ADA);
    sent = [];

    expect(await requestToken(await startWorkspace(ADA), 'nat-e/other')).toBe(403);
    expect(sent).toEqual([]);
  });

  it('is one of the app if the login cannot be decrypted, which is only logged', async () => {
    await signIn(ADA);
    await sql.query(`UPDATE "GitHubLogin" SET "encryptedTokens" = 'v1:a:b:c'`);

    expect(await requestToken(await startWorkspace(ADA))).toBe('secret-app');

    expect(logs).toContain('GitHub login unreadable');
    expect((await readRow()).needsLogin).toBe(false);
    expect(alertCount).toBe(0);
  });

  it('cannot be made from the login of another user', async () => {
    await signIn(ADA);
    const {id} = await identifyUser(database, GRACE);
    await sql.query('UPDATE "GitHubLogin" SET "userId" = $1', [id]);

    expect(await requestToken(await startWorkspace(GRACE))).toBe('secret-app');
  });
});

describe('a refresh', () => {
  it('comes once for two requests, which both get a token', async () => {
    await signIn(ADA, 9);
    const token = await startWorkspace(ADA);

    const tokens = await Promise.all([requestToken(token), requestToken(token, 'nat-e/docs')]);

    expect(tokens.sort()).toEqual(['secret-user-1', 'secret-user-2']);
    expect(requestsOf(TOKENS).map(({body}) => body)).toEqual([
      {
        client_id: 'client-id',
        client_secret: 'secret-client',
        grant_type: 'refresh_token',
        refresh_token: 'secret-refresh-0',
      },
    ]);
    expect(requestsOf(NARROW).map(({body}) => body.access_token)).toEqual([
      'secret-access-1',
      'secret-access-1',
    ]);
    const row = await readRow();
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 470 * MINUTE_MS);
    expect(JSON.stringify(row)).not.toContain('secret');
  });

  it('uses the last refresh token', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    await requestToken(token);
    await sql.query('UPDATE "GitHubLogin" SET "expiresAt" = now()');

    await requestToken(token, 'nat-e/app');

    expect(requestsOf(TOKENS).map(({body}) => body.refresh_token)).toEqual([
      'secret-refresh-0',
      'secret-refresh-1',
    ]);
  });

  it('forgets the tokens that were narrowed before', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    await sql.query('UPDATE "GitHubLogin" SET "expiresAt" = now()');

    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');

    expect(await requestToken(token)).toBe('secret-user-3');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');
    expect(requestsOf(TOKENS)).toHaveLength(1);
  });

  it('does not come while the access token lasts 10 more minutes', async () => {
    await signIn(ADA, 11);

    await requestToken(await startWorkspace(ADA));

    expect(requestsOf(TOKENS)).toEqual([]);
  });

  it('has 15 seconds, and other requests 10', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await signIn(ADA, 0);

    await requestToken(await startWorkspace(ADA));

    expect(timeout.mock.calls).toEqual([[10_000], [15_000], [10_000]]);
  });

  it('ends before a new login, which wins', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = holdAnswer(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => requestsOf(TOKENS)).toHaveLength(1);

    answers[ACCOUNT] = () => Response.json({id: 43, login: 'ada-work'});
    const saved = call(ADA, 'PUT', {...loginBody(), accessToken: 'secret-new'});
    // Another user does not wait
    await signIn(GRACE);
    answerRefresh();

    expect(await requested).toBe('secret-user-1');
    expect((await saved).body.login.name).toBe('ada-work');
    await requestToken(token);
    expect(requestsOf(NARROW).at(-1)?.body.access_token).toBe('secret-new');
  });

  it('ends before a logout, which wins', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = holdAnswer(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => requestsOf(TOKENS)).toHaveLength(1);

    const removed = call(ADA, 'DELETE');
    answerRefresh();
    await Promise.all([requested, removed]);

    expect(requestsOf(END).map(({body}) => body)).toEqual([{access_token: 'secret-access-1'}]);
    expect(await readRow()).toBeUndefined();
    expect(await requestToken(token)).toBe('secret-app');
  });

  it('is stored before a shutdown goes on', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const {encryptedTokens} = await readRow();
    const answerRefresh = holdAnswer(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => requestsOf(TOKENS)).toHaveLength(1);

    let isDrained = false;
    const drained = logins.drain().then(() => {
      isDrained = true;
    });
    // Another request to Postgres, which takes longer than to end at once
    await readRow();
    expect(isDrained).toBe(false);
    answerRefresh();
    await drained;

    expect((await readRow()).encryptedTokens).not.toBe(encryptedTokens);
    await requested;
  });
});

describe('a login that GitHub refuses', () => {
  it.each([
    [
      'a refresh with HTTP 200',
      TOKENS,
      () => Response.json({error: 'incorrect_client_credentials', error_description: 'secret'}),
    ],
    [
      'a refresh with HTTP 400',
      TOKENS,
      () => Response.json({error: 'secret-refresh-0'}, {status: 400}),
    ],
    ['a narrowed token', NARROW, () => Response.json({message: 'secret'}, {status: 404})],
  ])('by %s is no longer used, and alerts once', async (_answer, request, answer) => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    answers[request] = answer;

    const tokens = await Promise.all([requestToken(token), requestToken(token, 'nat-e/docs')]);

    expect(tokens).toEqual(['secret-app', 'secret-app']);
    expect(await requestToken(token)).toBe('secret-app');
    expect(requestsOf(request)).toHaveLength(1);
    expect(alertCount).toBe(1);
    expect((await call(ADA, 'GET')).body.login).toEqual({name: 'ada-l', needsLogin: true});
  });

  it('is in the inbox of all users, with the name of its account', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    answers[NARROW] = () => new Response(null, {status: 404});
    await requestToken(token);

    const response = await privateApp.request('/v1/inbox', {
      headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    });

    expect((await response.json()).items).toMatchObject([
      {kind: 'provider_login', name: 'github', project: null, detail: 'Login of ada-l ended'},
    ]);
  });

  it('takes back the tokens for other repos too', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    answers[NARROW] = () => new Response(null, {status: 404});

    await requestToken(token, 'nat-e/app');

    expect(await requestToken(token)).toBe('secret-app');
  });

  it('works again after a new login', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    const narrow = answers[NARROW];
    answers[NARROW] = () => new Response(null, {status: 404});
    await requestToken(token);

    answers[NARROW] = narrow ?? (() => Response.error());
    await signIn(ADA);

    expect((await call(ADA, 'GET')).body).toEqual(SIGNED_IN);
    expect(await requestToken(token)).toBe('secret-user-2');
  });
});

describe('a failure of GitHub', () => {
  it.each([
    ['HTTP 500', () => Response.json({error: 'server_error'}, {status: 500}), 502],
    ['a text', () => new Response('secret'), 502],
    [
      'nothing',
      () => {
        throw new TypeError('secret');
      },
      502,
    ],
  ])('with %s only fails the request', async (_name, answer, status) => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const before = await readRow();

    for (const request of [TOKENS, NARROW]) {
      const works = answers[request];
      answers[request] = answer;
      expect(await requestToken(token)).toBe(status);
      expect(await readRow()).toMatchObject({needsLogin: false, login: before.login});
      answers[request] = works ?? (() => Response.error());
    }

    expect(alertCount).toBe(0);
    expect(await requestToken(token)).toBe('secret-user-2');
  });

  it('for a repo that the app does not have is a refusal of the repo', async () => {
    await signIn(ADA);
    answers[NARROW] = () => new Response('secret', {status: 403});

    expect(await requestToken(await startWorkspace(ADA))).toBe(403);
    expect((await readRow()).needsLogin).toBe(false);
  });
});
