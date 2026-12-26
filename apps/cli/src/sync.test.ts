import {spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {text} from 'node:stream/consumers';
import type {Workspace, WorkspaceSyncResponse} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {type Answer, type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import {CliError, PartialFailureError} from './cli-error.ts';
import {exitCode} from './exit-code.ts';

const SYNCED: WorkspaceSyncResponse = {
  workspaceId: WORKSPACE.id,
  name: 'taxes',
  chezmoi: 'applied',
  tmux: 'reloaded',
  tmuxError: null,
  piTabs: {reloaded: 1, deferred: 0, timedOut: 0},
};

const LIST = 'GET /v1/workspaces';

let directory: string;
let api: FakeApi;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-sync-'));
  api = await startFakeApi();
  vi.stubEnv('PATH', `${directory}${delimiter}/usr/bin${delimiter}/bin`);
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function sync(...args: string[]): Promise<string> {
  return runCli(['sync', ...args], TERMINAL);
}

/** Makes the API know these workspaces, and answer a sync with what `answer` returns. */
function serve(
  workspaces: Array<Partial<Workspace>>,
  answer: (name: string) => Answer = name => [200, {...SYNCED, name}],
): void {
  api.answer = request => {
    const name = /^POST \/v1\/workspaces\/(.+)\/sync$/.exec(request)?.[1];
    return name === undefined
      ? [200, {workspaces: workspaces.map(workspace => ({...WORKSPACE, ...workspace}))}]
      : answer(name);
  };
}

describe('sofa sync <workspace>', () => {
  it('says what it did', async () => {
    serve([]);

    expect(await sync('taxes')).toBe(
      'Synced taxes: dotfiles applied, tmux reloaded, 1 Pi tab reloaded',
    );
    expect(api.requests).toEqual(['POST /v1/workspaces/taxes/sync']);
  });

  it.each<[Partial<WorkspaceSyncResponse>, string]>([
    [
      {piTabs: {reloaded: 0, deferred: 1, timedOut: 2}},
      'dotfiles applied, tmux reloaded, 0 Pi tabs reloaded, 1 Pi tab will reload once idle, 2 Pi tabs did not answer',
    ],
    [{chezmoi: 'skipped', tmux: 'skipped'}, 'dotfiles skipped, tmux skipped, 1 Pi tab reloaded'],
    [
      {tmux: 'error', tmuxError: 'line 1:\n\u001b[31munknown'},
      'dotfiles applied, tmux failed (line 1: [31munknown), 1 Pi tab reloaded',
    ],
  ])('tells the outcome %j', async (fields, outcome) => {
    api.answer = () => [200, {...SYNCED, ...fields}];

    expect(await sync('taxes')).toBe(`Synced taxes: ${outcome}`);
  });

  it('prints JSON', async () => {
    api.answer = () => [200, SYNCED];

    expect(JSON.parse(await sync('taxes', '--json'))).toEqual(SYNCED);
  });

  it('waits for 40 seconds, longer than the API', async () => {
    serve([]);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    onTestFinished(() => {
      timeout.mockRestore();
    });

    await sync('taxes');

    expect(timeout).toHaveBeenCalledExactlyOnceWith(40_000);
  });

  it('encodes the name', async () => {
    await expect(sync('a/b?c')).rejects.toThrow('Not found');
    expect(api.requests).toEqual(['POST /v1/workspaces/a%2Fb%3Fc/sync']);
  });

  it('fails when the workspace cannot sync', async () => {
    api.answer = () => refusal(409, 'Workspace taxes is asleep');

    await expect(sync('taxes')).rejects.toThrow('Workspace taxes is asleep');
  });

  it.each([
    [['taxes', '--all'], 'Give a workspace or --all, not both'],
    [['taxes', 'other'], 'Too many arguments: other'],
    [['taxes', '--live'], 'does not take --live'],
  ])('refuses %j', async (args, message) => {
    const run = sync(...args);

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow(message);
    expect(api.requests).toEqual([]);
  });
});

describe('sofa sync', () => {
  beforeEach(() => {
    serve([
      {name: 'taxes'},
      {name: 'sleepy', state: 'asleep'},
      {name: 'new', state: 'starting'},
      {name: 'stuck-0a1b2c3d', kind: 'job'},
      {name: 'triage-bug-0a1b2c3d', kind: 'triage'},
    ]);
  });

  it('lets the user pick a workspace that runs', async () => {
    const input = join(directory, 'input');
    fakeCommand(directory, 'fzf', `tee '${input}' | sed -n 2p`);

    expect(await sync()).toMatch(/^Synced taxes: /);

    expect(readFileSync(input, 'utf8')).toMatchInlineSnapshot(`
      "NAME   PROJECT  STATE    AGENT    BRANCH
      taxes  life     running  working  sofa/taxes"
    `);
    expect(api.requests).toEqual([LIST, 'POST /v1/workspaces/taxes/sync']);
  });

  it.each([1, 130])('does nothing when fzf is left with %i', async code => {
    fakeCommand(directory, 'fzf', `exit ${code}`);

    expect(await sync()).toBe('');
    expect(api.requests).toEqual([LIST]);
  });

  it('asks for a name without a terminal', async () => {
    const run = runCli(['sync'], {...TERMINAL, isInteractive: false});

    await expect(run).rejects.toThrow('Workspace name required.');
  });

  it.each<Partial<Workspace>>([{state: 'asleep'}, {kind: 'job'}, {kind: 'triage'}])(
    'fails with only %j',
    async fields => {
      serve([fields]);

      await expect(sync()).rejects.toThrow('No running workspaces.');
    },
  );
});

describe('sofa sync --all', () => {
  const failed: Workspace = {...WORKSPACE, id: '0197f3a0-0000-7000-8000-000000000001', name: 'bad'};

  /** Makes the API know three workspaces, two of which run and one of these fails. */
  function serveMixed(): void {
    serve([failed, {name: 'sleepy', state: 'asleep'}, {name: 'taxes'}], name =>
      name === 'bad' ? refusal(502, 'No\u001b[31m access') : [200, SYNCED],
    );
  }

  it('syncs every workspace that runs', async () => {
    serve([{name: 'taxes'}, {name: 'sleepy', state: 'asleep'}, {name: 'other'}]);

    expect(await sync('--all')).toBe(
      [
        'Synced taxes: dotfiles applied, tmux reloaded, 1 Pi tab reloaded',
        'Synced other: dotfiles applied, tmux reloaded, 1 Pi tab reloaded',
      ].join('\n'),
    );
    expect(JSON.parse(await sync('--all', '--json'))).toEqual([
      {ok: true, ...SYNCED},
      {ok: true, ...SYNCED, name: 'other'},
    ]);
  });

  it('does nothing when none runs', async () => {
    serve([{state: 'asleep'}]);

    expect(await sync('--all')).toBe('No running workspaces.');
    expect(await sync('--all', '--json')).toBe('[]');
  });

  it('leaves out scheduled jobs and triages', async () => {
    serve([
      {name: 'taxes'},
      {name: 'stuck-0a1b2c3d', kind: 'job'},
      {name: 'triage-bug-0a1b2c3d', kind: 'triage'},
    ]);

    expect(JSON.parse(await sync('--all', '--json'))).toEqual([{ok: true, ...SYNCED}]);
    expect(api.requests).toEqual([LIST, 'POST /v1/workspaces/taxes/sync']);
  });

  it('syncs four at a time', async () => {
    const names = Array.from({length: 9}, (_, index) => `w${index}`);
    let running = 0;
    let mostRunning = 0;
    const realFetch = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method !== 'POST') {
        return realFetch(url, init);
      }
      running++;
      mostRunning = Math.max(mostRunning, running);
      const response = await realFetch(url, init);
      running--;
      return response;
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    serve(names.map(name => ({name})));

    const results: Array<{name: string}> = JSON.parse(await sync('--all', '--json'));

    expect(results.map(({name}) => name)).toEqual(names);
    expect(mostRunning).toBe(4);
  });

  it('reports each workspace, also when some fail', async () => {
    serveMixed();

    const error = await sync('--all').catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(PartialFailureError);
    expect(error).toMatchObject({
      message: '1 of 2 workspaces did not sync',
      output: [
        `Could not sync bad: ${api.url} refused the request: No [31m access`,
        'Synced taxes: dotfiles applied, tmux reloaded, 1 Pi tab reloaded',
      ].join('\n'),
    });
  });

  it('prints everything and exits 1 when some fail', async () => {
    serveMixed();
    const main = join(import.meta.dirname, 'main.ts');
    const version = 'data:text/javascript,globalThis.SOFA_CLI_VERSION = "0.4.0"';
    const child = spawn(process.execPath, ['--import', version, main, 'sync', '--all', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const [code, output, errors] = await Promise.all([
      exitCode(child),
      text(child.stdout),
      text(child.stderr),
    ]);

    expect(code).toBe(1);
    expect(errors).toBe('1 of 2 workspaces did not sync\n');
    expect(JSON.parse(output)).toEqual([
      {
        ok: false,
        workspaceId: failed.id,
        name: 'bad',
        error: expect.stringContaining('No\u001b[31m access'),
      },
      {ok: true, ...SYNCED},
    ]);
  });

  it('fails when the workspaces cannot be listed', async () => {
    api.answer = () => refusal(503, 'The database is unavailable');

    await expect(sync('--all')).rejects.toThrow('The database is unavailable');
  });
});
