import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import {promisify} from 'node:util';
import type {Workspace} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {runCli} from './cli.ts';

const FIX: Workspace = {
  id: '0197f3a0-0000-7000-8000-000000000000',
  name: 'fix-login',
  project: 'watch_club',
  size: 'large',
  kind: 'task',
  state: 'running',
  agentState: 'working',
  waitingFor: null,
  prompt: 'Fix the login',
  failureReason: null,
  branches: [
    {repo: 'watch_club', branch: 'sofa/fix-login'},
    {repo: 'docs', branch: 'main'},
  ],
  lastActiveAt: '2026-12-25T10:00:00.000Z',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};
const TAXES: Workspace = {
  ...FIX,
  name: 'taxes',
  project: 'life',
  size: 'small',
  agentState: 'waiting',
  waitingFor: 'Which\tyear?\r\nThis one?',
  branches: [],
};

let server: Server;
let requests: Array<{method?: string; url?: string; body: string}>;
let answer: {status: number; body: unknown};

beforeEach(async () => {
  requests = [];
  server = createServer(async (request, response) => {
    const {method, url} = request;
    requests.push({method, url, body: await text(request)});
    response.writeHead(answer.status).end(JSON.stringify(answer.body));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  vi.stubEnv('SOFA_API_URL', `http://localhost:${port}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  server.close();
});

describe('sofa new', () => {
  beforeEach(() => {
    answer = {status: 201, body: {...FIX, state: 'queued'}};
  });

  it('creates a workspace with the words of the brief', async () => {
    const output = await runCli(['new', 'watch_club', 'Fix', 'the login']);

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
        body: JSON.stringify({project: 'watch_club', prompt: 'Fix the login'}),
      },
    ]);
  });

  it.each([
    [['--name', 'login'], {name: 'login'}],
    [['', ' '], {}],
    [['--', '--all', 'tests'], {prompt: '--all tests'}],
  ])('sends the arguments %j', async (args, body) => {
    await runCli(['new', 'watch_club', ...args]);

    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({project: 'watch_club', ...body});
  });

  it('prints JSON with --json', async () => {
    const output = await runCli(['new', 'watch_club', '--json']);

    expect(JSON.parse(output)).toEqual(answer.body);
  });

  it('prints why the API refuses', async () => {
    answer = {status: 409, body: {error: {code: 'SOFA_PAUSED', message: 'Sofa is paused'}}};

    await expect(runCli(['new', 'life'])).rejects.toThrow('Sofa is paused');
  });
});

describe('sofa ls', () => {
  beforeEach(() => {
    answer = {status: 200, body: {workspaces: [FIX, TAXES]}};
  });

  it('prints a table', async () => {
    expect(await runCli(['ls'])).toMatchInlineSnapshot(`
      "NAME       PROJECT     KIND  STATE    AGENT    BRANCH
      fix-login  watch_club  task  running  working  sofa/fix-login
      taxes      life        task  running  waiting  -"
    `);
    expect(requests).toEqual([{method: 'GET', url: '/v1/workspaces', body: ''}]);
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
    const output = await runCli(['ls', '--tsv']);

    expect(output.split('\n').map(line => line.split('\t'))).toEqual([
      ['taxes', 'life', 'task', 'running', 'waiting', 'Which year? This one?', ''],
      ['fix-login', 'watch_club', 'task', 'running', 'working', '', 'sofa/fix-login'],
    ]);
  });

  it.each([
    ['\u001b]52;c;cHduZWQ=\u0007Deploy?', ' ]52;c;cHduZWQ= Deploy?'],
    ['\u001b[31mDeploy?\u001b[0m', ' [31mDeploy? [0m'],
    ['\u009b31mDeploy?\b\b', ' 31mDeploy? '],
  ])(
    'takes the escape sequences out of the question %j with --tsv',
    async (waitingFor, cleaned) => {
      answer = {status: 200, body: {workspaces: [{...TAXES, waitingFor}]}};

      const output = await runCli(['ls', '--tsv']);

      expect(output.split('\t')[5]).toBe(cleaned);
    },
  );

  it('sorts by urgency with --tsv', async () => {
    const workspaces: Workspace[] = [
      // The agent of a workspace without a pod no longer waits
      {...FIX, name: 'archived', state: 'archived', agentState: 'waiting'},
      {...FIX, name: 'queued', state: 'queued', agentState: 'idle'},
      {...FIX, name: 'starting', state: 'starting', agentState: 'idle'},
      ...(['idle', 'background', 'working', 'done', 'error', 'waiting'] as const).map(
        (agentState): Workspace => ({...FIX, name: agentState, agentState}),
      ),
      {...FIX, name: 'failed', state: 'failed', agentState: 'working'},
      {...FIX, name: 'idle-2', agentState: 'idle'},
    ];
    answer = {status: 200, body: {workspaces}};

    const output = await runCli(['ls', '--tsv']);

    expect(output.split('\n').map(line => line.split('\t')[0])).toEqual([
      ...['waiting', 'failed', 'error', 'done', 'working', 'background', 'idle', 'idle-2'],
      ...['starting', 'queued', 'archived'],
    ]);
  });

  it('prints nothing with --tsv when there are none', async () => {
    answer = {status: 200, body: {workspaces: []}};

    expect(await runCli(['ls', '--tsv'])).toBe('');

    const program = `globalThis.SOFA_CLI_VERSION = '0.2.0'; await import('./src/main.ts');`;
    const {stdout} = await promisify(execFile)(process.execPath, [
      ...['--input-type=module', '--eval', program, '--'],
      ...['', 'ls', '--tsv'],
    ]);
    expect(stdout).toBe('');
  });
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

  it('encodes the name, so it cannot request another path', async () => {
    await runCli(['rm', '../projects/life?a#b']);
    expect(requests[0]?.url).toBe('/v1/workspaces/..%2Fprojects%2Flife%3Fa%23b');

    await expect(runCli(['rm', '..'])).rejects.toThrow('Invalid name');
  });
});
