import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {text} from 'node:stream/consumers';
import {promisify} from 'node:util';
import type {Workspace} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {fakeCommand} from '../test/fake-command.ts';
import {FIX, TERMINAL} from '../test/fixtures.ts';
import {workspacesCache} from './cache.ts';
import {runCli} from './cli.ts';
import {cacheDir} from './config.ts';
import {spawnSelf} from './self-spawn.ts';

const TAXES: Workspace = {
  ...FIX,
  id: '0197f3a0-0000-7000-8000-000000000001',
  name: 'taxes',
  project: 'life',
  agentState: 'waiting',
  waitingFor: 'Which\tyear?\r\nThis one?',
  branches: [],
};

let server: Server;
let apiUrl: string;
let requests: Array<{method?: string; url?: string; body: string}>;
let answer: {status: number; body: unknown};
/** The answers of some requests, such as `GET /v1/workspaces`, instead of `answer`. */
let routes: {[route: string]: typeof answer};
/** Runs before the server answers. */
let beforeAnswer: () => Promise<void>;

beforeEach(async () => {
  requests = [];
  routes = {};
  beforeAnswer = () => Promise.resolve();
  server = createServer(async (request, response) => {
    const {method, url} = request;
    requests.push({method, url, body: await text(request)});
    await beforeAnswer();
    const {status, body} = routes[`${method} ${url}`] ?? answer;
    response.writeHead(status).end(JSON.stringify(body));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  apiUrl = `http://localhost:${port}`;
  vi.stubEnv('SOFA_API_URL', apiUrl);
});

afterEach(() => {
  vi.unstubAllEnvs();
  server.close();
});

/** Makes `sofa ls` cache these workspaces. */
async function warmCache(...workspaces: Workspace[]): Promise<void> {
  routes['GET /v1/workspaces'] = {status: 200, body: {workspaces}};
  await runCli(['ls']);
  requests = [];
}

async function cachedStates(): Promise<Array<[string, string]> | undefined> {
  const cached = await workspacesCache.read(apiUrl);
  return cached?.workspaces.map(({name, state}) => [name, state]);
}

/** Runs the CLI in its own process, and returns what it prints. */
async function runProcess(...args: string[]): Promise<string> {
  const version = `data:text/javascript,globalThis.SOFA_CLI_VERSION='0.9.0'`;
  const main = join(import.meta.dirname, 'main.ts');
  const {stdout} = await promisify(execFile)(process.execPath, [
    ...['--import', version, main],
    ...args,
  ]);
  return stdout;
}

describe('sofa new', () => {
  beforeEach(() => {
    answer = {status: 201, body: {...FIX, state: 'queued'}};
  });

  it('creates a workspace with the name of the argument', async () => {
    const output = await runCli(['new', 'watch_club', 'fix-login']);

    expect(output).toMatchInlineSnapshot(`
      "Created workspace fix-login
      State:    queued
      Project:  watch_club
      Branch:   sofa/fix-login (watch_club)
      Branch:   main (docs)"
    `);
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces',
        body: JSON.stringify({project: 'watch_club', name: 'fix-login'}),
      },
    ]);
  });

  it.each([
    [[], {}],
    [['--name', 'login'], {name: 'login'}],
    [['--', '2fa'], {name: '2fa'}],
  ])('sends the arguments %j', async (args, body) => {
    await runCli(['new', 'watch_club', ...args]);

    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({project: 'watch_club', ...body});
  });

  it.each([
    [['Fix', 'the', 'login'], /^Too many arguments: the login/],
    [['Fix the login'], /^Invalid workspace name: Must be 1 to 30 lowercase/],
    [['sofa_tmux'], /^Invalid workspace name/],
    [['--name', ''], /^Invalid workspace name/],
    [
      ['login', '--name', 'login'],
      /^Give the workspace's name as an argument or with --name, not both/,
    ],
  ])('refuses the arguments %j', async (args, message) => {
    await expect(runCli(['new', 'watch_club', ...args])).rejects.toThrow(message);

    expect(requests).toEqual([]);
  });

  it('prints JSON with --json', async () => {
    const output = await runCli(['new', 'watch_club', '--json']);

    expect(JSON.parse(output)).toEqual(answer.body);
  });

  it('adds the workspace to the cache', async () => {
    await warmCache(TAXES);

    await runCli(['new', 'watch_club']);

    expect(await cachedStates()).toEqual([
      ['fix-login', 'queued'],
      ['taxes', 'running'],
    ]);
  });

  it('prints why the API refuses', async () => {
    answer = {
      status: 409,
      body: {error: {code: 'PROJECT_PAUSED', message: 'Project life is paused'}},
    };

    await expect(runCli(['new', 'life'])).rejects.toThrow('Project life is paused');
  });
});

