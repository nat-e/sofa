import {generateKeyPairSync, randomBytes} from 'node:crypto';
import {API_VERSION_HEADER, MIN_CLI_VERSION, type User} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {
  ACCOUNT,
  CLIENT,
  END,
  FakeGitHub,
  finishSignIn,
  NARROW,
  startSignIn,
  TOKENS,
} from '../test/fake-github.ts';
import {
  encryptionOptions,
  headersOf,
  PRIVATE_URL,
  projectConfig,
  USER_HEADERS,
} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {GitHubApp} from './github.ts';
import {GitHubOAuth} from './github-oauth.ts';
import {GitHubUserTokens} from './github-user-tokens.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {UserLogins} from './user-logins.ts';
import {identifyUser} from './user-store.ts';
import {createWorkspace, fillSlots, issueToken, type WorkspaceVersion} from './workspace-store.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace Hopper'};
const PRIVATE_KEY = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey;
const MINUTE_MS = 60_000;

let database: Database;
let sql: Client;
let logins: UserLogins;
let privateApp: Hono;
let internalApp: Hono;
let github: FakeGitHub;
let alerts: string[];
let logs: string;

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  alerts = [];
  github = new FakeGitHub();

  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const oauth = new GitHubOAuth(CLIENT);
  logins = new UserLogins({
    database,
    encryptionKey: randomBytes(32),
    callbackUrl: `${PRIVATE_URL}/login/callback`,
    serviceOf: () => oauth,
    onLoginNeeded(_userId, service) {
      alerts.push(service);
    },
    onSignedIn: () => undefined,
  });
  const workspaces = createTestManager(database, new FakeCluster());
  privateApp = createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces,
    schedules: workspaces.schedules,
    events: workspaces.events,
    userLogins: logins,
    hasGitHub: true,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    ...encryptionOptions(database),
    podCommands: new PodCommandCoordinator(),
    github: new GitHubApp(
      {appId: '1', installationId: '2', owner: 'nat-e', privateKey: PRIVATE_KEY},
      new GitHubUserTokens(logins, CLIENT),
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();

  // Whatever a test does
  expect(logs).not.toContain('secret');
  expect(logs).not.toContain(Buffer.from('client-id:secret-client').toString('base64'));
});

/** Lets this many minutes pass. */
function passMinutes(minutes: number): void {
  vi.useFakeTimers({toFake: ['Date'], now: Date.now() + minutes * MINUTE_MS});
}

/** Signs a user in, with an access token that lasts this many minutes. */
function signIn(user: User, minutes?: number): Promise<void> {
  return github.signIn(privateApp, user, minutes);
}

async function signOut(user: User): Promise<void> {
  const response = await privateApp.request('/v1/logins/github', {
    method: 'DELETE',
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION, ...headersOf(user)},
  });
  expect(response.status).toBe(200);
}

/** Starts a workspace of a user without a pod, and returns its token. */
async function startWorkspace(user: User): Promise<string> {
  const {id: userId} = await identifyUser(database, user);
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
  return (await sql.query('SELECT * FROM "UserLogin" ORDER BY "userId"')).rows[0];
}

