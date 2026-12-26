import {once} from 'node:events';
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {type AddressInfo, createConnection, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import {setTimeout as sleep} from 'node:timers/promises';
import type {GitCredentialRequest, GitCredentialResponse, WorkspaceReport} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished} from 'vitest';
import {Agent, ControlPlaneError, createCredentialGetter, createReporter} from './agent.ts';
import {AgentConnection, requestGitCredential, sendReady} from './agent-connection.ts';
import type {ReloadAck, TabState} from './protocol.ts';

const CREDENTIAL: GitCredentialResponse = {
  username: 'x-access-token',
  password: 'ghs_secret',
  expiresAt: '2026-12-25T11:00:00Z',
};

let directory: string;
let socketPath: string;
let reports: WorkspaceReport[];
let sendReport: (report: WorkspaceReport) => Promise<void>;
let getGitCredential: (request: GitCredentialRequest) => Promise<GitCredentialResponse>;
let agent: Agent;
let readyCount: number;
const connections: Array<{close(): void}> = [];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  socketPath = join(directory, 'agent.sock');
  reports = [];
  readyCount = 0;
  sendReport = () => Promise.resolve();
  getGitCredential = () => Promise.resolve(CREDENTIAL);
  agent = createAgent();
  await agent.listen();
});

afterEach(() => {
  for (const connection of connections.splice(0)) {
    connection.close();
  }
  agent.close();
  rmSync(directory, {recursive: true});
});

function createAgent({heartbeatMs = 60_000} = {}): Agent {
  return new Agent({
    socketPath,
    async sendReport(report) {
      reports.push(report);
      await sendReport(report);
    },
    getGitCredential: request => getGitCredential(request),
    onReady() {
      readyCount++;
    },
    debounceMs: 30,
    reloadTimeoutMs: 200,
    retryMs: 50,
    heartbeatMs,
  });
}

/** Opens a Pi tab with this state, which gives a request to reload to `onReloadRequest`. */
function openTab(
  state: TabState['state'],
  waitingFor?: string,
  onReloadRequest: (syncId: string, tab: AgentConnection) => void = () => undefined,
): AgentConnection {
  const connection = new AgentConnection(
    socketPath,
    {state, waitingFor},
    {
      onReloadRequest(syncId) {
        onReloadRequest(syncId, connection);
      },
    },
  );
  connections.push(connection);
  return connection;
}

async function connectRaw(): Promise<Socket> {
  const socket = createConnection(socketPath);
  connections.push({
    close() {
      socket.destroy();
    },
  });
  await once(socket, 'connect');
  return socket;
}

function reportedStates() {
  return reports.map(({agentState}) => agentState);
}

function lastReport() {
  return reports.at(-1);
}

it('only lets this user connect', () => {
  expect(statSync(socketPath).mode & 0o777).toBe(0o600);
});

it('replaces a socket left by an earlier process', async () => {
  agent.close();
  writeFileSync(socketPath, '');

  agent = createAgent();
  await agent.listen();
  await sendReady(socketPath);

  await expect.poll(reportedStates).toEqual(['idle']);
});

it('reports nothing before the workspace is ready', async () => {
  openTab('working');
  await sleep(100);
  expect(reports).toEqual([]);

  await sendReady(socketPath);

  await expect
    .poll(() => reports)
    .toEqual([{ready: true, agentState: 'working', waitingFor: null, activity: true}]);
});

it('says once that the workspace is ready', async () => {
  openTab('working');
  await sleep(50);
  expect(readyCount).toBe(0);

  await sendReady(socketPath);
  await sendReady(socketPath);

  expect(readyCount).toBe(1);
});

it('repeats the host key of the SSH server in each report', async () => {
  const sshHostPublicKey =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';

  await sendReady(socketPath, {sshHostPublicKey});
  await expect.poll(reportedStates).toEqual(['idle']);
  openTab('working');
  await expect.poll(reportedStates).toEqual(['idle', 'working']);

  expect(reports.map(report => report.sshHostPublicKey)).toEqual([
    sshHostPublicKey,
    sshHostPublicKey,
  ]);
});

