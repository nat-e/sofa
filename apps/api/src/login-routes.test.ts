import {createHash, randomBytes} from 'node:crypto';
import {
  API_VERSION_HEADER,
  LoginListResponseSchema,
  type LoginStatus,
  MIN_CLI_VERSION,
  type User,
} from '@sofa/contract';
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
  startSignIn,
  TOKENS,
} from '../test/fake-github.ts';
import {encryptionOptions, headersOf, PRIVATE_URL} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {GitHubOAuth} from './github-oauth.ts';
import {createPrivateApp} from './private-app.ts';
import {UserLogins} from './user-logins.ts';

const ADA: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const GRACE: User = {login: 'grace@example.com', name: 'Grace Hopper'};
const SIGNED_OUT: LoginStatus = {
  service: 'github',
  project: null,
  account: null,
  status: 'not_configured',
  loginUrl: `${PRIVATE_URL}/login/github`,
};
const SIGNED_IN: LoginStatus = {...SIGNED_OUT, account: 'ada-l', status: 'ready'};

let database: Database;
let sql: Client;
let github: FakeGitHub;
let app: Hono;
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
  app = createApp({hasGitHub: true});
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();
  expect(logs).not.toMatch(/secret|state=/);
});

function createApp({hasGitHub}: {hasGitHub: boolean}): Hono {
  const oauth = new GitHubOAuth(CLIENT);
  const workspaces = createTestManager(database, new FakeCluster());
  return createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces,
    schedules: workspaces.schedules,
    events: workspaces.events,
    userLogins: new UserLogins({
      database,
      encryptionKey: randomBytes(32),
      callbackUrl: `${PRIVATE_URL}/login/callback`,
      serviceOf: () => oauth,
      onLoginNeeded(_userId, service) {
        alerts.push(service);
      },
      onSignedIn: () => undefined,
    }),
    hasGitHub,
    version: 'dev',
  });
}

/** Opens a page in the browser of a user, or of nobody. */
async function openPage(user: User | null, path: string, headers: Record<string, string> = {}) {
  return app.request(path, {headers: {...headersOf(user), ...headers}});
}

/** Sends a request of the CLI of a user, or of nobody. */
async function call(user: User | null, method: string, path: string) {
  const response = await app.request(`/v1/logins${path}`, {
    method,
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION, ...headersOf(user)},
  });
  return {status: response.status, body: await response.json()};
}

/** Returns the login of a user to GitHub, as the CLI sees it. */
async function findLogin(user: User) {
  const {body} = await call(user, 'GET', '');
  return LoginListResponseSchema.parse(body).logins[0];
}

async function readRows() {
  return (await sql.query('SELECT * FROM "UserLogin"')).rows;
}