describe('sofa ls', () => {
  beforeEach(() => {
    answer = {status: 200, body: {workspaces: [FIX, TAXES]}};
  });

  it('prints a table', async () => {
    expect(await runCli(['ls'])).toMatchInlineSnapshot(`
      "NAME       PROJECT     STATE    AGENT    BRANCH
      fix-login  watch_club  running  working  sofa/fix-login
      taxes      life        running  waiting  -"
    `);
    expect(requests).toEqual([{method: 'GET', url: '/v1/workspaces', body: ''}]);
  });

  it('adds the reasons of failures to the table, but not to --tsv', async () => {
    const failed: Workspace = {
      ...TAXES,
      state: 'failed',
      agentState: 'idle',
      waitingFor: null,
      failureReason: 'Pod evicted:\n\u001b[31mlow on memory',
    };
    answer = {status: 200, body: {workspaces: [FIX, failed]}};

    expect(await runCli(['ls'])).toMatchInlineSnapshot(`
      "NAME       PROJECT     STATE    AGENT    BRANCH          REASON
      fix-login  watch_club  running  working  sofa/fix-login  -
      taxes      life        failed   idle     -               Pod evicted: low on memory"
    `);
    const lines = (await runCli(['ls', '--tsv'])).split('\n').map(line => line.split('\t'));
    expect(lines).toEqual([
      ['taxes', 'life', 'failed', 'idle', '', ''],
      ['fix-login', 'watch_club', 'running', 'working', '', 'sofa/fix-login'],
    ]);
    expect(JSON.parse(await runCli(['ls', '--json']))).toEqual(answer.body);
  });

  it('asks for the removed workspaces with --all', async () => {
    await runCli(['ls', '--all']);

    expect(requests[0]?.url).toBe('/v1/workspaces?includeArchived=true');
  });

  it('says when there are none', async () => {
    answer = {status: 200, body: {workspaces: []}};

    expect(await runCli(['ls'])).toBe('No workspaces.');
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['ls', '--json']))).toEqual(answer.body);
  });

  it('prints one line for each workspace with --tsv, whatever its question has', async () => {
    const output = await runCli(['ls', '--tsv', '--live']);

    expect(output.split('\n').map(line => line.split('\t'))).toEqual([
      ['taxes', 'life', 'running', 'waiting', 'Which year? This one?', ''],
      ['fix-login', 'watch_club', 'running', 'working', '', 'sofa/fix-login'],
    ]);
  });

  it.each([
    ['\u001b]52;c;cHduZWQ=\u0007Deploy?', 'Deploy?'],
    ['\u001b[31mDeploy?\u001b[0m', 'Deploy?'],
    ['\u009b31mDeploy?\b\b', 'Deploy? '],
  ])(
    'takes the escape sequences out of the question %j with --tsv',
    async (waitingFor, cleaned) => {
      answer = {status: 200, body: {workspaces: [{...TAXES, waitingFor}]}};

      const output = await runCli(['ls', '--tsv', '--live']);

      expect(output.split('\t')[4]).toBe(cleaned);
    },
  );

  it('sorts by urgency with --tsv, then by last activity', async () => {
    /** Returns two workspaces with these fields, the least recently active first. */
    function pair(name: string, fields: Partial<Workspace>): Workspace[] {
      return [
        {...FIX, ...fields, name: `${name}-old`, lastActiveAt: '2026-12-25T10:00:00Z'},
        {...FIX, ...fields, name: `${name}-new`, lastActiveAt: '2026-12-25T10:00:00.500Z'},
      ];
    }
    const workspaces: Workspace[] = [
      ...pair('archived', {state: 'archived'}),
      // The agent of a workspace that does not run no longer waits
      ...pair('asleep', {state: 'asleep', agentState: 'waiting'}),
      ...pair('sleeping', {state: 'sleeping', agentState: 'done'}),
      ...pair('queued', {state: 'queued'}),
      ...pair('starting', {state: 'starting'}),
      ...pair('idle', {agentState: 'idle'}),
      ...pair('background', {agentState: 'background'}),
      ...pair('working', {agentState: 'working'}),
      ...pair('done', {agentState: 'done'}),
      {...FIX, name: 'error', agentState: 'error', lastActiveAt: '2026-12-25T10:00:01Z'},
      {...FIX, name: 'failed', state: 'failed', lastActiveAt: '2026-12-25T10:00:03Z'},
      {...FIX, name: 'waiting', agentState: 'waiting', lastActiveAt: '2026-12-25T10:00:02Z'},
    ];
    answer = {status: 200, body: {workspaces}};

    const output = await runCli(['ls', '--tsv', '--all']);

    const pairs = [
      ...['done', 'working', 'background', 'idle'],
      ...['starting', 'queued', 'sleeping', 'asleep', 'archived'],
    ];
    expect(output.split('\n').map(line => line.split('\t')[0])).toEqual([
      ...['failed', 'waiting', 'error'],
      ...pairs.flatMap(name => [`${name}-new`, `${name}-old`]),
    ]);
  });

  it('prints the cached workspaces with --tsv, and refreshes them in the background', async () => {
    await warmCache(FIX);
    // Offline
    answer = {status: 503, body: {}};

    expect(await runCli(['ls', '--tsv'])).toMatch(/^fix-login\t/);

    expect(requests).toEqual([]);
    expect(spawnSelf).toHaveBeenCalledExactlyOnceWith([
      '_refresh-cache',
      'workspaces',
      expect.stringMatching(/^[0-9a-f]{12}$/),
      expect.any(String),
    ]);
  });

  it('prints nothing with --tsv until the cache has workspaces', async () => {
    expect(await runCli(['ls', '--tsv'])).toBe('');
    expect(requests).toEqual([]);

    const [args = []] = vi.mocked(spawnSelf).mock.calls[0] ?? [];
    expect(await runCli([...args])).toBe('');

    expect((await runCli(['ls', '--tsv'])).split('\n')).toHaveLength(2);
  });

  it.each([
    ['--live', '/v1/workspaces', ['taxes']],
    ['--all', '/v1/workspaces?includeArchived=true', ['fix-login']],
  ])('asks the API with --tsv %s', async (option, url, cachedNames) => {
    await warmCache(FIX);
    routes[`GET ${url}`] = {status: 200, body: {workspaces: [TAXES]}};

    expect(await runCli(['ls', '--tsv', option])).toMatch(/^taxes\t/);

    expect(requests.map(request => request.url)).toEqual([url]);
    // The removed workspaces never enter the cache
    expect((await cachedStates())?.map(([name]) => name)).toEqual(cachedNames);
  });

  it('writes nothing to stdout with --tsv when there are none', async () => {
    answer = {status: 200, body: {workspaces: []}};

    expect(await runProcess('ls', '--tsv', '--live')).toBe('');
  });

  it('does not wait for the process that refreshes the cache', async () => {
    await warmCache(FIX);
    routes = {};
    answer = {status: 200, body: {workspaces: [TAXES]}};
    const {promise: stalled, resolve: unstall} = Promise.withResolvers<void>();
    onTestFinished(() => {
      unstall();
    });
    beforeAnswer = () => stalled;

    // Ends once every process that shares its stdout has closed it
    expect(await runProcess('ls', '--tsv')).toMatch(/^fix-login\t/);

    // The refresh still waits for the API
    await expect.poll(() => requests, {timeout: 4_000}).toHaveLength(1);
    expect(await cachedStates()).toEqual([['fix-login', 'running']]);
    unstall();
    // It releases its lock last, so it no longer writes when the cache is deleted
    await expect
      .poll(() => readdir(cacheDir(), {recursive: true}), {timeout: 4_000})
      .not.toContainEqual(expect.stringMatching(/workspaces\.lock$/));
    expect(await cachedStates()).toEqual([['taxes', 'running']]);
    expect(spawnSelf).not.toHaveBeenCalled();
  });
});