describe('the token of a workspace', () => {
  it('is one of its user, narrowed to the repos and rights of its project', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);

    expect(await requestToken(token)).toBe('secret-user-1');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');
    expect(await requestToken(token, 'nat-e/docs')).toBe('secret-user-3');

    const write = {contents: 'write', pull_requests: 'write', workflows: 'write'};
    const target = {access_token: 'secret-access-0', target: 'nat-e'};
    expect(github.requestsOf(NARROW).map(({body}) => body)).toEqual([
      {...target, repositories: ['app', 'site'], permissions: expect.objectContaining(write)},
      {...target, repositories: ['app'], permissions: expect.objectContaining(write)},
      {
        ...target,
        repositories: ['docs'],
        permissions: expect.objectContaining({contents: 'read', pull_requests: 'read'}),
      },
    ]);
    const basic = Buffer.from('client-id:secret-client').toString('base64');
    expect(github.requestsOf(NARROW)[0]?.init.headers).toMatchObject({
      authorization: `Basic ${basic}`,
    });
  });

  it('is used again until it is about to expire', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    await requestToken(token);

    expect(await requestToken(token)).toBe('secret-user-1');

    const expiresAt = new Date(Date.now() + 4 * MINUTE_MS).toISOString();
    github.answers[NARROW] = () => Response.json({token: 'secret-short', expires_at: expiresAt});
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-short');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-short');
    expect(github.requestsOf(NARROW)).toHaveLength(3);
  });

  it('is one of the app for another user', async () => {
    await signIn(ADA);

    expect(await requestToken(await startWorkspace(GRACE))).toBe('secret-app');
    expect(github.requestsOf(NARROW)).toEqual([]);
  });

  it('follows a login and a logout while the workspace runs', async () => {
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-app');

    await signIn(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    // With other tokens than those of `signIn`
    await finishSignIn(privateApp, ADA, await startSignIn(privateApp, ADA));
    expect(await requestToken(token)).toBe('secret-user-2');

    await signOut(ADA);
    expect(await requestToken(token)).toBe('secret-app');
  });

  it('is refused for a repo that the project does not have, before GitHub is asked', async () => {
    await signIn(ADA);
    github.sent = [];

    expect(await requestToken(await startWorkspace(ADA), 'nat-e/other')).toBe(403);
    expect(github.sent).toEqual([]);
  });

  it('is one of the app if the login cannot be decrypted, which is only logged', async () => {
    await signIn(ADA);
    await sql.query(`UPDATE "UserLogin" SET "encryptedSecrets" = 'v1:a:b:c'`);

    expect(await requestToken(await startWorkspace(ADA))).toBe('secret-app');

    expect(logs).toContain('Login unreadable');
    expect((await readRow()).needsLogin).toBe(false);
    expect(alerts).toEqual([]);
  });

  it('cannot be made from the login of another user', async () => {
    await signIn(ADA);
    const {id} = await identifyUser(database, GRACE);
    await sql.query('UPDATE "UserLogin" SET "userId" = $1', [id]);

    expect(await requestToken(await startWorkspace(GRACE))).toBe('secret-app');
  });
});

