import {once} from 'node:events';
import {connect, type Socket} from 'node:net';
import {text} from 'node:stream/consumers';
import {setTimeout as sleep} from 'node:timers/promises';
import {type ServerType, serve} from '@hono/node-server';
import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type PodCommand,
  type PodCommandResult,
  PodCommandSchema,
  type Workspace,
  WorkspaceSyncResponseSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {NO_LISTENERS, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {
  createWorkspace,
  fillSlots,
  issueToken,
  markWorkspaceFailed,
  type WorkspaceVersion,
} from './workspace-store.ts';

const RESULT = {
  ok: true,
  chezmoi: 'applied',
  tmux: 'reloaded',
  tmuxError: null,
  piTabs: {reloaded: 2, deferred: 1, timedOut: 0},
} satisfies PodCommandResult;

let database: Database;
let sql: Client;
let podCommands: PodCommandCoordinator;
let manager: TestManager;
let app: Hono;
let internalApp: Hono;
let workspace: Workspace;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await createProject(database, projectConfig({name: 'life'}));
  useTimeouts({connectMs: 200, resultMs: 5_000, holdMs: 5_000});
  ({workspace, token} = await startWorkspace('taxes'));
});

afterEach(async () => {
  podCommands.close();
  await manager.stop();
  await database.close();
  await sql.end();
});

/** Replaces the apps by ones that wait this long. */
function useTimeouts(timeouts: ConstructorParameters<typeof PodCommandCoordinator>[0]): void {
  podCommands = new PodCommandCoordinator(timeouts);
  manager = createTestManager(database, new FakeCluster(), {
    onWorkspaceRevoked(workspaceId) {
      podCommands.revokeWorkspace(workspaceId);
    },
  });
  app = createPrivateApp({
    database,
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    podCommands,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    workspaces: manager,
    github: null,
    podCommands,
  });
}