describe('sofa sleep', () => {
  const sleepRoute = 'POST /v1/workspaces/fix-login/sleep';

  beforeEach(() => {
    answer = {status: 500, body: {}};
    routes[sleepRoute] = {status: 200, body: {...FIX, state: 'sleeping'}};
  });

  /** Returns the requests the server got, such as `GET /v1/workspaces`. */
  function requestedRoutes(): string[] {
    return requests.map(({method, url}) => `${method} ${url}`);
  }

  it('puts the workspace to sleep, in the cache too', async () => {
    await warmCache(TAXES, FIX);

    expect(await runCli(['sleep', 'fix-login'])).toBe('Sleeping workspace fix-login');

    expect(requestedRoutes()).toEqual([sleepRoute]);
    expect(await cachedStates()).toEqual([
      ['taxes', 'running'],
      ['fix-login', 'sleeping'],
    ]);
  });

  it('says when the workspace is already asleep', async () => {
    await warmCache(FIX);
    routes[sleepRoute] = {status: 200, body: {...FIX, state: 'asleep'}};

    expect(await runCli(['sleep', 'fix-login'])).toBe('Workspace fix-login is already asleep');
    expect(await cachedStates()).toEqual([['fix-login', 'asleep']]);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['sleep', 'fix-login', '--json']))).toEqual({
      ...FIX,
      state: 'sleeping',
    });
  });

  it('leaves the cache as it was when the API refuses', async () => {
    await warmCache(FIX);
    routes[sleepRoute] = {status: 409, body: {error: {code: 'BUSY', message: 'Not now'}}};

    await expect(runCli(['sleep', 'fix-login'])).rejects.toThrow('Not now');

    expect(requestedRoutes()).toEqual([sleepRoute]);
    expect(await cachedStates()).toEqual([['fix-login', 'running']]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    await expect(runCli(['sleep', '../a?b'])).rejects.toThrow('HTTP 500');
    expect(requestedRoutes()).toEqual(['POST /v1/workspaces/..%2Fa%3Fb/sleep']);

    await expect(runCli(['sleep', '..'])).rejects.toThrow('Invalid name');
    await expect(runCli(['sleep', '.'])).rejects.toThrow('Invalid name');
  });
});

