import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  type Answer,
  CONNECTION,
  type FakeApi,
  refusal,
  startFakeApi,
  WORKSPACE,
} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {workspacesCache} from './cache.ts';
import {runCli} from './cli.ts';
import type {SshTarget} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import type {Terminal} from './terminal.ts';

const TARGET: SshTarget = {host: 'sofa.example.ts.net', port: 2222, user: 'sofa'};
const UNREACHABLE = refusal(503, 'Workspace taxes does not accept connections now');

let directory: string;
let api: FakeApi;
/** The answers to the next requests for the workspace. The last one repeats. */
let workspaces: Answer[];
let connection: Answer;
let wake: Answer;
let messages: string[];
/** The message of each prompt, and what Enter does there. */
let prompts: Array<[message: string, retryAction?: string]>;
/** Whether the user presses Enter, for each prompt. */
let keys: boolean[];
let terminal: Terminal;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-connect-'));
  vi.stubEnv('PATH', `${directory}${delimiter}/usr/bin${delimiter}/bin`);
  workspaces = [[200, WORKSPACE]];
  connection = [200, CONNECTION];
  wake = [200, WORKSPACE];
  api = await startFakeApi();
  api.answer = request => {
    if (request === 'GET /v1/workspaces/taxes/connect') {
      return connection;
    }
    if (request === 'POST /v1/workspaces/taxes/wake') {
      return wake;
    }
    const [next = refusal(404, 'Not found')] = workspaces;
    if (workspaces.length > 1) {
      workspaces.shift();
    }
    return next;
  };

  messages = [];
  prompts = [];
  keys = [];
  terminal = {
    isInteractive: true,
    canPrompt: true,
    readInput: () => Promise.reject(new Error('Nothing to read')),
    readSecret: () => Promise.reject(new Error('No secret to type')),
    promptLine: () => Promise.reject(new Error('Nothing to type')),
    confirm: () => Promise.reject(new Error('Nothing to confirm')),
    notify(message) {
      messages.push(message);
    },
    promptContinue(message, retryAction) {
      prompts.push(retryAction === undefined ? [message] : [message, retryAction]);
      const isEnter = keys.shift();
      return isEnter === undefined
        ? Promise.reject(new Error(`Unexpected prompt: ${message}`))
        : Promise.resolve(isEnter && retryAction !== undefined);
    },
  };
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function connect({
  target = TARGET,
  useSsh = false,
  opensBrowser = false,
  startTimeoutMs = 60_000,
} = {}): Promise<void> {
  return connectToWorkspace(
    {apiUrl: api.url, target, name: 'taxes', useSsh, opensBrowser, pollMs: 10, startTimeoutMs},
    terminal,
  );
}

function inState(state: string, failureReason: string | null = null): Answer {
  return [200, {...WORKSPACE, state, failureReason}];
}

function wakeRequests(): string[] {
  return api.requests.filter(request => request.startsWith('POST'));
}

/** Returns the words of a command, split like mosh does. */
function shellwords(command: string): string[] {
  const script = 'use Text::ParseWords; print join("\\0", shellwords($ARGV[0]))';
  return execFileSync('perl', ['-e', script, '--', command], {encoding: 'utf8'}).split('\0');
}

describe('the transport', () => {
  const options = [
    ...['-p', '2222', '-o', 'StrictHostKeyChecking=accept-new'],
    ...['-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes'],
  ];
  const attach = ['--', 'sofa@sofa.example.ts.net', 'attach', 'taxes'];

  it('is mosh', async () => {
    const moshCalls = fakeCommand(directory, 'mosh');

    await connect();

    const ssh = `--ssh=ssh ${options.join(' ')}`;
    expect(moshCalls()).toEqual([['-4', '--port=60000:61000', ssh, ...attach]]);
    expect(messages).toEqual([]);
  });

  it('is ssh with --ssh', async () => {
    const sshCalls = fakeCommand(directory, 'ssh');

    await connect({useSsh: true});

    expect(sshCalls()).toEqual([['-4', '-tt', ...options, ...attach]]);
  });

  it.each([
    ['fd00::1', '-6'],
    ['100.64.0.1', '-4'],
    ['sofa.example.ts.net', '-4'],
  ])('connects to %s with %s', async (host, family) => {
    const target: SshTarget = {...TARGET, host};
    const sshCalls = fakeCommand(directory, 'ssh');
    const moshCalls = fakeCommand(directory, 'mosh');

    await connect({target, useSsh: true});
    await connect({target});

    expect(sshCalls()[0]?.[0]).toBe(family);
    expect(moshCalls()[0]?.[0]).toBe(family);
  });

  it.each([
    '/keys/id',
    '/my keys/id',
    `/it's/"a" $(id) \\n; #`,
    "/a\\'b",
    '/a\\"b',
    '/a\\\\b',
    '/ends with\\',
  ])('uses the key %s', async identityFile => {
    const target: SshTarget = {host: 'fd00::1', port: 22, user: 'nathan', identityFile};
    const sshCalls = fakeCommand(directory, 'ssh');
    const moshCalls = fakeCommand(directory, 'mosh');

    await connect({target, useSsh: true});
    await connect({target});

    const [ssh = []] = sshCalls();
    expect(ssh.slice(ssh.indexOf('-i'))).toEqual([
      ...['-i', identityFile, '--', 'nathan@fd00::1', 'attach', 'taxes'],
    ]);
    const option = moshCalls()[0]?.find(word => word.startsWith('--ssh=')) ?? '';
    expect(shellwords(option.slice('--ssh='.length))).toEqual([
      ...['ssh', '-p', '22', ...options.slice(2), '-i', identityFile],
    ]);
  });

  it.each([
    [false, 'Cannot start mosh. Install it, or use --ssh'],
    [true, 'Cannot start ssh. Install it'],
  ])('must be installed', async (useSsh, problem) => {
    vi.stubEnv('PATH', directory);
    keys = [true];

    await expect(connect({useSsh})).rejects.toThrow(problem);
    expect(prompts).toEqual([[problem]]);
  });
});

