import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import type {LoginStatus, ProviderId, ProviderStatus} from '@sofa/contract';
import {TOKEN_URLS} from '@sofa/contract/oauth';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {type Answer, type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import type {Terminal} from './terminal.ts';

const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const DAILY_PROJECT_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const PROJECT_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';

const NONE: ProviderStatus = {
  provider: 'google',
  status: 'not_configured',
  expiresAt: null,
  lastError: null,
  updatedAt: null,
};

/** The user's own login to GitHub, before they sign in. */
const GITHUB: LoginStatus = {
  service: 'github',
  project: null,
  account: null,
  status: 'not_configured',
  loginUrl: 'https://sofa.example/login/github',
};

/** The user's own login to the Metorial of a project, before they sign in. */
const METORIAL: LoginStatus = {
  service: 'metorial',
  project: 'life',
  account: null,
  status: 'not_configured',
  loginUrl: 'https://sofa.example/login/metorial/life',
};

let directory: string;
let api: FakeApi;
let browserCalls: () => string[][];
/** The requests to the providers so far. */
let providerRequests: Array<{
  url: string;
  contentType: string | null;
  body: string;
  init: RequestInit;
}>;
/** The answers of the providers, by address. */
let providerAnswers: Record<string, () => Response>;
/** The messages to the user so far. */
let messages: string[];

/** Returns an answer with tokens and these fields. */
function tokens(fields: object = {}): () => Response {
  return () =>
    Response.json({
      access_token: 'secret-access',
      refresh_token: 'secret-refresh',
      expires_in: 28_800,
      ...fields,
    });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-login-'));
  vi.stubEnv('PATH', `${directory}${delimiter}${process.env.PATH}`);
  browserCalls = fakeCommand(directory, process.platform === 'darwin' ? 'open' : 'xdg-open');
  api = await startFakeApi();
  vi.stubEnv('SOFA_API_URL', api.url);
  api.answer = request =>
    request.startsWith('GET')
      ? [200, {providers: []}]
      : [
          200,
          {
            ...NONE,
            provider: request.split('/').at(-1),
            status: 'ready',
            expiresAt: new Date(Date.now() + 479 * 60_000).toISOString(),
          },
        ];

  messages = [];
  providerRequests = [];
  providerAnswers = {
    [TOKEN_URLS.anthropic]: tokens(),
    [TOKEN_URLS.openai]: tokens({id_token: 'id', scope: `openid ${DIRECT_SCOPE}`}),
    [TOKEN_URLS.google]: tokens(),
  };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = String(input);
    if (!url.startsWith('https:')) {
      return realFetch(input, init);
    }
    const {headers, body} = new Request(url, init);
    const contentType = headers.get('content-type');
    providerRequests.push({url, contentType, body: await new Response(body).text(), init});
    const answer = providerAnswers[url];
    if (!answer) {
      throw new TypeError('fetch failed');
    }
    return answer();
  });
});

afterEach(() => {
  api.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // The browser can still write its call there
  rmSync(directory, {recursive: true, maxRetries: 5});
});

type OnUrl = (url: URL) => string | null | Promise<string | null>;

/**
 * Returns a terminal whose user does this once they see the address to sign in at, and types what it
 * returns. They only wait if that is null.
 */
function terminalOf(onUrl: OnUrl): Terminal {
  return {
    ...TERMINAL,
    notify(message) {
      messages.push(message);
    },
    async promptLine(_message, signal) {
      const text = await onUrl(shownUrl());
      if (text !== null) {
        return text;
      }
      if (!signal.aborted) {
        await once(signal, 'abort');
      }
      return null;
    },
  };
}

/** Returns the last address where the user should sign in. */
function shownUrl(): URL {
  const url = messages
    .join('\n')
    .match(/https:\S+/g)
    ?.at(-1);
  if (url === undefined) {
    throw new Error('No address');
  }
  return new URL(url);
}

/** Returns the address that a provider sends the browser to, with these parameters changed. */
function redirect(url: URL, changes: Record<string, string> = {}): string {
  const target = new URL(url.searchParams.get('redirect_uri') ?? '');
  const isOpenAi = url.hostname === 'auth.openai.com';
  target.search = new URLSearchParams({
    code: 'the-code',
    state: url.searchParams.get('state') ?? '',
    ...(isOpenAi ? {client_id: 'app_issued'} : {}),
    ...changes,
  }).toString();
  return target.href;
}