describe('the sign-in to GitHub', () => {
  it('sends the browser to GitHub, and stores the login encrypted', async () => {
    expect(await findLogin(ADA)).toEqual(SIGNED_OUT);

    const response = await openPage(ADA, '/login/github', {'sec-fetch-site': 'none'});
    const url = new URL(response.headers.get('location') ?? '');
    expect([response.status, url.origin, url.pathname]).toEqual([
      302,
      'https://github.com',
      '/login/oauth/authorize',
    ]);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual({
      client_id: 'client-id',
      redirect_uri: `${PRIVATE_URL}/login/callback/github`,
      state: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge: expect.any(String),
      code_challenge_method: 'S256',
    });

    const callback = await finishSignIn(app, ADA, url.searchParams);
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/login/done');

    const exchange = github.requestsOf(TOKENS)[0]?.body ?? {};
    expect(exchange).toEqual({
      client_id: 'client-id',
      client_secret: 'secret-client',
      code: 'secret-code',
      redirect_uri: params.redirect_uri,
      code_verifier: expect.any(String),
    });
    const challenge = createHash('sha256').update(String(exchange.code_verifier));
    expect(challenge.digest('base64url')).toBe(params.code_challenge);
    expect(github.requestsOf(ACCOUNT)[0]?.init.headers).toMatchObject({
      authorization: 'Bearer secret-access-1',
    });

    expect(await findLogin(ADA)).toEqual(SIGNED_IN);
    expect(await findLogin(GRACE)).toEqual(SIGNED_OUT);
    const rows = await readRows();
    expect(rows).toMatchObject([{service: 'github', accountId: '42', accountName: 'ada-l'}]);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('ends on a page that the user can reload', async () => {
    const callback = await finishSignIn(app, ADA, await startSignIn(app, ADA));
    const path = callback.headers.get('location') ?? '';

    for (const page of [await openPage(ADA, path), await openPage(ADA, path)]) {
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(await page.text()).toContain('You are signed in');
    }
    expect(await findLogin(ADA)).toEqual(SIGNED_IN);
  });

  it('logs the path of the callback, and nothing of its query', async () => {
    await finishSignIn(app, ADA, await startSignIn(app, ADA));

    expect(logs).toContain('"path":"/login/callback/github"');
    expect(logs).not.toContain('?');
  });

  it('works once', async () => {
    const signIn = await startSignIn(app, ADA);

    const pages = await Promise.all([
      finishSignIn(app, ADA, signIn),
      finishSignIn(app, ADA, signIn),
    ]);

    expect(pages.map(({status}) => status).sort()).toEqual([302, 400]);
    expect(github.requestsOf(TOKENS)).toHaveLength(1);
  });

  it('stores nothing for another user, another service or another state, and goes on', async () => {
    const signIn = await startSignIn(app, ADA);
    const state = signIn.get('state') ?? '';

    const pages = [
      await finishSignIn(app, GRACE, signIn),
      await finishSignIn(app, null, signIn),
      await openPage(ADA, `/login/callback/other?code=secret-code&state=${state}`),
      await openPage(ADA, '/login/callback/github?code=secret-code&state=secret-other'),
      await openPage(ADA, '/login/callback/github?code=secret-code'),
    ];

    expect(pages.map(({status}) => status)).toEqual([400, 403, 400, 400, 400]);
    expect(github.sent).toEqual([]);
    expect(await readRows()).toEqual([]);
    expect((await finishSignIn(app, ADA, signIn)).status).toBe(302);
  });

  it('ends after 10 minutes', async () => {
    const signIn = await startSignIn(app, ADA);
    vi.useFakeTimers({toFake: ['Date'], now: Date.now() + 10 * 60_000});

    expect((await finishSignIn(app, ADA, signIn)).status).toBe(400);
    expect(github.sent).toEqual([]);
  });

  it('replaces the one that the user started before', async () => {
    const first = await startSignIn(app, ADA);
    const ofGrace = await startSignIn(app, GRACE);
    const second = await startSignIn(app, ADA);

    expect((await finishSignIn(app, ADA, first)).status).toBe(400);
    expect((await finishSignIn(app, ADA, second)).status).toBe(302);
    expect((await finishSignIn(app, GRACE, ofGrace)).status).toBe(302);
  });

  it('replaces the login that the user has', async () => {
    await github.signIn(app, ADA);
    github.answers[ACCOUNT] = () => Response.json({id: 43, login: 'ada-work'});

    await github.signIn(app, ADA);

    expect(await readRows()).toMatchObject([{accountId: '43', accountName: 'ada-work'}]);
  });

  it.each(['error=access_denied&error_description=secret', 'error=secret-code', 'code='])(
    'stores nothing if GitHub comes back with %s',
    async query => {
      const signIn = await startSignIn(app, ADA);

      const page = await openPage(
        ADA,
        `/login/callback/github?${query}&state=${signIn.get('state')}`,
      );

      expect(page.status).toBe(400);
      expect(await page.text()).toContain('refused or cancelled');
      expect(github.sent).toEqual([]);
      expect(await readRows()).toEqual([]);
    },
  );

  it.each<[string, string, () => Response, number]>([
    ['refuses the code', TOKENS, () => Response.json({error: 'bad_verification_code'}), 400],
    ['fails', TOKENS, () => Response.json({error: 'secret'}, {status: 500}), 502],
    ['gives no refresh token', TOKENS, () => Response.json({access_token: 'secret'}), 502],
    ['refuses the token', ACCOUNT, () => Response.json({message: 'secret'}, {status: 401}), 502],
    ['says no account', ACCOUNT, () => Response.json({login: 'secret'}), 502],
    ['gives a name that is none', ACCOUNT, () => Response.json({id: 1, login: 'secret name'}), 502],
    ['answers with a text', ACCOUNT, () => new Response('secret'), 502],
    [
      'does not answer',
      ACCOUNT,
      () => {
        throw new TypeError('secret');
      },
      502,
    ],
  ])('stores nothing if GitHub %s', async (_problem, request, answer, status) => {
    github.answers[request] = answer;

    const page = await finishSignIn(app, ADA, await startSignIn(app, ADA));

    expect(page.status).toBe(status);
    expect(await page.text()).not.toContain('secret');
    expect(await readRows()).toEqual([]);
    expect(alerts).toEqual([]);
  });
});

describe('the pages', () => {
  it.each<Record<string, string>>([
    {'sec-fetch-site': 'cross-site'},
    {'sec-fetch-site': 'same-site'},
    {'sec-fetch-site': 'none', 'sec-purpose': 'prefetch;prerender'},
    {purpose: 'prefetch'},
    {'x-moz': 'prefetch'},
  ])('start no sign-in with %j, but have a link', async headers => {
    const signIn = await startSignIn(app, ADA);

    const page = await openPage(ADA, '/login/github', headers);

    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<a href="/login/github">Continue</a>');
    // The one that the user started goes on
    expect((await finishSignIn(app, ADA, signIn)).status).toBe(302);
  });

  it('start a sign-in from that link', async () => {
    const page = await openPage(ADA, '/login/github', {'sec-fetch-site': 'same-origin'});

    expect(page.status).toBe(302);
  });

  it('are not stored, framed or named to other websites', async () => {
    const pages = [
      await openPage(ADA, '/login/github'),
      await openPage(ADA, '/login/github', {'sec-fetch-site': 'cross-site'}),
      await openPage(null, '/login/github'),
      await openPage(ADA, '/login/callback/github'),
      await finishSignIn(app, ADA, await startSignIn(app, ADA)),
      await openPage(ADA, '/login/done'),
    ];

    expect(pages.map(({status}) => status)).toEqual([302, 200, 403, 400, 302, 200]);
    for (const {headers} of pages) {
      expect(headers.get('cache-control')).toBe('no-store');
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('content-security-policy')).toMatch(
        /^default-src 'none';.* frame-ancestors 'none'$/,
      );
    }
  });

  it('say so if nobody knows who the user is', async () => {
    const page = await openPage(null, '/login/github');

    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('Tailscale did not say who you are');
  });

  it('say so if Sofa fails, without the reason', async () => {
    await database.close();

    const page = await openPage(ADA, '/login/github');

    expect(page.status).toBe(500);
    expect(await page.text()).toContain('Something went wrong in Sofa');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(logs).toContain('Sign-in page failed');
  });

  it('say so without a GitHub App', async () => {
    app = createApp({hasGitHub: false});

    const page = await openPage(ADA, '/login/github');

    expect(page.status).toBe(503);
    expect(await page.text()).toContain('Sofa has no GitHub App');
  });
});

describe('/v1/logins', () => {
  it('needs a user', async () => {
    const refusal = {status: 403, body: {error: {code: 'USER_REQUIRED'}}};
    expect(await call(null, 'GET', '')).toMatchObject(refusal);
    expect(await call(null, 'DELETE', '/github')).toMatchObject(refusal);
  });

  it('needs a CLI that is recent enough', async () => {
    expect((await app.request('/v1/logins', {headers: headersOf(ADA)})).status).toBe(426);
  });

  it('has nothing to sign in to without a GitHub App', async () => {
    app = createApp({hasGitHub: false});

    expect(await call(ADA, 'GET', '')).toEqual({status: 200, body: {user: ADA, logins: []}});
    expect(await call(ADA, 'DELETE', '/github')).toMatchObject({
      status: 503,
      body: {error: {code: 'GITHUB_NOT_CONFIGURED'}},
    });
  });

  it('says that GitHub needs a new sign-in', async () => {
    await github.signIn(app, ADA);
    await sql.query('UPDATE "UserLogin" SET "needsLogin" = true');

    expect(await findLogin(ADA)).toEqual({...SIGNED_IN, status: 'needs_login'});
  });
});

describe('the end of a login', () => {
  it('ends all its tokens at GitHub', async () => {
    await github.signIn(app, ADA);

    expect(await call(ADA, 'DELETE', '/github')).toEqual({status: 200, body: SIGNED_OUT});

    expect(github.requestsOf(END).map(({body}) => body)).toEqual([
      {access_token: 'secret-access-0'},
    ]);
    expect(await readRows()).toEqual([]);
  });

  it('refreshes an access token that has expired, which GitHub needs', async () => {
    await github.signIn(app, ADA, 0);

    await call(ADA, 'DELETE', '/github');

    expect(github.requestsOf(END).map(({body}) => body)).toEqual([
      {access_token: 'secret-access-1'},
    ]);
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
    await github.signIn(app, ADA, 0);
    github.answers[request] = answer;

    expect(await call(ADA, 'DELETE', '/github')).toEqual({status: 200, body: SIGNED_OUT});

    expect(await readRows()).toEqual([]);
    expect(alerts).toEqual([]);
    expect(logs).toContain('Login not ended at its service');
  });

  it('does nothing without a login', async () => {
    expect(await call(ADA, 'DELETE', '/github')).toEqual({status: 200, body: SIGNED_OUT});
    expect(github.sent).toEqual([]);
  });
});