describe('a refresh', () => {
  it('comes once for two requests, which both get a token', async () => {
    await signIn(ADA, 9);
    const token = await startWorkspace(ADA);

    const tokens = await Promise.all([requestToken(token), requestToken(token, 'nat-e/docs')]);

    expect(tokens.sort()).toEqual(['secret-user-1', 'secret-user-2']);
    expect(github.requestsOf(TOKENS).map(({body}) => body)).toEqual([
      {
        client_id: 'client-id',
        client_secret: 'secret-client',
        grant_type: 'refresh_token',
        refresh_token: 'secret-refresh-0',
      },
    ]);
    expect(github.requestsOf(NARROW).map(({body}) => body.access_token)).toEqual([
      'secret-access-1',
      'secret-access-1',
    ]);
    expect(JSON.stringify(await readRow())).not.toContain('secret');
  });

  it('uses the last refresh token', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    await requestToken(token);
    passMinutes(475);

    await requestToken(token, 'nat-e/app');

    expect(github.requestsOf(TOKENS).map(({body}) => body.refresh_token)).toEqual([
      'secret-refresh-0',
      'secret-refresh-1',
    ]);
  });

  it('forgets the tokens that were narrowed before', async () => {
    await signIn(ADA, 60);
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    passMinutes(51);

    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');

    expect(await requestToken(token)).toBe('secret-user-3');
    expect(await requestToken(token, 'nat-e/app')).toBe('secret-user-2');
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
  });

  it('does not come while the access token lasts 10 more minutes', async () => {
    await signIn(ADA, 11);

    await requestToken(await startWorkspace(ADA));

    expect(github.requestsOf(TOKENS)).toEqual([]);
  });

  it('has 15 seconds, and other requests 10', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await requestToken(token);

    expect(timeout.mock.calls).toEqual([[15_000], [10_000]]);
  });

  it('goes on after 35 seconds, when the request for a credential ends', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = github.hold(TOKENS);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const requested = requestToken(token);
    await vi.waitUntil(() => github.requestsOf(TOKENS).length === 1);

    vi.advanceTimersByTime(35_000);

    expect(await requested).toBe(502);
    vi.useRealTimers();
    answerRefresh();
    expect(await requestToken(token)).toMatch(/^secret-user-/);
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
  });

  it('that takes 35 seconds is not followed by a request for a credential', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = github.hold(TOKENS);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const requested = requestToken(token);
    await vi.waitUntil(() => github.requestsOf(TOKENS).length === 1);
    vi.advanceTimersByTime(35_000);
    await requested;
    vi.useRealTimers();

    answerRefresh();
    await logins.drain();
    await readRow();

    expect(github.requestsOf(NARROW)).toEqual([]);
  });

  it('ends before a new login, which wins', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = github.hold(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => github.requestsOf(TOKENS)).toHaveLength(1);

    github.answers[ACCOUNT] = () => Response.json({id: 43, login: 'ada-work'});
    github.answers[TOKENS] = () =>
      Response.json({access_token: 'secret-new', refresh_token: 'secret', expires_in: 28_800});
    const saved = finishSignIn(privateApp, ADA, await startSignIn(privateApp, ADA));
    // Another user does not wait
    await signIn(GRACE);
    answerRefresh();

    expect(await requested).toBe('secret-user-1');
    expect((await saved).status).toBe(302);
    expect((await readRow()).accountName).toBe('ada-work');
    await requestToken(token);
    expect(github.requestsOf(NARROW).at(-1)?.body.access_token).toBe('secret-new');
  });

  it('ends before a logout, which wins', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const answerRefresh = github.hold(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => github.requestsOf(TOKENS)).toHaveLength(1);

    const removed = signOut(ADA);
    answerRefresh();
    await Promise.all([requested, removed]);

    expect(github.requestsOf(END).map(({body}) => body)).toEqual([
      {access_token: 'secret-access-1'},
    ]);
    expect(await readRow()).toBeUndefined();
    expect(await requestToken(token)).toBe('secret-app');
  });

  it('is stored before a shutdown goes on', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    const {encryptedSecrets} = await readRow();
    const answerRefresh = github.hold(TOKENS);
    const requested = requestToken(token);
    await expect.poll(() => github.requestsOf(TOKENS)).toHaveLength(1);

    let isDrained = false;
    const drained = logins.drain().then(() => {
      isDrained = true;
    });
    // Another request to Postgres, which takes longer than to end at once
    await readRow();
    expect(isDrained).toBe(false);
    answerRefresh();
    await drained;

    expect((await readRow()).encryptedSecrets).not.toBe(encryptedSecrets);
    await requested;
  });
});

describe('a login that GitHub refuses', () => {
  it.each([
    [
      'a refresh with HTTP 200',
      () => Response.json({error: 'incorrect_client_credentials', error_description: 'secret'}),
    ],
    ['a refresh with HTTP 400', () => Response.json({error: 'secret-refresh-0'}, {status: 400})],
  ])('by %s is no longer used, and alerts once', async (_answer, answer) => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    github.answers[TOKENS] = answer;

    const tokens = await Promise.all([requestToken(token), requestToken(token, 'nat-e/docs')]);

    expect(tokens).toEqual(['secret-app', 'secret-app']);
    expect(await requestToken(token)).toBe('secret-app');
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
    expect(alerts).toEqual(['github']);
    expect(await readRow()).toMatchObject({accountName: 'ada-l', needsLogin: true});
  });

  it('is in the inbox of all users, with the name of its account', async () => {
    await signIn(ADA, 0);
    github.answers[TOKENS] = () => Response.json({error: 'bad_refresh_token'});
    await requestToken(await startWorkspace(ADA));

    const response = await privateApp.request('/v1/inbox', {
      headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    });

    expect((await response.json()).items).toMatchObject([
      {kind: 'provider_login', name: 'github', project: null, detail: 'Login of ada-l ended'},
    ]);
  });

  it('works again after a new login', async () => {
    await signIn(ADA, 0);
    const token = await startWorkspace(ADA);
    github.answers[TOKENS] = () => Response.json({error: 'bad_refresh_token'});
    expect(await requestToken(token)).toBe('secret-app');

    await signIn(ADA);

    expect((await readRow()).needsLogin).toBe(false);
    expect(await requestToken(token)).toBe('secret-user-1');
  });
});

