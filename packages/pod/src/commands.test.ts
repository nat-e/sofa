import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import type {PodCommand, PodCommandResult} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {followCommands} from './commands.ts';

type Answer = [status: number, body?: unknown];

const COMMAND: PodCommand = {
  id: '0197f3a0-0000-7000-8000-000000000001',
  type: 'send-source',
  buildId: '0197f3a0-0000-7000-8000-000000000003',
  repo: 'app',
};
const NEXT: PodCommand = {...COMMAND, id: '0197f3a0-0000-7000-8000-000000000002'};
const RESULT: PodCommandResult = {ok: false, error: 'No access'};
const RETRIES = {minRetryMs: 20, maxRetryMs: 50};

let server: Server;
let url: string;
/** The requests so far, as their method, path, authorization and body. */
let requests: string[];
/** The answers to the next requests. The token is revoked after the last one. */
let answers: Answer[];
const runCommand = vi.fn<(command: PodCommand) => Promise<PodCommandResult>>();

beforeEach(async () => {
  requests = [];
  answers = [];
  runCommand.mockReset().mockResolvedValue(RESULT);
  vi.spyOn(console, 'error').mockReturnValue();
  server = createServer(async (request, response) => {
    const {method, url: path, headers} = request;
    const body = await text(request);
    requests.push([method, path, headers.authorization, body].filter(Boolean).join(' '));
    const [status, answer] = answers.shift() ?? [401];
    response.writeHead(status).end(answer === undefined ? undefined : JSON.stringify(answer));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  vi.restoreAllMocks();
});

const POLL = 'GET /internal/commands Bearer secret';

function resultRequest({id}: PodCommand): string {
  return `POST /internal/commands/${id}/result Bearer secret ${JSON.stringify(RESULT)}`;
}

function follow(): Promise<void> {
  return followCommands(url, 'secret', runCommand, RETRIES);
}

it('runs one command after the other, and sends their results', async () => {
  answers = [[204], [200, COMMAND], [200, {ok: true}], [204], [200, NEXT], [200, {ok: true}]];

  await follow();

  expect(requests).toEqual([
    ...[POLL, POLL, resultRequest(COMMAND)],
    ...[POLL, POLL, resultRequest(NEXT)],
    POLL,
  ]);
  expect(runCommand.mock.calls).toEqual([[COMMAND], [NEXT]]);
});

it('goes on after a result that comes too late', async () => {
  answers = [[200, COMMAND], [404], [200, NEXT], [200]];

  await follow();

  expect(runCommand).toHaveBeenCalledTimes(2);
});

it('waits longer after each failure in a row', async () => {
  answers = [[500], [502], [200, {type: 'later'}], [404], [204]];
  const startedAt = performance.now();

  await follow();

  // 20 + 40 + 50 + 50, as timers can be a little early
  expect(performance.now() - startedAt).toBeGreaterThan(150);
  expect(requests).toHaveLength(6);
  expect(runCommand).not.toHaveBeenCalled();
});

it('tries again when the control plane is unreachable', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));

  await follow();

  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(requests).toEqual([POLL]);
});

it('asks for the command again when its result could not be sent', async () => {
  answers = [[200, COMMAND], [503], [200, COMMAND], [200]];

  await follow();

  expect(requests).toEqual([POLL, resultRequest(COMMAND), POLL, resultRequest(COMMAND), POLL]);
});

it('stops at once when it is told to, while it waits for a command', async () => {
  const stop = new AbortController();
  server.removeAllListeners('request');
  // Never answers
  const asked = once(server, 'request');
  const following = followCommands(url, 'secret', runCommand, {...RETRIES, signal: stop.signal});
  await asked;

  stop.abort();

  await following;
  expect(console.error).not.toHaveBeenCalled();
  server.closeAllConnections();
});

it('stops at once when it is told to, while it waits to try again', async () => {
  const stop = new AbortController();
  answers = [[500]];
  const following = followCommands(url, 'secret', runCommand, {
    minRetryMs: 60_000,
    signal: stop.signal,
  });
  await vi.waitFor(() => {
    expect(console.error).toHaveBeenCalledOnce();
  });

  stop.abort();

  await following;
  expect(requests).toEqual([POLL]);
});

it.each<[string, Answer[]]>([
  ['a command', []],
  ['a result', [[200, COMMAND]]],
])('stops when the token is refused for %s', async (_name, given) => {
  answers = [...given];

  await follow();

  expect(requests).toHaveLength(given.length + 1);
});