describe('before it connects', () => {
  beforeEach(() => {
    fakeCommand(directory, 'mosh');
  });

  it('waits until the workspace runs', async () => {
    workspaces = [
      inState('queued'),
      inState('queued'),
      inState('starting'),
      inState('starting'),
      inState('running'),
    ];

    await connect();

    expect(messages).toEqual(['Waiting for taxes (queued)...', 'Waiting for taxes (starting)...']);
    expect(wakeRequests()).toEqual([]);
  });

  it('opens the page of the login that the workspace waits for, once, also after a wake', async () => {
    const waiting: Answer = [200, {...WORKSPACE, state: 'queued', waitsForLogin: true}];
    workspaces = [inState('asleep'), waiting, waiting, inState('starting'), inState('running')];
    const browserCalls = fakeCommand(
      directory,
      process.platform === 'darwin' ? 'open' : 'xdg-open',
    );
    const loginUrl = 'https://sofa.example/login/metorial/life';
    const login = {service: 'metorial', project: 'life', account: null, status: 'needs_login'};
    const answerAboutWorkspace = api.answer;
    api.answer = request => {
      if (request === 'GET /v1/settings') {
        return [200, {user: WORKSPACE.user, settings: {}}];
      }
      return request === 'GET /v1/logins'
        ? [200, {logins: [{...login, loginUrl}]}]
        : answerAboutWorkspace(request);
    };

    await connect({opensBrowser: true});

    expect(messages).toEqual([
      'Waiting for taxes (asleep)...',
      'Waiting for taxes (queued (sign in to Metorial))...',
      expect.stringContaining(loginUrl),
      'Waiting for taxes (starting)...',
    ]);
    await expect.poll(browserCalls, {timeout: 4_000}).toEqual([[loginUrl]]);
  });

  it('asks whether to wait longer than the time limit', async () => {
    workspaces = [inState('starting')];
    keys = [true, false];

    await expect(connect({startTimeoutMs: 30})).rejects.toThrow('taxes is still starting');
    const prompt = ['Workspace taxes is still starting', 'keep waiting'];
    expect(prompts).toEqual([prompt, prompt]);
  });

  it('wakes the workspace once', async () => {
    workspaces = [
      inState('sleeping'),
      inState('sleeping'),
      inState('queued'),
      inState('starting'),
      inState('running'),
    ];

    await connect();

    expect(wakeRequests()).toEqual(['POST /v1/workspaces/taxes/wake']);
  });

  it('wakes the workspace again if it falls asleep after all', async () => {
    workspaces = [inState('sleeping'), inState('asleep'), inState('queued'), inState('running')];

    await connect();

    expect(wakeRequests()).toHaveLength(2);
  });

  it('updates the cache once the workspace runs', async () => {
    api.answer = request => {
      if (request === 'GET /v1/workspaces') {
        return [200, {workspaces: [{...WORKSPACE, state: 'asleep'}]}];
      }
      return request.endsWith('/connect') ? connection : [200, WORKSPACE];
    };
    await workspacesCache.fetch(api.url);

    await connect();

    const {workspaces: cached} = (await workspacesCache.read(api.url)) ?? {};
    expect(cached?.map(({state}) => state)).toEqual(['running']);
  });

  it.each(['asleep', 'sleeping'])(
    'waits for a key when the workspace is %s and its project is paused',
    async state => {
      workspaces = [inState(state)];
      wake = refusal(409, 'Project life is paused');
      keys = [true, false];

      await expect(connect()).rejects.toThrow('Project life is paused');

      const prompt = [expect.stringContaining('Project life is paused'), 'reconnect'];
      expect(prompts).toEqual([prompt, prompt]);
      expect(wakeRequests()).toHaveLength(2);
    },
  );

  it.each([
    [
      inState('failed', 'No such image'),
      'Workspace taxes failed: No such image\nStart it again with "sofa retry taxes", or remove it with "sofa rm taxes"',
    ],
    [inState('archived'), 'Workspace taxes was removed'],
    [refusal(404, 'Not found'), 'Workspace taxes was removed'],
  ])('shows why it cannot run before it closes: %j', async (answer, problem) => {
    workspaces = [inState('starting'), answer];
    keys = [true];

    await expect(connect()).rejects.toThrow(problem);
    expect(prompts).toEqual([[problem]]);
  });

  it('offers to try again when the API does not answer', async () => {
    workspaces = [refusal(503, 'The database is unavailable'), inState('running')];
    keys = [true];

    await connect();

    expect(prompts).toEqual([
      [expect.stringContaining('The database is unavailable'), 'reconnect'],
    ]);
  });
});

