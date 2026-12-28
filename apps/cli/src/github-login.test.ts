import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import type {Terminal} from './terminal.ts';

const DEVICE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const PAGE = 'https://github.com/login/device';
const TOKENS = {
  access_token: 'secret-access',
  refresh_token: 'secret-refresh',
  expires_in: 28_800,
};
const SIGNED_IN = {clientId: 'client-id', login: {name: 'ada-l', needsLogin: false}};
const SIGNED_OUT = {clientId: 'client-id', login: null};

/** The waits so far, in milliseconds, which do not take any time here. */
const waits = vi.hoisted((): number[] => []);
vi.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number) => {
    waits.push(ms);
  },
}));

let directory: string;
let api: FakeApi;
let browserCalls: () => string[][];
/** The forms that GitHub got so far. */
let forms: Array<[url: string, fields: object]>;
/** The next answers of GitHub about the login. */
let answers: Array<object | string>;
let messages: string;
let terminal: Terminal;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-github-'));
  vi.stubEnv('PATH', `${directory}${delimiter}${process.env.PATH}`);
  browserCalls = fakeCommand(directory, process.platform === 'darwin' ? 'open' : 'xdg-open');
  api = await startFakeApi();
  vi.stubEnv('SOFA_API_URL', api.url);
  api.answer = request => [200, request.startsWith('PUT') ? SIGNED_IN : SIGNED_OUT];

  waits.length = 0;
  messages = '';
  terminal = {
    ...TERMINAL,
    notify(message) {
      messages += message;
    },
  };
  forms = [];
  answers = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = String(input);
    if (!url.startsWith('https:')) {
      return realFetch(input, init);
    }
    expect(init).toMatchObject({redirect: 'error', headers: {accept: 'application/json'}});
    const {body} = init;
    forms.push([url, body instanceof URLSearchParams ? Object.fromEntries(body) : {}]);
    if (url === DEVICE_URL) {
      const code = {device_code: 'secret-device', user_code: 'ABCD-1234', verification_uri: PAGE};
      return Response.json({...code, interval: 5, expires_in: 900});
    }
    const answer = answers.shift();
    if (answer === undefined) {
      throw new TypeError('secret');
    }
    return typeof answer === 'string' ? new Response(answer) : Response.json(answer);
  });
});

afterEach(() => {
  api.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

describe('sofa login github', () => {
  it('shows a code, waits as long as GitHub wants, and stores the login', async () => {
    answers = [
      {error: 'authorization_pending'},
      {error: 'slow_down', interval: 10},
      {error: 'authorization_pending'},
      TOKENS,
    ];
    const before = Date.now();

    const output = await runCli(['login', 'github'], terminal);

    expect(output).toBe(
      'Logged in to github as ada-l. Your running workspaces use it from now on.',
    );
    expect(messages).toBe(`Sign in to GitHub in a browser, with the code ABCD-1234:\n\n${PAGE}\n`);
    await expect.poll(browserCalls, {timeout: 4_000}).toEqual([[PAGE]]);
    expect(waits).toEqual([5_000, 5_000, 10_000, 10_000]);
    expect(forms.slice(0, 2)).toEqual([
      [DEVICE_URL, {client_id: 'client-id'}],
      [
        TOKEN_URL,
        {
          client_id: 'client-id',
          device_code: 'secret-device',
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
      ],
    ]);
    expect(forms).toHaveLength(5);
    expect(api.requests).toEqual(['GET /v1/github-login', 'PUT /v1/github-login']);
    expect(api.bodies).toEqual([
      {accessToken: 'secret-access', refreshToken: 'secret-refresh', expiresAt: expect.any(String)},
    ]);
    const [body] = api.bodies;
    const expiresAt = Date.parse(
      typeof body === 'object' && body && 'expiresAt' in body ? String(body.expiresAt) : '',
    );
    // A minute less than GitHub says
    expect(expiresAt).toBeGreaterThanOrEqual(before + 28_740_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 28_740_000);
  });

  it('opens no browser with --no-browser, and prints JSON with --json', async () => {
    answers = [TOKENS];

    const output = await runCli(['login', 'github', '--no-browser', '--json'], terminal);

    expect(JSON.parse(output)).toEqual(SIGNED_IN);
    expect(browserCalls()).toEqual([]);
  });

  it.each<[string, object | string | undefined, string]>([
    ['the code expires', {error: 'expired_token'}, 'The code has expired. Try again'],
    ['the user refuses', {error: 'access_denied'}, 'Login cancelled'],
    ['GitHub refuses', {error: 'incorrect_client\u001b[2J'}, 'GitHub refused the login'],
    ['the tokens are missing', {access_token: 'secret'}, 'did not answer as expected: HTTP 200'],
    ['the answer is a text', 'secret', 'did not answer as expected: HTTP 200'],
    ['there is no answer', undefined, 'Cannot reach GitHub'],
  ])('fails if %s', async (_problem, answer, message) => {
    answers = answer === undefined ? [] : [answer];

    const run = runCli(['login', 'github', '--no-browser'], terminal);

    await expect(run).rejects.toThrow(message);
    await expect(run).rejects.not.toThrow('secret');
    await expect(run).rejects.not.toThrow('\u001b');
    expect(api.bodies).toEqual([]);
  });

  it.each([403, 503])('fails before it asks GitHub if the API answers HTTP %i', async status => {
    api.answer = () => refusal(status, 'No login here');

    await expect(runCli(['login', 'github'], terminal)).rejects.toThrow('No login here');

    expect(forms).toEqual([]);
    expect(browserCalls()).toEqual([]);
  });
});

describe('sofa logout github', () => {
  it('ends the login', async () => {
    expect(await runCli(['logout', 'github'])).toBe(
      'Logged out of github. Your workspaces act as the GitHub App of Sofa.',
    );
    expect(api.requests).toEqual(['DELETE /v1/github-login']);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['logout', 'github', '--json']))).toEqual(SIGNED_OUT);
  });
});