describe('once the workspace is ready', () => {
  beforeEach(async () => {
    await sendReady(socketPath);
    await expect
      .poll(() => reports)
      .toEqual([{ready: true, agentState: 'idle', waitingFor: null, activity: false}]);
  });

  it('reports the most urgent tab', async () => {
    const states = ['background', 'working', 'done', 'error', 'waiting'] as const;
    for (const state of states) {
      openTab(state, state === 'waiting' ? 'Deploy?' : undefined);
      await expect.poll(() => lastReport()?.agentState).toBe(state);
    }
    expect(lastReport()).toMatchObject({waitingFor: 'Deploy?'});

    openTab('idle');
    openTab('working');
    await sleep(100);
    expect(reportedStates()).toEqual(['idle', ...states]);
  });

  it('forgets a tab whose process ends, however it ends', async () => {
    const waiting = openTab('waiting', 'Deploy?');
    openTab('background');
    await expect.poll(() => lastReport()?.agentState).toBe('waiting');

    waiting.close();

    await expect.poll(lastReport).toMatchObject({agentState: 'background', waitingFor: null});
  });

  it('reports a burst of changes once', async () => {
    const tab = openTab('working');
    await expect.poll(() => lastReport()?.agentState).toBe('working');

    for (const state of ['waiting', 'working', 'error', 'working', 'done'] as const) {
      tab.send({state});
    }

    await expect.poll(reportedStates).toEqual(['idle', 'working', 'done']);
    await sleep(100);
    expect(reports).toHaveLength(3);
  });

  it('reports changes one after the other', async () => {
    const first = Promise.withResolvers<void>();
    sendReport = () => first.promise;
    const tab = openTab('working');
    await expect.poll(reportedStates).toEqual(['idle', 'working']);

    tab.send({state: 'done'});
    await sleep(100);
    expect(reports).toHaveLength(2);
    first.resolve();

    await expect.poll(reportedStates).toEqual(['idle', 'working', 'done']);
  });

  it('tries again when a report fails', async () => {
    let failures = 2;
    sendReport = async () => {
      if (failures > 0) {
        failures--;
        throw new Error('No answer');
      }
    };

    openTab('working');

    await expect.poll(reportedStates).toEqual(['idle', 'working', 'working', 'working']);
    await sleep(100);
    expect(reports).toHaveLength(4);
  });

  it.each(['invalid', '{"type": "state", "state": "asleep"}', '[]', ''])(
    'ignores the message %j',
    async line => {
      const socket = await connectRaw();

      socket.write(`${line}\n{"type": "state", "state": "working", "addedLater": 1}\n`);

      await expect.poll(reportedStates).toEqual(['idle', 'working']);
    },
  );
});

it('reports regularly when nothing changes', async () => {
  agent.close();
  agent = createAgent({heartbeatMs: 20});
  await agent.listen();
  openTab('working');
  await sendReady(socketPath);

  await expect.poll(() => reports.length).toBeGreaterThan(3);
  expect(lastReport()).toEqual({
    ready: true,
    agentState: 'working',
    waitingFor: null,
    activity: true,
  });
});