/** Follows the provider's redirect, like the browser on this machine. */
async function browse(url: string): Promise<Response> {
  return fetch(url.replace('//localhost:', '//127.0.0.1:'));
}

/** A terminal whose user signs in with the browser on this machine. */
const WITH_BROWSER = terminalOf(async url => {
  expect((await browse(redirect(url))).status).toBe(200);
  return null;
});

function login(provider: ProviderId, terminal: Terminal, ...options: string[]): Promise<string> {
  return runCli(['login', provider, ...options], terminal);
}

/** Listens on a port of this machine until the test ends. */
async function occupy(port: number): Promise<void> {
  const server: Server = createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
  });
}

describe('sofa login', () => {
  it('signs in to anthropic with the browser', async () => {
    const output = await login('anthropic', WITH_BROWSER);

    expect(output).toBe('Logged in to anthropic (expires in ~8h). Running workspaces updated.');
    const url = shownUrl();
    const {
      state,
      code_challenge: challenge,
      redirect_uri: redirectUri,
      ...params
    } = Object.fromEntries(url.searchParams);
    expect(url.origin + url.pathname).toBe('https://claude.ai/oauth/authorize');
    expect(params).toEqual({
      code: 'true',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      response_type: 'code',
      scope:
        'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
      code_challenge_method: 'S256',
    });
    expect(state).toMatch(/^[\w-]{43}$/);
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    await expect.poll(browserCalls).toEqual([[url.href]]);

    const [request] = providerRequests;
    expect(request).toMatchObject({url: TOKEN_URLS.anthropic, contentType: 'application/json'});
    expect(request?.init.redirect).toBe('error');
    const {code_verifier: verifier, ...body} = JSON.parse(request?.body ?? '');
    expect(body).toEqual({
      grant_type: 'authorization_code',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      code: 'the-code',
      state,
      redirect_uri: redirectUri,
    });
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);

    expect(api.requests).toEqual(['GET /v1/providers', 'PUT /v1/providers/anthropic']);
    expect(api.bodies).toEqual([
      {access: 'secret-access', refresh: 'secret-refresh', expiresAt: expect.any(String)},
    ]);
    expect(messages.join('')).not.toContain('secret');
  });

  it('signs in to openai as the client that it issues', async () => {
    await login('openai', WITH_BROWSER);

    const url = shownUrl();
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'Sofa',
      ext_agent_host_id: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:1455/auth/callback',
      resource: 'https://api.openai.com/v1',
      scope: `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`,
      state: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
      nonce: expect.stringMatching(/^[\w-]{43}$/),
    });
    const [request] = providerRequests;
    expect(request?.contentType).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({
      grant_type: 'authorization_code',
      client_id: 'app_issued',
      code: 'the-code',
      code_verifier: expect.stringMatching(/^[\w-]{43}$/),
      redirect_uri: 'http://127.0.0.1:1455/auth/callback',
      resource: 'https://api.openai.com/v1',
    });
    expect(api.bodies).toEqual([
      expect.objectContaining({clientId: 'app_issued', scopes: ['openid', DIRECT_SCOPE]}),
    ]);
  });

  it('signs in to google, and finds the project', async () => {
    providerAnswers[PROJECT_URL] = () => Response.json({cloudaicompanionProject: {id: 'proj'}});

    await login('google', WITH_BROWSER);

    const url = shownUrl();
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      redirect_uri: 'http://localhost:51121/oauth-callback',
      access_type: 'offline',
      prompt: 'consent',
      code_challenge_method: 'S256',
    });
    expect(providerRequests.map(request => request.url)).toEqual([
      TOKEN_URLS.google,
      DAILY_PROJECT_URL,
      PROJECT_URL,
    ]);
    expect(Object.fromEntries(new URLSearchParams(providerRequests[0]?.body))).toMatchObject({
      grant_type: 'authorization_code',
      client_secret: expect.any(String),
      redirect_uri: 'http://localhost:51121/oauth-callback',
    });
    expect(providerRequests[1]?.body).toBe('{"metadata":{"ideType":"ANTIGRAVITY"}}');
    expect(api.bodies).toEqual([expect.objectContaining({projectSegments: 'proj|proj'})]);
  });

  it.each([{}, {cloudaicompanionProject: ''}, {cloudaicompanionProject: 'a|b'}])(
    'signs in to google without a project when it answers %j',
    async answer => {
      providerAnswers[DAILY_PROJECT_URL] = () => Response.json(answer);

      await login('google', WITH_BROWSER);

      expect(api.bodies).toEqual([
        {access: 'secret-access', refresh: 'secret-refresh', expiresAt: expect.any(String)},
      ]);
    },
  );

  it('takes a minute off the life of the token', async () => {
    const before = Date.now();

    await login('anthropic', WITH_BROWSER);

    const [body] = api.bodies;
    const expiresAt = Date.parse(
      typeof body === 'object' && body && 'expiresAt' in body ? String(body.expiresAt) : '',
    );
    expect(expiresAt).toBeGreaterThanOrEqual(before + 28_740_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 28_740_000);
  });

  it('prints only JSON with --json, also into another program', async () => {
    const terminal = {...WITH_BROWSER, isInteractive: false};

    const output = await login('anthropic', terminal, '--json');

    expect(JSON.parse(output)).toMatchObject({provider: 'anthropic', status: 'ready'});
  });

  it('writes no file', async () => {
    vi.stubEnv('HOME', directory);
    vi.stubEnv('TMPDIR', directory);

    await login('anthropic', WITH_BROWSER, '--no-browser');

    expect(readdirSync(directory)).toEqual([process.platform === 'darwin' ? 'open' : 'xdg-open']);
  });

  it.each<[ProviderId, string, (url: URL) => string]>([
    ['anthropic', 'the address', url => redirect(url)],
    ['anthropic', 'code#state', url => `the-code#${url.searchParams.get('state')}`],
    ['anthropic', 'parameters', url => new URL(redirect(url)).search.slice(1)],
    ['anthropic', 'the code', () => ' the-code \n'],
    ['openai', 'the address', url => ` ${redirect(url)} `],
    ['google', 'the address', url => redirect(url)],
    ['google', 'the code', () => 'the-code'],
  ])('signs in to %s with %s that the user pastes', async (provider, _name, paste) => {
    await login(provider, terminalOf(paste), '--no-browser');

    expect(providerRequests[0]?.body).toContain('the-code');
    expect(api.requests).toHaveLength(2);
    expect(browserCalls()).toEqual([]);
  });

  it('asks again after an empty line', async () => {
    const lines = ['', '  ', 'the-code'];

    await login(
      'google',
      terminalOf(() => lines.shift() ?? null),
      '--no-browser',
    );

    expect(lines).toEqual([]);
  });

  it.each<[ProviderId, string, (url: URL) => string, string]>([
    ['anthropic', 'another state', url => redirect(url, {state: 'x'}), 'another login'],
    ['anthropic', 'another state', () => 'the-code#x', 'another login'],
    ['anthropic', 'no code', () => 'code=', 'gave no code'],
    ['openai', 'only the code', () => 'the-code', 'Paste the whole address'],
    ['openai', 'another state', url => redirect(url, {state: 'x'}), 'another login'],
    ['openai', 'an error', url => redirect(url, {error: 'access_denied'}), 'access_denied'],
    ['openai', 'no client', url => redirect(url, {client_id: ''}), 'did not issue a client'],
    ['openai', 'another host', url => redirect(url).replace('127.0.0.1', 'evil'), 'Paste the'],
    ['openai', 'another path', url => redirect(url).replace('/auth/', '/other/'), 'Paste the'],
    ['google', 'an error', url => redirect(url, {error: 'a\u001b[2J'}), 'google refused'],
    ['google', 'no state', url => redirect(url).replace('state=', 'x='), 'Paste the whole'],
    ['google', 'a part of the address', () => 'code=the-code&state=x', 'Paste the whole'],
    ['google', 'several words', () => 'the code', 'Paste the whole'],
  ])('refuses a paste for %s with %s', async (provider, _name, paste, message) => {
    const run = login(provider, terminalOf(paste), '--no-browser');

    await expect(run).rejects.toThrow(message);
    await expect(run).rejects.not.toThrow('\u001b');
    expect(providerRequests).toEqual([]);
    expect(api.bodies).toEqual([]);
  });

  it('ignores requests that are not the answer to this login', async () => {
    const statuses: number[] = [];
    const terminal = terminalOf(async url => {
      const target = redirect(url);
      statuses.push((await browse(redirect(url, {state: 'x'}))).status);
      statuses.push((await browse(target.replace('/callback', '/other'))).status);
      const local = target.replace('//localhost:', '//127.0.0.1:');
      statuses.push((await fetch(local, {method: 'POST'})).status);
      const page = await browse(target);
      statuses.push(page.status);
      expect(await page.text()).not.toContain('the-code');
      return null;
    });

    await login('anthropic', terminal);

    expect(statuses).toEqual([400, 404, 404, 200]);
    expect(providerRequests).toHaveLength(1);
  });

  it.each<[ProviderId, number]>([
    ['openai', 1455],
    ['google', 51_121],
  ])('fails for %s when its port is in use', async (provider, port) => {
    await occupy(port);

    await expect(login(provider, TERMINAL)).rejects.toThrow(`Port ${port} is in use`);

    expect(browserCalls()).toEqual([]);
  });

  it('uses another port for anthropic when its own is in use', async () => {
    await occupy(53_692);

    await login('anthropic', WITH_BROWSER);

    expect(shownUrl().searchParams.get('redirect_uri')).not.toContain('53692');
  });

  it('frees its port at the end, even if the browser stays connected', async () => {
    for (const _attempt of [1, 2]) {
      await login('openai', WITH_BROWSER);
    }

    expect(api.bodies).toHaveLength(2);
  });

  it('is cancelled when the user leaves the prompt', async () => {
    const terminal = {...terminalOf(() => null), promptLine: () => Promise.resolve(null)};

    await expect(login('openai', terminal)).rejects.toThrow('Login cancelled');
    await occupy(1455);
  });

  it('is cancelled by a signal, also while the provider does not answer', async () => {
    const listeners = process.listeners('SIGINT');
    const interrupt = () => {
      const [listener] = process.listeners('SIGINT').filter(other => !listeners.includes(other));
      listener?.('SIGINT');
      return null;
    };
    await expect(login('openai', terminalOf(interrupt))).rejects.toThrow('Login cancelled');

    providerAnswers[TOKEN_URLS.openai] = () => {
      interrupt();
      throw new TypeError('aborted');
    };
    await expect(login('openai', WITH_BROWSER)).rejects.toThrow('Login cancelled');

    expect(process.listeners('SIGINT')).toEqual(listeners);
    await occupy(1455);
  });

  it('ends after five minutes', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const terminal = terminalOf(() => {
      vi.advanceTimersByTime(5 * 60_000);
      return null;
    });

    await expect(login('openai', terminal)).rejects.toThrow('took too long');
  });

  it.each<[ProviderId, string, () => Response, string]>([
    ['anthropic', 'a refusal', () => new Response('secret', {status: 400}), 'HTTP 400'],
    ['anthropic', 'a text', () => new Response('secret'), 'without valid tokens'],
    ['anthropic', 'no refresh token', tokens({refresh_token: undefined}), 'without valid tokens'],
    ['google', 'no life', tokens({expires_in: 0}), 'without valid tokens'],
    ['openai', 'no ID token', tokens({scope: DIRECT_SCOPE}), 'without valid tokens'],
    ['openai', 'not enough rights', tokens({id_token: 'id', scope: 'openid'}), DIRECT_SCOPE],
  ])('fails when %s answers with %s', async (provider, _name, answer, message) => {
    providerAnswers[TOKEN_URLS[provider]] = answer;

    const run = login(provider, WITH_BROWSER);

    await expect(run).rejects.toThrow(message);
    await expect(run).rejects.not.toThrow('secret');
    expect(api.bodies).toEqual([]);
  });

  it('fails before the browser opens when the API cannot store the login', async () => {
    api.answer = () => refusal(503, 'Sofa has no key');

    await expect(login('openai', TERMINAL)).rejects.toThrow('Sofa has no key');

    expect(browserCalls()).toEqual([]);
  });

  it('needs a terminal', async () => {
    const run = login('openai', {...TERMINAL, canPrompt: false});

    await expect(run).rejects.toThrow('Signing in needs a terminal');
    expect(api.requests).toEqual([]);
  });
});

