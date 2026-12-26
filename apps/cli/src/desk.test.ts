import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import type {Workspace} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {workspacesCache} from './cache.ts';
import {runCli} from './cli.ts';

const DESK: Workspace = {
  ...WORKSPACE,
  id: '0197f3a0-0000-7000-8000-000000000001',
  name: 'life-desk',
  kind: 'desk',
  branches: [{repo: 'notes', branch: 'main'}],
};

let directory: string;
let api: FakeApi;
let tmuxCalls: () => string[][];
/** The answer to the request to open the desk. */
let status: number;
let desk: Workspace;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-desk-'));
  status = 200;
  desk = DESK;
  api = await startFakeApi();
  api.answer = request => {
    if (request === 'POST /v1/projects/life/desk') {
      return [status, desk];
    }
    return request === 'GET /v1/workspaces' ? [200, {workspaces: [WORKSPACE]}] : [200, desk];
  };
  vi.stubEnv('PATH', `${directory}${delimiter}/usr/bin${delimiter}/bin`);
  vi.stubEnv('SOFA_API_URL', api.url);
  vi.stubEnv('XDG_CONFIG_HOME', directory);
  vi.stubEnv('TMUX', '');
  // Has no session yet
  tmuxCalls = fakeCommand(directory, 'tmux', '[ "$1" != has-session ]');
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function open(...args: string[]): Promise<string> {
  return runCli(['desk', 'life', ...args], TERMINAL);
}

/** Returns the names of the local sessions that were created. */
function createdSessions(): Array<string | undefined> {
  return tmuxCalls()
    .filter(([command]) => command === 'new-session')
    .map(call => call[3]);
}

it.each([
  ['a new desk', 201, 'queued', [], '☁ life-desk'],
  ['a desk that runs', 200, 'running', [], '☁ life-desk'],
  ['a desk that wakes', 200, 'sleeping', ['--ssh'], '☁ life-desk (ssh)'],
] as const)('attaches to %s', async (_name, answered, state, options, session) => {
  status = answered;
  desk = {...DESK, state};

  expect(await open(...options)).toBe('');

  expect(api.requests).toEqual(['POST /v1/projects/life/desk']);
  expect(api.bodies).toEqual([]);
  expect(createdSessions()).toEqual([session]);
});

it('only says where the desk is with --no-attach', async () => {
  desk = {...DESK, state: 'queued'};

  expect(await open('--no-attach')).toMatchInlineSnapshot(`
    "Desk life-desk
    State:    queued
    Project:  life
    Branch:   main (notes)"
  `);
  expect(tmuxCalls()).toEqual([]);
});

it.each([[['--json']], [['--json', '--no-attach']]])('prints JSON with %j', async options => {
  expect(JSON.parse(await open(...options))).toEqual(DESK);
  expect(tmuxCalls()).toEqual([]);
});

it.each(['--no-attach', '--json'])('refuses --ssh with %s', async option => {
  await expect(open('--ssh', option)).rejects.toThrow('--ssh only works without');
  expect(api.requests).toEqual([]);
});

it('says why a desk failed, and how to go on', async () => {
  desk = {...DESK, state: 'failed', failureReason: 'Out of memory'};
  // Has the session from before the failure
  tmuxCalls = fakeCommand(directory, 'tmux');

  const opening = open();

  await expect(opening).rejects.toThrow('Workspace life-desk failed: Out of memory');
  await expect(opening).rejects.toThrow('sofa retry life-desk');
  expect(tmuxCalls()).toEqual([]);
  expect(await open('--no-attach')).toContain('State:    failed');
});

it('adds the desk to the cache', async () => {
  await runCli(['ls'], TERMINAL);

  await open('--no-attach');
  await open('--no-attach');

  const cached = await workspacesCache.read(api.url);
  expect(cached?.workspaces.map(({name}) => name)).toEqual(['life-desk', 'taxes']);
});

it('says why the API refuses', async () => {
  api.answer = () => refusal(409, 'Project life is paused');

  await expect(open()).rejects.toThrow('Project life is paused');
});

it.each([
  [['.'], 'Invalid name: .'],
  [['..'], 'Invalid name: ..'],
  [[], 'Give the name of a project'],
  [['life', 'work'], 'Too many arguments: work'],
  [['life', '--live'], 'does not take --live'],
])('refuses the arguments %j', async (args, message) => {
  await expect(runCli(['desk', ...args], TERMINAL)).rejects.toThrow(message);
  expect(api.requests).toEqual([]);
});

it('encodes the name of the project', async () => {
  await runCli(['desk', 'a/b', '--no-attach'], TERMINAL);

  expect(api.requests).toEqual(['POST /v1/projects/a%2Fb/desk']);
});