describe('reloadTabs', () => {
  const noTabs = {reloaded: 0, deferred: 0, timedOut: 0};

  /** Opens a tab that answers a request to reload with this status. */
  function openAnsweringTab(status: ReloadAck['status']): void {
    openTab('idle', undefined, (syncId, tab) => {
      tab.acknowledgeReload({syncId, status}, () => undefined);
    });
  }

  /** Waits until the agent knows all tabs, of which one works. */
  async function waitForTabs(): Promise<void> {
    await sleep(50);
    openTab('working', undefined, (syncId, tab) => {
      tab.acknowledgeReload({syncId, status: 'deferred'}, () => undefined);
    });
    await sendReady(socketPath);
    await expect.poll(() => lastReport()?.agentState).toBe('working');
  }

  it('does not wait without tabs, and asks no other process', async () => {
    const other = await connectRaw();
    const received: unknown[] = [];
    other.on('data', chunk => {
      received.push(chunk);
    });
    const startedAt = performance.now();

    expect(await agent.reloadTabs('a')).toEqual(noTabs);

    expect(performance.now() - startedAt).toBeLessThan(100);
    await sleep(50);
    expect(received).toEqual([]);
  });

  it('counts the answers, and does not wait once it has them all', async () => {
    openAnsweringTab('reloading');
    openAnsweringTab('reloading');
    openAnsweringTab('deferred');
    await waitForTabs();
    const startedAt = performance.now();

    expect(await agent.reloadTabs('a')).toEqual({reloaded: 2, deferred: 2, timedOut: 0});
    expect(performance.now() - startedAt).toBeLessThan(150);
  });

  it('counts the tabs that do not answer in time, even if they answered another sync', async () => {
    openTab('idle');
    openTab('idle', undefined, (_syncId, tab) => {
      tab.acknowledgeReload({syncId: 'earlier', status: 'reloading'}, () => undefined);
    });
    await waitForTabs();

    expect(await agent.reloadTabs('a')).toEqual({reloaded: 0, deferred: 1, timedOut: 2});
  });

  it('leaves out the tabs that close, but not their answer', async () => {
    openTab('idle', undefined, (_syncId, tab) => {
      tab.close();
    });
    openTab('idle', undefined, (syncId, tab) => {
      tab.acknowledgeReload({syncId, status: 'reloading'}, () => {
        tab.close();
      });
    });
    await waitForTabs();
    const startedAt = performance.now();

    expect(await agent.reloadTabs('a')).toEqual({reloaded: 1, deferred: 1, timedOut: 0});
    expect(performance.now() - startedAt).toBeLessThan(150);
  });
});

describe('Git credentials', () => {
  async function readLine(socket: Socket): Promise<unknown> {
    const [chunk] = await once(socket, 'data');
    return JSON.parse(String(chunk));
  }

  it('come from the control plane, even before the workspace is ready', async () => {
    const requests: GitCredentialRequest[] = [];
    getGitCredential = async request => {
      requests.push(request);
      return CREDENTIAL;
    };

    expect(await requestGitCredential(socketPath, {host: 'github.com', path: 'a/b'})).toEqual(
      CREDENTIAL,
    );
    expect(await requestGitCredential(socketPath, {host: 'github.com'})).toEqual(CREDENTIAL);

    expect(requests).toEqual([{host: 'github.com', path: 'a/b'}, {host: 'github.com'}]);
    expect(reports).toEqual([]);
  });

  it('do not make a process that asks for one a tab', async () => {
    openTab('working');
    await sendReady(socketPath);
    await expect.poll(reportedStates).toEqual(['working']);
    getGitCredential = () => Promise.reject(new Error('No answer'));

    await expect(requestGitCredential(socketPath, {host: 'github.com'})).rejects.toThrow();
    (await connectRaw()).destroy();

    await sleep(100);
    expect(reports).toHaveLength(1);
  });

  it.each([
    [new ControlPlaneError('FORBIDDEN', 'No access'), 'FORBIDDEN', 'No access'],
    [new TypeError('fetch'), 'CONTROL_PLANE_UNAVAILABLE', 'The control plane did not answer'],
  ])('answer with the error %s', async (error, code, message) => {
    getGitCredential = () => Promise.reject(error);
    const socket = await connectRaw();

    socket.write('{"type": "git-credential", "host": "github.com"}\n');

    expect(await readLine(socket)).toEqual({ok: false, code, message});
  });

  it.each([
    'invalid',
    '{"type": "git-credential"}',
    '{"type": "git-credential", "host": ""}',
    '{"type": "git-credential", "host": "github.com", "path": ""}',
  ])('refuse the request %s', async line => {
    const socket = await connectRaw();

    socket.write(`${line}\n`);

    expect(await readLine(socket)).toEqual({
      ok: false,
      code: 'INVALID_MESSAGE',
      message: 'Invalid message to sofa-agent',
    });
  });

  it('survive a process that leaves before the answer', async () => {
    const answer = Promise.withResolvers<GitCredentialResponse>();
    getGitCredential = () => answer.promise;
    const leaving = requestGitCredential(socketPath, {host: 'github.com'}, {timeoutMs: 30});
    await expect(leaving).rejects.toThrow('sofa-agent did not answer');

    answer.resolve(CREDENTIAL);

    expect(await requestGitCredential(socketPath, {host: 'github.com'})).toEqual(CREDENTIAL);
  });

  it('are refused to a process that waits when the agent stops', async () => {
    const asked = Promise.withResolvers<void>();
    getGitCredential = () => {
      asked.resolve();
      return new Promise(() => undefined);
    };
    const waiting = requestGitCredential(socketPath, {host: 'github.com'});
    waiting.catch(() => undefined);
    await asked.promise;

    agent.close();

    await expect(waiting).rejects.toThrow('sofa-agent');
  });
});