describe('sofa login github', () => {
  beforeEach(() => {
    api.answer = () => [200, {user: WORKSPACE.user, logins: [GITHUB]}];
  });

  it('opens the page of the API, and ends', async () => {
    expect(await runCli(['login', 'github'])).toBe(
      `Sign in to github in a browser, which shows the result:\n\n${GITHUB.loginUrl}`,
    );

    await expect.poll(browserCalls, {timeout: 4_000}).toEqual([[GITHUB.loginUrl]]);
    expect(api.requests).toEqual(['GET /v1/logins']);
  });

  it('opens no browser with --no-browser, and prints JSON with --json', async () => {
    const output = await runCli(['login', 'github', '--no-browser', '--json']);

    expect(JSON.parse(output)).toEqual(GITHUB);
    expect(browserCalls()).toEqual([]);
  });

  it.each<[string, Answer, string]>([
    ['nobody knows who the user is', refusal(403, 'Who are you?'), 'Who are you?'],
    [
      'Sofa has no GitHub App',
      [200, {user: WORKSPACE.user, logins: []}],
      'Sofa has no GitHub App to sign in to',
    ],
    [
      'the address is not that of a page',
      [
        200,
        {
          user: WORKSPACE.user,
          logins: [{...GITHUB, loginUrl: 'file:///Applications/Calculator.app'}],
        },
      ],
      'did not answer like a Sofa API',
    ],
  ])('opens nothing if %s', async (_problem, answer, message) => {
    api.answer = () => answer;

    await expect(runCli(['login', 'github'])).rejects.toThrow(message);

    expect(browserCalls()).toEqual([]);
  });
});

