import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {CONNECTION, type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';
import type {Terminal} from './terminal.ts';

const TERMINAL: Terminal = {
  isInteractive: true,
  readInput: () => Promise.reject(new Error('Nothing to read')),
  confirm: () => Promise.reject(new Error('Nothing to confirm')),
  notify: () => undefined,
  promptContinue: () => Promise.reject(new Error('Nothing to wait for')),
};

let directory: string;
let api: FakeApi;
let tmuxCalls: () => string[][];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-attach-'));
  api = await startFakeApi();
  api.answer = () => [200, WORKSPACE];
  vi.stubEnv('PATH', `${directory}${delimiter}/usr/bin${delimiter}/bin`);
  vi.stubEnv('SOFA_API_URL', api.url);
  vi.stubEnv('XDG_CONFIG_HOME', directory);
  vi.stubEnv('TMUX', '');

  // Knows the sessions in a file, and adds the new ones
  const sessions = join(directory, 'sessions');
  writeFileSync(sessions, '');
  tmuxCalls = fakeCommand(
    directory,
    'tmux',
    `case $1 in
      has-session) grep -qxF -- "$3" '${sessions}';;
      new-session) echo "=$4" >> '${sessions}';;
    esac`,
  );
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function attach(...args: string[]): Promise<string> {
  return runCli(['attach', ...args], TERMINAL);
}

/** Returns the calls of tmux that do more than look for a session. */
function tmuxActions(): string[][] {
  return tmuxCalls().filter(([command]) => command !== '-V' && command !== 'has-session');
}

describe('sofa attach', () => {
  it.each([
    [[], '☁ taxes'],
    [['--ssh'], '☁ taxes (ssh)'],
  ])('opens a session that passes on its keys, with %j', async (options, session) => {
    expect(await attach('taxes', ...options)).toBe('');

    const target = `=${session}:`;
    expect(tmuxActions()).toEqual([
      [
        ...['new-session', '-d', '-s', session],
        ...['-e', `XDG_CONFIG_HOME=${directory}`, '-e', `SOFA_API_URL=${api.url}`],
        ...['--', process.execPath, ...process.execArgv, process.argv[1]],
        ...['_connect', ...options, 'taxes'],
        ...[';', 'set-option', '-t', target, 'status', 'off'],
        ...[';', 'set-option', '-t', target, 'prefix', 'None'],
        ...[';', 'set-option', '-t', target, 'key-table', 'sofa-remote'],
        ...[';', 'set-option', '-t', target, 'mouse', 'off'],
      ],
      ['attach-session', '-t', `=${session}`],
    ]);
    expect(api.requests).toEqual(['GET /v1/workspaces/taxes']);
  });

  it('escapes the words that tmux would end a command after', async () => {
    vi.stubEnv('SOFA_SSH_IDENTITY_FILE', '/keys/a;b;');
    const argv = process.argv;
    process.argv = ['node', '/sofa;', 'attach'];
    try {
      await attach('taxes');
    } finally {
      process.argv = argv;
    }

    const [created = []] = tmuxActions();
    expect(created).toContain('SOFA_SSH_IDENTITY_FILE=/keys/a;b\\;');
    expect(created).toContain('/sofa\\;');
  });

  it('runs the binary again when Bun compiled it', async () => {
    const argv = process.argv;
    process.argv = ['bun', '/$bunfs/root/sofa', 'attach'];
    try {
      await attach('taxes');
    } finally {
      process.argv = argv;
    }

    const [created = []] = tmuxActions();
    const start = created.indexOf('--');
    expect(created.slice(start, start + 4)).toEqual(['--', process.execPath, '_connect', 'taxes']);
  });

  it('goes back to a session that exists, even offline', async () => {
    await attach('taxes');
    api.close();
    vi.stubEnv('TMUX', '/tmp/tmux-501/default,1,0');

    await attach('taxes');

    expect(tmuxActions().at(-1)).toEqual(['switch-client', '-t', '=☁ taxes']);
    expect(tmuxActions().filter(([command]) => command === 'new-session')).toHaveLength(1);
  });

  it('finds the session of a workspace by its ID too', async () => {
    await attach('taxes');

    await attach(WORKSPACE.id);

    expect(tmuxActions().filter(([command]) => command === 'new-session')).toHaveLength(1);
    expect(tmuxActions().at(-1)).toEqual(['attach-session', '-t', '=☁ taxes']);
  });

  it('has a session for each transport', async () => {
    await attach('taxes');
    await attach('taxes', '--ssh');

    expect(tmuxActions().filter(([command]) => command === 'new-session')).toHaveLength(2);
  });

  it.each(['queued', 'starting', 'sleeping', 'asleep'] as const)(
    'opens the session of a workspace that is %s, which waits for it',
    async state => {
      api.answer = () => [200, {...WORKSPACE, state}];

      await attach('taxes');

      expect(tmuxActions()).toHaveLength(2);
    },
  );

  it.each([
    [{state: 'archived'}, 'Workspace taxes was removed'],
    [{state: 'failed', failureReason: 'No such image'}, 'Workspace taxes failed: No such image'],
    [{state: 'proposed'}, 'Workspace taxes has not been approved yet'],
  ])('refuses a workspace that is %j', async (fields, message) => {
    api.answer = () => [200, {...WORKSPACE, ...fields}];

    await expect(attach('taxes')).rejects.toThrow(message);
    expect(tmuxActions()).toEqual([]);
  });

  it('refuses a workspace that does not exist', async () => {
    api.answer = () => refusal(404, 'Workspace taxes not found');

    await expect(attach('taxes')).rejects.toThrow('Workspace taxes not found');
    expect(tmuxActions()).toEqual([]);
  });

  it.each(['..', 'a:b', 'Taxes', '#{pane_id}', 'a;b'])('refuses the name %s', async name => {
    await expect(attach(name)).rejects.toThrow('Invalid workspace name');
    expect(tmuxCalls()).toEqual([]);
  });

  it('refuses invalid SSH settings before the session opens', async () => {
    vi.stubEnv('SOFA_SSH_PORT', 'ssh');

    await expect(attach('taxes')).rejects.toThrow('sshPort: must be a port');
    expect(tmuxActions()).toEqual([]);
  });

  it('fails when tmux does', async () => {
    fakeCommand(directory, 'tmux', '[ "$1" = -V ]');

    await expect(attach('taxes')).rejects.toThrow('tmux new-session failed');
  });

  it('connects right here without tmux', async () => {
    rmSync(join(directory, 'tmux'));
    vi.stubEnv('PATH', directory);
    const moshCalls = fakeCommand(directory, 'mosh');
    api.answer = request => (request.endsWith('/connect') ? [200, CONNECTION] : [200, WORKSPACE]);

    await attach('taxes');

    expect(moshCalls()).toHaveLength(1);
  });
});

describe('sofa attach without a name', () => {
  beforeEach(() => {
    const workspaces = [
      {...WORKSPACE, name: 'working', branches: []},
      {...WORKSPACE, name: 'waiting', agentState: 'waiting'},
    ];
    api.answer = request =>
      request === 'GET /v1/workspaces' ? [200, {workspaces}] : [200, workspaces[1]];
  });

  it('lets the user pick one with fzf, the most urgent first', async () => {
    const input = join(directory, 'input');
    fakeCommand(directory, 'fzf', `tee '${input}' | sed -n 2p`);

    await attach();

    expect(readFileSync(input, 'utf8')).toMatchInlineSnapshot(`
      "NAME     PROJECT  STATE    AGENT    BRANCH
      waiting  life     running  waiting  sofa/taxes
      working  life     running  working  -"
    `);
    expect(tmuxActions()[0]?.slice(0, 4)).toEqual(['new-session', '-d', '-s', '☁ waiting']);
  });

  it.each([1, 130])('does nothing when fzf is left with %i', async code => {
    fakeCommand(directory, 'fzf', `exit ${code}`);

    expect(await attach()).toBe('');
    expect(tmuxCalls()).toEqual([]);
  });

  it('fails when fzf does', async () => {
    fakeCommand(directory, 'fzf', 'exit 2');

    await expect(attach()).rejects.toThrow('fzf failed');
  });

  it('asks for a name without fzf', async () => {
    vi.stubEnv('PATH', directory);
    await expect(attach()).rejects.toThrow('Workspace name required.');
  });

  it('asks for a name without a terminal', async () => {
    const fzfCalls = fakeCommand(directory, 'fzf');
    const run = runCli(['attach'], {...TERMINAL, isInteractive: false});

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow('Workspace name required.');
    expect(fzfCalls()).toEqual([]);
  });

  it('fails when there are none', async () => {
    api.answer = () => [200, {workspaces: []}];

    await expect(attach()).rejects.toThrow('No workspaces.');
  });
});