describe('an access token that GitHub refuses', () => {
  /** Makes GitHub only narrow other access tokens than this one. */
  function refuseToken(refusedToken: string): void {
    const narrow = github.answers[NARROW];
    github.answers[NARROW] = () =>
      github.requestsOf(NARROW).at(-1)?.body.access_token === refusedToken
        ? Response.json({message: 'secret'}, {status: 404})
        : (narrow?.() ?? Response.error());
  }

  it('is renewed once for two requests, which both get a token', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    refuseToken('secret-access-0');

    const tokens = await Promise.all([requestToken(token), requestToken(token, 'nat-e/docs')]);

    expect(tokens).toEqual([
      expect.stringMatching(/^secret-user-/),
      expect.stringMatching(/^secret-user-/),
    ]);
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
    expect(alerts).toEqual([]);
  });

  it('takes back all tokens if the login cannot be renewed', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    refuseToken('secret-access-0');
    github.answers[TOKENS] = () => Response.json({error: 'bad_refresh_token'});

    expect(await requestToken(token, 'nat-e/app')).toBe('secret-app');

    expect(await requestToken(token)).toBe('secret-app');
    expect(alerts).toEqual(['github']);
  });

  it('takes back all tokens made from it, also while GitHub does not renew it', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    expect(await requestToken(token)).toBe('secret-user-1');
    refuseToken('secret-access-0');
    github.answers[TOKENS] = () => new Response(null, {status: 500});

    expect(await requestToken(token, 'nat-e/app')).toBe(502);

    expect(await requestToken(token)).toBe(502);
  });

  it('only fails the request if the new one is refused too, without a loop', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    github.answers[NARROW] = () => new Response('secret', {status: 404});

    expect(await requestToken(token)).toBe(502);

    expect(github.requestsOf(NARROW)).toHaveLength(2);
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
    expect((await readRow()).needsLogin).toBe(false);
  });
});

describe('a failure of GitHub', () => {
  it('ends a request that runs for 35 seconds', async () => {
    await signIn(ADA);
    const token = await startWorkspace(ADA);
    const answer = github.hold(NARROW);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const requested = requestToken(token);
    await vi.waitUntil(() => github.requestsOf(NARROW).length === 1);

    vi.advanceTimersByTime(35_000);

    expect(await requested).toBe(502);
    expect(github.requestsOf(NARROW)[0]?.init.signal?.aborted).toBe(true);
    answer();
  });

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

    for (const request of [TOKENS, NARROW]) {
      const works = github.answers[request];
      github.answers[request] = answer;
      expect(await requestToken(token)).toBe(status);
      expect(await readRow()).toMatchObject({needsLogin: false, accountName: 'ada-l'});
      github.answers[request] = works ?? (() => Response.error());
    }

    expect(alerts).toEqual([]);
    expect(await requestToken(token)).toBe('secret-user-2');
  });

  it('for a repo that the app does not have is a refusal of the repo', async () => {
    await signIn(ADA);
    github.answers[NARROW] = () => new Response('secret', {status: 403});

    expect(await requestToken(await startWorkspace(ADA))).toBe(403);
    expect((await readRow()).needsLogin).toBe(false);
  });
});