describe('sofa login metorial', () => {
  beforeEach(() => {
    api.answer = () => [
      200,
      {user: WORKSPACE.user, logins: [GITHUB, {...METORIAL, project: 'art'}, METORIAL]},
    ];
  });

  it('opens the page for the project, and ends', async () => {
    expect(await runCli(['login', 'metorial', 'life'])).toBe(
      `Sign in to Metorial for life, and for all projects with the same Metorial URL, in a browser, which shows the result:\n\n${METORIAL.loginUrl}`,
    );

    await expect.poll(browserCalls, {timeout: 4_000}).toEqual([[METORIAL.loginUrl]]);
  });

  it('opens nothing for a project without Metorial', async () => {
    await expect(runCli(['login', 'metorial', 'work'])).rejects.toThrow(
      'There is no project work with Metorial',
    );
    expect(browserCalls()).toEqual([]);
  });
});

describe('sofa logout metorial', () => {
  it('ends the login', async () => {
    api.answer = () => [200, METORIAL];

    expect(await runCli(['logout', 'metorial', 'life'])).toBe(
      'Logged out of Metorial for life, and for all projects with the same Metorial URL.',
    );
    expect(api.requests).toEqual(['DELETE /v1/logins/metorial/life']);
  });

  it('sends no name that would be another path', async () => {
    await expect(runCli(['logout', 'metorial', '..'])).rejects.toThrow('Invalid name');
    expect(api.requests).toEqual([]);
  });
});