describe('when the connection ends', () => {
  it('closes after the user detaches', async () => {
    fakeCommand(directory, 'mosh', 'exit 0');

    await connect();

    expect(api.requests).toEqual(['GET /v1/workspaces/taxes', 'GET /v1/workspaces/taxes/connect']);
    expect(messages).toEqual([]);
  });

  it('offers to reconnect after a crash, which mosh does not report', async () => {
    const moshCalls = fakeCommand(directory, 'mosh', 'exit 0');
    connection = UNREACHABLE;
    keys = [true, false];

    await connect();

    expect(moshCalls()).toHaveLength(2);
    expect(prompts).toEqual([
      ['Disconnected from taxes', 'reconnect'],
      ['Disconnected from taxes', 'reconnect'],
    ]);
  });

  it('offers to reconnect when the transport fails', async () => {
    fakeCommand(directory, 'ssh', 'exit 255');
    keys = [false];

    await connect({useSsh: true});

    expect(prompts).toEqual([['Disconnected from taxes', 'reconnect']]);
  });

  it('offers to reconnect when the network is gone', async () => {
    fakeCommand(directory, 'mosh', 'exit 0');
    api.answer = request => {
      if (request === 'GET /v1/workspaces/taxes/connect') {
        api.close();
      }
      return [200, WORKSPACE];
    };
    keys = [false];

    await connect();

    expect(prompts).toEqual([['Disconnected from taxes', 'reconnect']]);
  });

  it('offers to wake a workspace that fell asleep', async () => {
    const moshCalls = fakeCommand(directory, 'mosh', 'exit 0');
    connection = refusal(409, 'Workspace taxes is asleep');
    workspaces = [
      inState('running'),
      inState('asleep'),
      inState('asleep'),
      inState('running'),
      inState('running'),
    ];
    keys = [true, false];

    await connect();

    expect(prompts[0]).toEqual(['Workspace taxes fell asleep', 'wake']);
    expect(wakeRequests()).toHaveLength(1);
    expect(moshCalls()).toHaveLength(2);
  });

  it.each([[inState('archived')], [refusal(404, 'Not found')]])(
    'closes when the workspace was removed: %j',
    async answer => {
      fakeCommand(directory, 'mosh', 'exit 0');
      connection = refusal(409, 'Workspace taxes is archived');
      workspaces = [inState('running'), answer];
      keys = [true];

      await connect();

      expect(prompts).toEqual([['Workspace taxes was removed']]);
    },
  );

  it('fails when the workspace did', async () => {
    fakeCommand(directory, 'mosh', 'exit 0');
    connection = refusal(409, 'Workspace taxes is failed');
    workspaces = [inState('running'), inState('failed', 'Out of memory')];
    keys = [true];

    await expect(connect()).rejects.toThrow('Workspace taxes failed: Out of memory');
    expect(prompts).toEqual([
      [
        'Workspace taxes failed: Out of memory\nStart it again with "sofa retry taxes", or remove it with "sofa rm taxes"',
      ],
    ]);
  });
});

it('runs as sofa _connect, with the settings', async () => {
  const sshCalls = fakeCommand(directory, 'ssh');
  vi.stubEnv('XDG_CONFIG_HOME', directory);
  vi.stubEnv('SOFA_API_URL', api.url);
  vi.stubEnv('SOFA_SSH_HOST', '127.0.0.1');
  vi.stubEnv('SOFA_SSH_PORT', '2022');

  expect(await runCli(['_connect', '--ssh', 'taxes'], terminal)).toBe('');

  expect(sshCalls()[0]).toContain('sofa@127.0.0.1');
  expect(sshCalls()[0]).toContain('2022');
});