describe('sofa wake', () => {
  beforeEach(() => {
    answer = {status: 200, body: {...FIX, state: 'queued'}};
  });

  it.each([
    ['queued', 'Waking workspace fix-login (state: queued)'],
    ['sleeping', 'Waking workspace fix-login (state: sleeping)'],
    ['running', 'Workspace fix-login is already running'],
  ])('wakes a workspace that is then %s, in the cache too', async (state, output) => {
    await warmCache({...FIX, state: 'asleep'});
    answer = {status: 200, body: {...FIX, state}};

    expect(await runCli(['wake', 'fix-login'])).toBe(output);
    expect(requests).toEqual([{method: 'POST', url: '/v1/workspaces/fix-login/wake', body: ''}]);
    expect(await cachedStates()).toEqual([['fix-login', state]]);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['wake', 'fix-login', '--json']))).toEqual(answer.body);
  });

  it('prints why the API refuses, and leaves the cache as it was', async () => {
    await warmCache({...FIX, state: 'asleep'});
    answer = {
      status: 409,
      body: {error: {code: 'PROJECT_PAUSED', message: 'Project life is paused'}},
    };

    await expect(runCli(['wake', 'fix-login'])).rejects.toThrow('Project life is paused');
    expect(await cachedStates()).toEqual([['fix-login', 'asleep']]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    await runCli(['wake', '../a?b']);
    expect(requests[0]?.url).toBe('/v1/workspaces/..%2Fa%3Fb/wake');

    await expect(runCli(['wake', '..'])).rejects.toThrow('Invalid name');
  });

  it.each([[[]], [['fix-login', 'taxes']], [['fix-login', '--all']]])(
    'refuses the arguments %j',
    async args => {
      await expect(runCli(['wake', ...args])).rejects.toThrow('See sofa --help');
      expect(requests).toEqual([]);
    },
  );
});