describe('sofa logout github', () => {
  beforeEach(() => {
    api.answer = () => [200, GITHUB];
  });

  it('ends the login', async () => {
    expect(await runCli(['logout', 'github'])).toBe(
      'Logged out of github. Your workspaces act as the GitHub App of Sofa.',
    );
    expect(api.requests).toEqual(['DELETE /v1/logins/github']);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['logout', 'github', '--json']))).toEqual(GITHUB);
  });
});

describe.each(['login', 'logout'])('sofa %s', command => {
  it.each([
    [
      ['mistral'],
      'Unknown provider: mistral. Choose one of anthropic, openai, google, github, metorial <project>',
    ],
    [[], 'Give the name of a provider. Choose one of anthropic, openai, google, github, metorial'],
    [['metorial'], 'Give the name of a project: metorial <project>'],
    [['metorial', ''], 'Give the name of a project: metorial <project>'],
    [['metorial', 'life', 'work'], 'Too many arguments: work'],
    [['github', 'life'], 'Too many arguments: life'],
    [['openai', 'google'], 'Too many arguments'],
    [['openai', '--all'], 'does not take --all'],
  ])('refuses %j', async (args, message) => {
    await expect(runCli([command, ...args], TERMINAL)).rejects.toThrow(message);
    expect(api.requests).toEqual([]);
  });
});