describe('AgentConnection', () => {
  it('connects again, and sends its current state', async () => {
    const tab = openTab('working');
    await sendReady(socketPath);
    await expect.poll(() => lastReport()?.agentState).toBe('working');
    agent.close();
    tab.send({state: 'done'});

    reports = [];
    agent = createAgent();
    await agent.listen();
    await sendReady(socketPath);

    await expect.poll(() => lastReport()?.agentState).toBe('done');
  });
});

/** Starts a control plane that gives every request the answer that `answer` returns. */
async function startControlPlane(
  requests: unknown[],
  answer: () => {status: number; body: string},
): Promise<string> {
  const server = createServer(async (request, response) => {
    const {method, url, headers} = request;
    requests.push({method, url, token: headers.authorization, body: await json(request)});
    const {status, body} = answer();
    response.writeHead(status).end(body);
  });
  server.listen(0, 'localhost');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  return `http://localhost:${port}`;
}

describe('createCredentialGetter', () => {
  it('asks as the workspace, for the repo only', async () => {
    const requests: unknown[] = [];
    const url = await startControlPlane(requests, () => ({
      status: 200,
      body: JSON.stringify({...CREDENTIAL, addedLater: 1}),
    }));

    const credential = await createCredentialGetter(url, 'secret')({host: 'github.com', path: 'a'});

    expect(credential).toEqual(CREDENTIAL);
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/internal/git-credential',
        token: 'Bearer secret',
        body: {host: 'github.com', path: 'a'},
      },
    ]);
  });

  it.each([
    [403, '{"error": {"code": "FORBIDDEN", "message": "No access"}}', 'FORBIDDEN', 'No access'],
    [502, 'Bad gateway', 'CONTROL_PLANE_ERROR', 'The control plane answered HTTP 502'],
    [
      200,
      '{"password": "ghs_secret"}',
      'CONTROL_PLANE_ERROR',
      'The control plane answered without a valid credential',
    ],
  ])('fails when the answer is HTTP %i %s', async (status, body, code, message) => {
    const url = await startControlPlane([], () => ({status, body}));

    await expect(createCredentialGetter(url, 'secret')({host: 'github.com'})).rejects.toMatchObject(
      {name: 'ControlPlaneError', code, message},
    );
  });
});

describe('createReporter', () => {
  it('sends the report with the token, and fails when it is refused', async () => {
    const requests: unknown[] = [];
    let status = 200;
    const url = await startControlPlane(requests, () => ({status, body: '{}'}));
    const send = createReporter(url, 'secret');
    const report: WorkspaceReport = {ready: true, agentState: 'idle'};

    await send(report);
    status = 401;
    await expect(send(report)).rejects.toThrow('HTTP 401');

    const request = {method: 'POST', url: '/internal/report', token: 'Bearer secret', body: report};
    expect(requests).toEqual([request, request]);
  });
});