describe('sofa restart', () => {
  beforeEach(() => {
    answer = {status: 200, body: {...FIX, state: 'sleeping'}};
  });

  it.each([
    ['sleeping', 'Restarting workspace fix-login (state: sleeping)'],
    ['queued', 'Workspace fix-login gets the change when it starts (state: queued)'],
  ])('restarts a workspace that is then %s, in the cache too', async (state, output) => {
    await warmCache(FIX);
    answer = {status: 200, body: {...FIX, state}};

    expect(await runCli(['restart', 'fix-login'])).toBe(output);
    expect(requests).toEqual([{method: 'POST', url: '/v1/workspaces/fix-login/restart', body: ''}]);
    expect(await cachedStates()).toEqual([['fix-login', state]]);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['restart', 'fix-login', '--json']))).toEqual(answer.body);
  });

  it('prints why the API refuses, and leaves the cache as it was', async () => {
    await warmCache(FIX);
    const message = 'Workspace fix-login is failed, so it cannot restart';
    answer = {status: 409, body: {error: {code: 'WORKSPACE_NOT_RESTARTABLE', message}}};

    await expect(runCli(['restart', 'fix-login'])).rejects.toThrow(message);
    expect(await cachedStates()).toEqual([['fix-login', 'running']]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    await runCli(['restart', '../a?b']);
    expect(requests[0]?.url).toBe('/v1/workspaces/..%2Fa%3Fb/restart');

    await expect(runCli(['restart', '..'])).rejects.toThrow('Invalid name');
  });

  it.each([[[]], [['fix-login', 'taxes']], [['fix-login', '--all']]])(
    'refuses the arguments %j',
    async args => {
      await expect(runCli(['restart', ...args])).rejects.toThrow('See sofa --help');
      expect(requests).toEqual([]);
    },
  );
});

describe('sofa retry', () => {
  beforeEach(() => {
    answer = {status: 200, body: {...FIX, state: 'queued'}};
  });

  it('retries the workspace, in the cache too', async () => {
    await warmCache({...FIX, state: 'failed'});
    answer = {status: 200, body: {...FIX, state: 'queued'}};

    expect(await runCli(['retry', 'fix-login'])).toBe(
      'Retrying workspace fix-login (state: queued)',
    );
    expect(requests).toEqual([{method: 'POST', url: '/v1/workspaces/fix-login/retry', body: ''}]);
    expect(await cachedStates()).toEqual([['fix-login', 'queued']]);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['retry', 'fix-login', '--json']))).toEqual(answer.body);
  });

  it('encodes the name', async () => {
    await runCli(['retry', '../a?b']);

    expect(requests[0]?.url).toBe('/v1/workspaces/..%2Fa%3Fb/retry');
  });

  it('prints why the API refuses', async () => {
    const message = 'Workspace fix-login has not failed';
    answer = {status: 409, body: {error: {code: 'WORKSPACE_NOT_FAILED', message}}};

    await expect(runCli(['retry', 'fix-login'])).rejects.toThrow(message);
  });

  it.each([[[]], [['fix-login', 'taxes']], [['fix-login', '--all']]])(
    'refuses the arguments %j',
    async args => {
      await expect(runCli(['retry', ...args])).rejects.toThrow('See sofa --help');
      expect(requests).toEqual([]);
    },
  );
});