/** Creates a workspace that runs, without a pod. */
async function startWorkspace(name: string): Promise<{workspace: Workspace; token: string}> {
  const created = await createWorkspace(database, {project: 'life', name});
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

async function sync(idOrName = 'taxes'): Promise<Response> {
  return app.request(`/v1/workspaces/${idOrName}/sync`, {
    method: 'POST',
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
  });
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

describe('a sync', () => {
  it.each(['before', 'after'])('reaches a pod that asks for commands %s it', async order => {
    let waiting: Promise<PodCommand> | undefined;
    if (order === 'before') {
      waiting = takeCommand();
      expect(await isOpen(waiting)).toBe(true);
    }
    const answer = sync(order === 'before' ? 'taxes' : workspace.id);
    const command = await (waiting ?? takeCommand());
    expect(await isOpen(answer)).toBe(true);

    const received = await sendResult(command.id);

    expect(received.status).toBe(200);
    expect(await received.json()).toEqual({ok: true});
    const response = await answer;
    expect(response.status).toBe(200);
    const body = await response.json();
    const {ok: _, ...outcome} = RESULT;
    expect(body).toEqual({workspaceId: workspace.id, name: 'taxes', ...outcome});
    expect(WorkspaceSyncResponseSchema.parse(body)).toEqual(body);
  });

  it('is shared by concurrent requests, and not by later ones', async () => {
    const answers = [sync(), sync(workspace.id), sync()];
    const command = await takeCommand();
    // All three have joined
    await sleep(100);
    await sendResult(command.id);

    const statuses = (await Promise.all(answers)).map(({status}) => status);
    expect(statuses).toEqual([200, 200, 200]);

    const later = sync();
    const next = await takeCommand();
    expect(next.id).not.toBe(command.id);
    await sendResult(next.id);
    expect((await later).status).toBe(200);
  });

  it('is given again to a pod that did not get it', async () => {
    const answer = sync();
    const command = await takeCommand();

    expect(await takeCommand()).toEqual(command);

    await sendResult(command.id);
    expect((await answer).status).toBe(200);
  });

  it('answers with the error of the pod on one line', async () => {
    const answer = sync();
    const {id} = await takeCommand();

    await sendResult(id, {ok: false, error: 'fatal:\n\u001b[31mno access'});

    expect(await errorOf(await answer)).toEqual([
      502,
      'WORKSPACE_SYNC_FAILED',
      'Workspace taxes could not sync: fatal: [31mno access',
    ]);
  });

  it('fails soon when no pod asks for commands', async () => {
    expect(await errorOf(await sync())).toEqual([
      503,
      'WORKSPACE_UNREACHABLE',
      'Workspace taxes does not answer now',
    ]);
    // Nor does a pod get it later
    expect(await isOpen(poll())).toBe(true);
  });

  it('fails when the pod sends no result in time, which is then too late', async () => {
    useTimeouts({connectMs: 100, resultMs: 300});
    const answer = sync();
    const {id} = await takeCommand();

    expect(await errorOf(await answer)).toEqual([
      504,
      'WORKSPACE_SYNC_TIMEOUT',
      'Workspace taxes did not sync in time',
    ]);
    expect((await sendResult(id)).status).toBe(404);
  });

  it.each(['queued', 'starting', 'sleeping', 'asleep', 'failed', 'archived'])(
    'is refused when the workspace is %s',
    async state => {
      await sql.query('UPDATE "Workspace" SET state = $1', [state]);

      expect(await errorOf(await sync())).toEqual([
        409,
        'WORKSPACE_NOT_RUNNING',
        `Workspace taxes is ${state}`,
      ]);
    },
  );

  it('is refused when the workspace does not exist', async () => {
    expect(await errorOf(await sync('missing'))).toEqual([
      404,
      'NOT_FOUND',
      'Workspace missing not found',
    ]);
  });
});

describe('the files of a build', () => {
  const SOURCE = {buildId: '0197f3a0-0000-7000-8000-000000000003', repo: 'app'};

  it('are asked of the pod, which says when it has sent them', async () => {
    const answer = podCommands.requestSource(workspace.id, 'taxes', SOURCE);
    const {id, ...command} = await takeCommand();
    expect(command).toEqual({type: 'send-source', ...SOURCE});

    expect((await sendResult(id, {ok: true, source: 'sent'})).status).toBe(200);
    await answer;
  });

  it('are not sent for a reason of the pod, or in time, or once it stops', async () => {
    const failed = podCommands.requestSource(workspace.id, 'taxes', SOURCE);
    await sendResult((await takeCommand()).id, {ok: false, error: 'No such repo'});
    await expect(failed).rejects.toThrow('No such repo');

    const revoked = podCommands.requestSource(workspace.id, 'taxes', SOURCE);
    podCommands.revokeWorkspace(workspace.id);
    await expect(revoked).rejects.toThrow('stopped');

    useTimeouts({sourceMs: 50});
    await expect(podCommands.requestSource(workspace.id, 'taxes', SOURCE)).rejects.toThrow(
      'in time',
    );
  });

  it('and a sync both fail with the result of the other', async () => {
    const source = podCommands.requestSource(workspace.id, 'taxes', SOURCE);
    await sendResult((await takeCommand()).id, RESULT);
    await expect(source).rejects.toThrow('did not say whether it sent its files');

    const answer = sync();
    await sendResult((await takeCommand()).id, {ok: true, source: 'sent'});
    expect(await errorOf(await answer)).toEqual([
      502,
      'WORKSPACE_SYNC_FAILED',
      'Workspace taxes did not say how it synced',
    ]);
  });

  it('come before a later sync, which waits for its turn', async () => {
    const source = podCommands.requestSource(workspace.id, 'taxes', SOURCE);
    const {id: sourceId} = await takeCommand();
    const answer = sync();
    // More than the time that a pod has to ask for a sync
    await sleep(300);
    expect(await isOpen(answer)).toBe(true);

    await sendResult(sourceId, {ok: true, source: 'sent'});
    await source;
    const command = await takeCommand();
    expect(command.type).toBe('sync');
    await sendResult(command.id);
    expect((await answer).status).toBe(200);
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
    const answer = sync();
    const {id} = PodCommandSchema.parse(await (await second).json());
    await sendResult(id);
    expect((await answer).status).toBe(200);
  });

  it('only get the commands of their workspace, and only end those', async () => {
    const other = await startWorkspace('other');
    const otherPoll = poll(other.token);
    const answer = sync();
    const {id} = await takeCommand();

    expect(await isOpen(otherPoll)).toBe(true);
    expect((await sendResult(id, RESULT, other.token)).status).toBe(404);
    expect((await sendResult('0197f3a0-0000-7000-8000-000000000009')).status).toBe(404);
    expect(await isOpen(answer)).toBe(true);

    await sendResult(id);
    expect((await answer).status).toBe(200);
  });

  it('are refused with an invalid result', async () => {
    const answer = sync();
    const {id} = await takeCommand();

    expect(await errorOf(await sendResult(id, {ok: true}))).toEqual([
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

    // It would wait for the result of a pod that got it
    expect((await sync()).status).toBe(503);
  });

  it('the server can close once the syncs have, although pods wait', async () => {
    const socket = await openPoll();
    const answer = text(socket);

    podCommands.close();
    server.close();
    await once(server, 'close');

    expect(await answer).toMatch(/^HTTP\/1.1 204 .*\r\nconnection: close\r\n/is);
  });
});

describe('the end of a workspace', () => {
  it('ends its sync and the request of its pod when it is removed', async () => {
    const other = await startWorkspace('other');
    const otherPoll = poll(other.token);
    const waiting = poll();
    expect(await isOpen(waiting)).toBe(true);
    await manager.remove('taxes');

    expect((await waiting).status).toBe(204);
    expect((await poll()).status).toBe(401);
    expect((await sync()).status).toBe(409);
    expect(await isOpen(otherPoll)).toBe(true);
  });

  it('refuses the sync that runs', async () => {
    const answer = sync();
    await takeCommand();

    await manager.remove('taxes');

    expect(await errorOf(await answer)).toEqual([
      409,
      'WORKSPACE_NOT_RUNNING',
      'Workspace taxes stopped',
    ]);
  });

  it('ends its sync and the request of its pod when it falls asleep', async () => {
    const other = await startWorkspace('other');
    const waiting = poll(other.token);
    expect(await isOpen(waiting)).toBe(true);
    const answer = sync();
    await takeCommand();

    await manager.sleep('taxes');
    await manager.sleep('other');

    expect(await errorOf(await answer)).toEqual([
      409,
      'WORKSPACE_NOT_RUNNING',
      'Workspace taxes stopped',
    ]);
    expect((await waiting).status).toBe(204);
    expect((await poll()).status).toBe(401);
  });

  it('refuses the sync that runs when it fails', async () => {
    const answer = sync();
    await takeCommand();
    const {rows} = await sql.query('SELECT id, version, state FROM "Workspace"');

    await markWorkspaceFailed(database, rows[0], 'Pod disappeared', {
      ...NO_LISTENERS,
      onWorkspaceFailed({workspaceId}) {
        podCommands.revokeWorkspace(workspaceId);
      },
    });

    expect((await answer).status).toBe(409);
  });
});

describe('the end of the API', () => {
  it('ends the syncs and requests that run, and refuses others', async () => {
    const other = await startWorkspace('other');
    const waiting = poll(other.token);
    const answer = sync();
    await takeCommand();
    expect(await isOpen(waiting)).toBe(true);

    podCommands.close();

    for (const response of [await waiting, await poll()]) {
      expect(response.status).toBe(204);
      expect(response.headers.get('connection')).toBe('close');
    }
    const refused = [503, 'WORKSPACE_UNREACHABLE', 'Sofa is restarting. Try again'];
    expect(await errorOf(await answer)).toEqual(refused);
    expect(await errorOf(await sync())).toEqual(refused);
  });
});