describe('sofa logout', () => {
  beforeEach(() => {
    api.answer = () => [200, NONE];
  });

  it('forgets the login', async () => {
    expect(await runCli(['logout', 'google'])).toBe(
      'Logged out of google. Running workspaces updated.',
    );
    expect(api.requests).toEqual(['DELETE /v1/providers/google']);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['logout', 'google', '--json']))).toEqual(NONE);
  });

  it('fails without a login', async () => {
    api.answer = () => refusal(404, 'There is no login for google');

    await expect(runCli(['logout', 'google'])).rejects.toThrow('There is no login for google');
  });
});

describe('sofa providers', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  const login = {...NONE, updatedAt: '2026-12-26T09:00:00.000Z'};
  const providers: ProviderStatus[] = [
    {...login, provider: 'anthropic', status: 'ready', expiresAt: '2026-12-26T17:59:00.000Z'},
    {
      ...login,
      provider: 'openai',
      status: 'needs_login',
      expiresAt: '2026-12-26T10:42:30.000Z',
      lastError: 'Refresh refused: HTTP 400, invalid_grant\u001b[2J',
    },
    {
      ...login,
      provider: 'google',
      status: 'expiring',
      expiresAt: '2026-12-26T10:00:00.000Z',
      lastError: 'Refresh failed: HTTP 503',
    },
  ];

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
  });

  it('prints each login', async () => {
    api.answer = request =>
      request === 'GET /v1/providers'
        ? [200, {providers}]
        : [
            200,
            {
              user: WORKSPACE.user,
              logins: [{...GITHUB, status: 'ready', account: 'ada-l'}, METORIAL],
            },
          ];

    expect(await runCli(['providers'])).toMatchInlineSnapshot(`
      "PROVIDER       STATUS          EXPIRES  DETAIL
      anthropic      ready           in 7h    -
      openai         needs_login     in 42m   Refresh refused: HTTP 400, invalid_grant
      google         expiring        expired  Refresh failed: HTTP 503
      github         ready           -        ada-l
      metorial life  not_configured  -        -"
    `);
  });

  /** Answers with a provider without a login, and with this about the user's own logins. */
  function answerAboutLogins(answer: Answer): void {
    api.answer = request => (request === 'GET /v1/providers' ? [200, {providers: [NONE]}] : answer);
  }

  it('prints providers without a login', async () => {
    answerAboutLogins([200, {user: WORKSPACE.user, logins: [GITHUB]}]);

    expect(await runCli(['providers'])).toMatch(
      /\ngoogle {4}not_configured {2}- {8}-\ngithub {4}not_configured {2}- {8}-$/,
    );
  });

  it('says that GitHub needs a new login', async () => {
    answerAboutLogins([
      200,
      {user: WORKSPACE.user, logins: [{...GITHUB, status: 'needs_login', account: 'ada-l'}]},
    ]);

    expect(await runCli(['providers'])).toMatch(/\ngithub {4}needs_login {5}- {8}ada-l$/);
  });

  it.each<[string, Answer]>([
    ['nobody knows who the user is', refusal(403, 'No')],
    ['Sofa has no GitHub App', [200, {user: WORKSPACE.user, logins: []}]],
  ])('leaves out GitHub if %s', async (_problem, answer) => {
    answerAboutLogins(answer);

    expect(await runCli(['providers'])).not.toContain('github');
    expect(JSON.parse(await runCli(['providers', '--json']))).toEqual({
      providers: [NONE],
      logins: [],
    });
  });

  it('fails if the API fails', async () => {
    answerAboutLogins(refusal(500, 'Internal error'));

    await expect(runCli(['providers'])).rejects.toThrow('Internal error');
  });

  it('prints JSON with --json', async () => {
    answerAboutLogins([200, {user: WORKSPACE.user, logins: [GITHUB]}]);

    expect(JSON.parse(await runCli(['providers', '--json']))).toEqual({
      providers: [NONE],
      logins: [GITHUB],
    });
  });
});