describe('sofa rm', () => {
  beforeEach(() => {
    answer = {status: 200, body: {...FIX, state: 'archived'}};
  });

  it('removes the workspace', async () => {
    expect(await runCli(['rm', 'fix-login'])).toBe('Removed workspace fix-login');
    expect(requests).toEqual([{method: 'DELETE', url: '/v1/workspaces/fix-login', body: ''}]);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await runCli(['rm', 'fix-login', '--json']))).toEqual(answer.body);
  });

  it('takes the workspace out of the cache by its ID, whatever the user typed', async () => {
    await warmCache(FIX, TAXES);

    await runCli(['rm', FIX.id]);

    expect(await cachedStates()).toEqual([['taxes', 'running']]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    await runCli(['rm', '../projects/life?a#b']);
    expect(requests[0]?.url).toBe('/v1/workspaces/..%2Fprojects%2Flife%3Fa%23b');

    await expect(runCli(['rm', '..'])).rejects.toThrow('Invalid name');
  });
});

describe('a launch that waits for a login', () => {
  const waiting: Workspace = {...TAXES, state: 'queued', agentState: 'idle', waitsForLogin: true};
  const loginUrl = 'https://sofa.example/login/metorial/life';
  const commands = [
    ['new', 'life'],
    ['wake', 'taxes'],
    ['restart', 'taxes'],
    ['retry', 'taxes'],
    ['schedules', 'run', '0197f3a0-0000-7000-8000-000000000002'],
  ];
  let browserCalls: () => string[][];

  beforeEach(() => {
    const directory = mkdtempSync(join(tmpdir(), 'sofa-launch-'));
    onTestFinished(() => {
      // The browser can still write its call there
      rmSync(directory, {recursive: true, maxRetries: 5});
    });
    vi.stubEnv('PATH', `${directory}${delimiter}${process.env.PATH}`);
    browserCalls = fakeCommand(directory, process.platform === 'darwin' ? 'open' : 'xdg-open');
    answer = {status: 200, body: waiting};
    const login = {service: 'metorial', project: 'life', account: null, status: 'not_configured'};
    const logins = [{...login, loginUrl}];
    routes['GET /v1/logins'] = {status: 200, body: {user: waiting.user, logins}};
  });

  it.each(commands)('opens the page for it with sofa %s', async (...args) => {
    const output = await runCli(args);

    expect(output).toContain('queued (sign in to Metorial)');
    expect(output).toContain('Workspace taxes only starts once you have signed in to Metorial.');
    expect(output.endsWith(`\n\n${loginUrl}`)).toBe(true);
    await expect.poll(browserCalls, {timeout: 4_000}).toEqual([[loginUrl]]);
  });

  it.each(commands)('only prints its address with sofa %s --no-browser', async (...args) => {
    expect(await runCli([...args, '--no-browser'])).toContain(loginUrl);
    expect(browserCalls()).toEqual([]);
  });

  it.each(commands)('only prints JSON with sofa %s --json', async (...args) => {
    const messages: string[] = [];
    const notify = (message: string) => {
      messages.push(message);
    };

    const output = await runCli([...args, '--json'], {...TERMINAL, notify});

    expect(JSON.parse(output)).toEqual(waiting);
    expect(messages).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(browserCalls()).toEqual([]);
  });

  it('says whose login it is if it is that of another user', async () => {
    const grace = {login: 'grace@example.com', name: 'Grace\u001b[2J'};
    answer = {status: 200, body: {...waiting, user: grace}};

    expect(await runCli(['wake', 'taxes'])).toBe(
      [
        'Waking workspace taxes (state: queued (sign in to Metorial))',
        '',
        'Workspace taxes only starts once Grace has signed in to Metorial, with "sofa login metorial life".',
      ].join('\n'),
    );
    expect(browserCalls()).toEqual([]);
  });

  it('succeeds even if the API does not say where to sign in', async () => {
    routes['GET /v1/logins'] = {status: 503, body: {}};

    const output = await runCli(['new', 'life']);

    expect(output).toContain('Created workspace taxes');
    expect(output).toContain('with "sofa login metorial life"');
  });

  it('is in sofa ls, but not in --tsv', async () => {
    answer = {status: 200, body: {workspaces: [waiting]}};

    expect(await runCli(['ls'])).toContain('  queued (sign in to Metorial)  ');
    expect((await runCli(['ls', '--tsv'])).split('\t')[2]).toBe('queued');
  });
});
