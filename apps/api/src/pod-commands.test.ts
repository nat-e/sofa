import {once} from 'node:events';
import {connect, type Socket} from 'node:net';
import {text} from 'node:stream/consumers';
import {setTimeout as sleep} from 'node:timers/promises';
import {type ServerType, serve} from '@hono/node-server';
import {
  type PodCommand,
  type PodCommandResult,
  PodCommandSchema,
  type Workspace,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {adaId, encryptionOptions, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createProject} from './project-store.ts';
import {createWorkspace, fillSlots, issueToken, type WorkspaceVersion} from './workspace-store.ts';

const SOURCE = {buildId: '0197f3a0-0000-7000-8000-000000000003', repo: 'app'};
const RESULT: PodCommandResult = {ok: true};

let database: Database;
let sql: Client;
let podCommands: PodCommandCoordinator;
let manager: TestManager;
let internalApp: Hono;
let workspace: Workspace;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await createProject(database, projectConfig({name: 'life'}));
  useTimeouts({sourceMs: 5_000, holdMs: 5_000});
  ({workspace, token} = await startWorkspace('taxes'));
});

afterEach(async () => {
  podCommands.close();
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Replaces the app by one that waits this long. */
function useTimeouts(timeouts: ConstructorParameters<typeof PodCommandCoordinator>[0]): void {
  podCommands = new PodCommandCoordinator(timeouts);
  manager = createTestManager(database, new FakeCluster(), {
    onWorkspaceRevoked(workspaceId) {
      podCommands.revokeWorkspace(workspaceId);
    },
  });
  internalApp = createInternalApp({
    database,
    ...encryptionOptions(database),
    github: null,
    podCommands,
  });
}

/** Creates a workspace that runs, without a pod. */
async function startWorkspace(name: string): Promise<{workspace: Workspace; token: string}> {
  const created = await createWorkspace(database, {project: 'life', name}, await adaId(database));
  const started: WorkspaceVersion[] = [];
  await fillSlots(database, async (_transaction, version) => {
    started.push(version);
  });
  const [version] = started;
  const issued = version && (await issueToken(database, version));
  if (!created || !issued) {
    throw new Error(`Workspace ${name} did not start`);
  }
  await sql.query(`UPDATE "Workspace" SET state = 'running' WHERE id = $1`, [created.id]);
  return {workspace: created, token: issued};
}

/** Asks the workspace for the files of a build. */
function requestSource(): Promise<void> {
  return podCommands.requestSource(workspace.id, 'taxes', SOURCE);
}

async function poll(bearer = token, signal?: AbortSignal): Promise<Response> {
  const headers = {authorization: `Bearer ${bearer}`};
  return internalApp.request('/internal/commands', {headers, signal});
}

async function takeCommand(bearer = token): Promise<PodCommand> {
  const response = await poll(bearer);
  expect(response.status).toBe(200);
  return PodCommandSchema.parse(await response.json());
}

async function sendResult(id: string, result: unknown = RESULT, bearer = token): Promise<Response> {
  return internalApp.request(`/internal/commands/${id}/result`, {
    method: 'POST',
    headers: {authorization: `Bearer ${bearer}`},
    body: JSON.stringify(result),
  });
}

/** Returns the status, code and message of an error. */
async function errorOf(response: Response): Promise<unknown[]> {
  const {error} = await response.json();
  return [response.status, error.code, error.message];
}

/** Returns whether a request has not been answered yet. */
async function isOpen(request: Promise<unknown>): Promise<boolean> {
  return (await Promise.race([request.then(() => false), sleep(50, true)])) === true;
}

describe('the files of a build', () => {
  it.each(['before', 'after'])('are asked of a pod that waits for commands %s it', async order => {
    const waiting = order === 'before' ? takeCommand() : undefined;
    if (waiting) {
      expect(await isOpen(waiting)).toBe(true);
    }
    const answer = requestSource();
    const {id, ...command} = await (waiting ?? takeCommand());
    expect(command).toEqual({type: 'send-source', ...SOURCE});
    expect(await isOpen(answer)).toBe(true);

    const received = await sendResult(id);

    expect(received.status).toBe(200);
    expect(await received.json()).toEqual({ok: true});
    await answer;
  });

  it('are asked again of a pod that did not get the command', async () => {
    const answer = requestSource();
    const command = await takeCommand();

    expect(await takeCommand()).toEqual(command);

    await sendResult(command.id);
    await answer;
  });

  it('are asked for one build after the other', async () => {
    const first = requestSource();
    const second = requestSource();
    const command = await takeCommand();
    await sendResult(command.id);
    await first;
    expect(await isOpen(second)).toBe(true);

    const next = await takeCommand();
    expect(next.id).not.toBe(command.id);
    await sendResult(next.id);
    await second;
  });

  it('are not sent for a reason of the pod', async () => {
    const answer = requestSource();
    await sendResult((await takeCommand()).id, {ok: false, error: 'No such repo'});

    await expect(answer).rejects.toThrow('No such repo');
  });

  it('are not sent in time, after which the result is too late', async () => {
    useTimeouts({sourceMs: 300});
    const answer = requestSource();
    const failure = expect(answer).rejects.toThrow('did not send its files in time');
    const {id} = await takeCommand();

    await failure;
    expect((await sendResult(id)).status).toBe(404);
  });
});

describe('the requests of pods', () => {
  it('are answered without a command after a while', async () => {
    useTimeouts({holdMs: 100});

    const response = await poll();

    expect(response.status).toBe(204);
    expect(response.headers.get('connection')).toBeNull();
    expect(await response.text()).toBe('');
  });

  it('end when the pod asks again', async () => {
    const first = poll();
    expect(await isOpen(first)).toBe(true);
    const second = poll();

    expect((await first).status).toBe(204);
    expect(await isOpen(second)).toBe(true);
    const answer = requestSource();
    const {id} = PodCommandSchema.parse(await (await second).json());
    await sendResult(id);
    await answer;
  });

  it('only get the commands of their workspace, and only end those', async () => {
    const other = await startWorkspace('other');
    const otherPoll = poll(other.token);
    const answer = requestSource();
    const {id} = await takeCommand();

    expect(await isOpen(otherPoll)).toBe(true);
    expect((await sendResult(id, RESULT, other.token)).status).toBe(404);
    expect((await sendResult('0197f3a0-0000-7000-8000-000000000009')).status).toBe(404);
    expect(await isOpen(answer)).toBe(true);

    await sendResult(id);
    await answer;
  });

  it('are refused with an invalid result', async () => {
    const answer = requestSource();
    const {id} = await takeCommand();

    expect(await errorOf(await sendResult(id, {ok: false}))).toEqual([
      400,
      'VALIDATION_ERROR',
      'Invalid command result',
    ]);
    expect(await isOpen(answer)).toBe(true);
  });

  it.each([
    ['starting', 204],
    ['running', 204],
    ['sleeping', 401],
    ['failed', 401],
    ['archived', 401],
  ])('of a workspace that is %s are answered with %i', async (state, status) => {
    useTimeouts({holdMs: 10});
    await sql.query('UPDATE "Workspace" SET state = $1', [state]);

    expect((await poll()).status).toBe(status);
    expect((await sendResult(workspace.id)).status).toBe(status === 401 ? 401 : 404);
  });

  it('are refused without the token', async () => {
    expect((await poll('wrong')).status).toBe(401);
    expect((await sendResult(workspace.id, RESULT, 'wrong')).status).toBe(401);
  });

  it('are only logged when they fail', async () => {
    useTimeouts({holdMs: 10});
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(line => {
      lines.push(String(line));
      return true;
    });
    onTestFinished(() => {
      write.mockRestore();
    });

    await poll();
    expect(lines).toEqual([]);
    await poll('wrong');
    expect(lines.join('')).toContain('/internal/commands');
  });
});

describe('over HTTP', () => {
  let server: ServerType;
  let port: number;

  beforeEach(async () => {
    server = serve({fetch: internalApp.fetch, hostname: 'localhost', port: 0});
    await once(server, 'listening');
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });

  afterEach(() => {
    server.close();
  });

  /** Sends a request for commands, and returns the connection. */
  async function openPoll(): Promise<Socket> {
    const socket = connect(port, 'localhost');
    socket.write(
      `GET /internal/commands HTTP/1.1\r\nHost: sofa\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    );
    await sleep(100);
    return socket;
  }

  it('a pod that disconnected does not get the next command', async () => {
    const socket = await openPoll();
    socket.destroy();
    await sleep(100);

    const answer = requestSource();
    await sendResult((await takeCommand()).id);
    await answer;
  });

  it('the server can close although pods wait', async () => {
    const socket = await openPoll();
    const answer = text(socket);

    podCommands.close();
    server.close();
    await once(server, 'close');

    expect(await answer).toMatch(/^HTTP\/1.1 204 .*\r\nconnection: close\r\n/is);
  });
});

describe('the end of a workspace', () => {
  it.each(['remove', 'sleep'] as const)('ends the request of its pod: %s', async change => {
    const other = await startWorkspace('other');
    const otherPoll = poll(other.token);
    const waiting = poll();
    expect(await isOpen(waiting)).toBe(true);

    await manager[change]('taxes');

    expect((await waiting).status).toBe(204);
    expect((await poll()).status).toBe(401);
    expect(await isOpen(otherPoll)).toBe(true);
  });

  it.each(['remove', 'sleep'] as const)('ends the command that runs: %s', async change => {
    const failure = expect(requestSource()).rejects.toThrow('Workspace taxes stopped');
    await takeCommand();

    await manager[change]('taxes');

    await failure;
  });
});

describe('the end of the API', () => {
  it('ends the commands and requests that run, and refuses others', async () => {
    const other = await startWorkspace('other');
    const waiting = poll(other.token);
    const failure = expect(requestSource()).rejects.toThrow('Sofa is restarting');
    await takeCommand();
    expect(await isOpen(waiting)).toBe(true);

    podCommands.close();

    for (const response of [await waiting, await poll()]) {
      expect(response.status).toBe(204);
      expect(response.headers.get('connection')).toBe('close');
    }
    await failure;
    await expect(requestSource()).rejects.toThrow('Sofa is restarting');
  });
});
