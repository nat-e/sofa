import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import type {WorkspaceConnectResponse} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type Answer, type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {runCli} from './cli.ts';
import type {SshTarget} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import type {Terminal} from './terminal.ts';

const TARGET: SshTarget = {host: 'sofa.example.ts.net', port: 2222, user: 'sofa'};
const CONNECTION: WorkspaceConnectResponse = {
  workspaceId: WORKSPACE.id,
  name: 'taxes',
  state: 'running',
  podIp: '10.42.0.17',
  sshPort: 2222,
  sshHostPublicKey:
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+',
};
const UNREACHABLE = refusal(503, 'Workspace taxes does not accept connections now');

let directory: string;
let api: FakeApi;
/** The answers to the next requests for the workspace. The last one repeats. */
let workspaces: Answer[];
let connection: Answer;
let wake: Answer;
let messages: string[];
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
  keys = [];
  terminal = {
    isInteractive: true,
    readInput: () => Promise.reject(new Error('Nothing to read')),
    confirm: () => Promise.reject(new Error('Nothing to confirm')),
    notify(message) {
      messages.push(message);
    },
    waitForEnter(message) {
      messages.push(message);
      const key = keys.shift();
      return key === undefined
        ? Promise.reject(new Error(`Unexpected prompt: ${message}`))
        : Promise.resolve(key);
    },
  };
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function connect({target = TARGET, useSsh = false, startTimeoutMs = 60_000} = {}): Promise<void> {
  return connectToWorkspace(
    {apiUrl: api.url, target, name: 'taxes', useSsh, pollMs: 10, startTimeoutMs},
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

  it.each(['/keys/id', '/my keys/id', `/it's/"a" $(id) \\n; #`])(
    'uses the key %s',
    async identityFile => {
      const target = {host: 'fd00::1', port: 22, user: 'nathan', identityFile};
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
    },
  );

  it.each([
    [false, 'Cannot start mosh. Install it, or use --ssh'],
    [true, 'Cannot start ssh. Install it'],
  ])('must be installed', async (useSsh, problem) => {
    vi.stubEnv('PATH', directory);
    keys = [true];

    await expect(connect({useSsh})).rejects.toThrow(problem);
    expect(messages).toEqual([`${problem}. Press Enter to close.`]);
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

  it('asks whether to wait longer than the time limit', async () => {
    workspaces = [inState('starting')];
    keys = [true, false];

    await expect(connect({startTimeoutMs: 30})).rejects.toThrow('taxes is still starting');
    const prompt = 'Workspace taxes is still starting. Press Enter to keep waiting, or q to close.';
    expect(messages.filter(message => message === prompt)).toHaveLength(2);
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

  it.each([404, 501])('says when the API answers a wake with %i', async status => {
    workspaces = [inState('asleep')];
    wake = refusal(status, 'Not found');
    keys = [false];

    await expect(connect()).rejects.toThrow('Workspace taxes is asleep, and this Sofa cannot wake');
    expect(messages).toHaveLength(2);
  });

  it.each([
    [inState('failed', 'No such image'), 'Workspace taxes failed: No such image'],
    [inState('archived'), 'Workspace taxes was removed'],
    [refusal(404, 'Not found'), 'Workspace taxes was removed'],
  ])('shows why it cannot run before it closes: %j', async (answer, problem) => {
    workspaces = [inState('starting'), answer];
    keys = [true];

    await expect(connect()).rejects.toThrow(problem);
    expect(messages.at(-1)).toBe(`${problem}. Press Enter to close.`);
  });

  it('offers to try again when the API does not answer', async () => {
    workspaces = [refusal(503, 'The database is unavailable'), inState('running')];
    keys = [true];

    await connect();

    expect(messages).toEqual([
      expect.stringMatching(
        /The database is unavailable\. Press Enter to reconnect, or q to close/,
      ),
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
    expect(messages).toEqual([
      'Disconnected from taxes. Press Enter to reconnect, or q to close.',
      'Disconnected from taxes. Press Enter to reconnect, or q to close.',
    ]);
  });

  it('offers to reconnect when the transport fails', async () => {
    fakeCommand(directory, 'ssh', 'exit 255');
    keys = [false];

    await connect({useSsh: true});

    expect(messages).toEqual(['Disconnected from taxes. Press Enter to reconnect, or q to close.']);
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

    expect(messages).toEqual(['Disconnected from taxes. Press Enter to reconnect, or q to close.']);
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

    expect(messages[0]).toBe('Workspace taxes fell asleep. Press Enter to wake, or q to close.');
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

      expect(messages).toEqual(['Workspace taxes was removed. Press Enter to close.']);
    },
  );

  it('fails when the workspace did', async () => {
    fakeCommand(directory, 'mosh', 'exit 0');
    connection = refusal(409, 'Workspace taxes is failed');
    workspaces = [inState('running'), inState('failed', 'Out of memory')];
    keys = [true];

    await expect(connect()).rejects.toThrow('Workspace taxes failed: Out of memory');
    expect(messages).toEqual(['Workspace taxes failed: Out of memory. Press Enter to close.']);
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
