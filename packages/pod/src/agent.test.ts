import {once} from 'node:events';
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {type AddressInfo, createConnection, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {text} from 'node:stream/consumers';
import {setTimeout as sleep} from 'node:timers/promises';
import type {
  GitCredentialRequest,
  GitCredentialResponse,
  WorkspaceMessage,
  WorkspaceReport,
} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {Agent, ControlPlaneError, createControlPlaneClient} from './agent.ts';
import {
  AgentConnection,
  ensureProviderTokens,
  requestGitCredential,
  sendJobResult,
  sendReady,
} from './agent-connection.ts';
import {type DeliveryRequest, encodeMessage, type ReloadAck, type TabState} from './protocol.ts';

const CREDENTIAL: GitCredentialResponse = {
  username: 'x-access-token',
  password: 'ghs_secret',
  expiresAt: '2026-12-25T11:00:00Z',
};

let directory: string;
let socketPath: string;
let reports: WorkspaceReport[];
let sendReport: (report: WorkspaceReport) => Promise<void>;
/** The messages that wait, and the IDs of those that were acknowledged. */
let messages: WorkspaceMessage[];
let acknowledged: string[];
let ackMessage: () => Promise<void>;
/** The time of the last key press, or null if tmux does not answer. */
let activitySec: number | null;
let getGitCredential: (request: GitCredentialRequest) => Promise<GitCredentialResponse>;
let syncTokens: () => Promise<void>;
let agent: Agent;
let readyCount: number;
const connections: Array<{close(): void}> = [];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  socketPath = join(directory, 'agent.sock');
  reports = [];
  readyCount = 0;
  sendReport = () => Promise.resolve();
  messages = [];
  acknowledged = [];
  ackMessage = () => Promise.resolve();
  activitySec = null;
  getGitCredential = () => Promise.resolve(CREDENTIAL);
  syncTokens = () => Promise.resolve();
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

function createAgent({heartbeatMs = 60_000, pollMs = 60_000} = {}): Agent {
  return new Agent({
    socketPath,
    controlPlane: {
      async sendReport(report) {
        reports.push(report);
        await sendReport(report);
      },
      listMessages: () => Promise.resolve([...messages]),
      async ackMessage(id) {
        await ackMessage();
        acknowledged.push(id);
        messages = messages.filter(message => message.id !== id);
      },
      getGitCredential: request => getGitCredential(request),
    },
    readActivitySec: () => activitySec,
    onReady() {
      readyCount++;
    },
    syncTokens: () => syncTokens(),
    pollMs,
    ackTimeoutMs: 100,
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

/** Replaces the agent with one that looks for key presses and messages all the time. */
async function restartWithFastPoll(): Promise<void> {
  agent.close();
  agent = createAgent({pollMs: 20});
  await agent.listen();
}

describe('activity', () => {
  beforeEach(restartWithFastPoll);

  function reportedActivity() {
    return reports.map(({activity}) => activity);
  }

  function reportedUserActivity() {
    return reports.map(({userActivity}) => userActivity);
  }

  it('is reported after key presses only, not after the start of tmux', async () => {
    activitySec = 1_000;
    await sendReady(socketPath);
    await expect.poll(reportedActivity).toEqual([false]);
    await sleep(100);
    expect(reports).toHaveLength(1);
    expect(reports[0]).not.toHaveProperty('userActivity');

    activitySec = 1_001;
    await expect.poll(reportedActivity).toEqual([false, true]);
    await sleep(100);
    expect(reports).toHaveLength(2);

    activitySec = 1_002;
    await expect.poll(reportedActivity).toEqual([false, true, true]);
    expect(reportedUserActivity()).toEqual([undefined, true, true]);
  });

  it('is not that of the user when tmux first answers late, or during a report', async () => {
    const answered = Promise.withResolvers<void>();
    sendReport = () => answered.promise;
    await sendReady(socketPath);
    await expect.poll(reportedActivity).toEqual([false]);

    activitySec = 1_000;
    await sleep(60);
    answered.resolve();
    openTab('working');
    await expect.poll(reportedActivity).toEqual([false, true]);
    expect(reportedUserActivity()).toEqual([undefined, undefined]);

    activitySec = 1_001;
    await expect.poll(reportedUserActivity).toEqual([undefined, undefined, true]);
  });

  it('is not new again after tmux did not answer', async () => {
    activitySec = 1_000;
    await sendReady(socketPath);
    await expect.poll(reportedActivity).toEqual([false]);
    activitySec = 1_001;
    await expect.poll(reportedActivity).toEqual([false, true]);

    activitySec = null;
    await sleep(60);
    activitySec = 1_001;
    await sleep(60);

    expect(reports).toHaveLength(2);
  });

  it('is reported again when a report fails', async () => {
    activitySec = 1_000;
    await sendReady(socketPath);
    await expect.poll(reportedActivity).toEqual([false]);
    let failures = 1;
    sendReport = async () => {
      if (failures > 0) {
        failures--;
        throw new Error('No answer');
      }
    };

    activitySec = 1_001;

    await expect.poll(reportedUserActivity).toEqual([undefined, true, true]);
    await sleep(100);
    expect(reports).toHaveLength(3);
  });

  it.each(['working', 'background'] as const)(
    'continues while a tab is %s, although another one is more urgent',
    async state => {
      openTab('done');
      await sendReady(socketPath);
      await expect.poll(reportedActivity).toEqual([false]);

      const active = openTab(state);
      await expect.poll(reportedActivity).toEqual([false, true]);
      active.send({state: 'idle'});
      await expect.poll(reportedActivity).toEqual([false, true, false]);

      expect(reportedStates()).toEqual(['done', 'done', 'done']);
    },
  );
});

it('does not report when only the first tab changes', async () => {
  const first = new AgentConnection(socketPath, {state: 'done', primary: true});
  connections.push(first);
  await sendReady(socketPath);
  await expect.poll(reportedStates).toEqual(['done']);

  openTab('done');
  // Until it is connected
  await sleep(50);
  first.close();

  await sleep(100);
  expect(reports).toHaveLength(1);
});

describe('messages', () => {
  function message(id: string): WorkspaceMessage {
    const createdAt = '2026-12-25T10:00:00.000Z';
    return {id, workspaceId: 'taxes', text: `Do ${id}`, deliveredAt: null, createdAt};
  }

  /** Opens a tab that answers each message with `answer`, or not at all for null. Returns what it gets. */
  function openAnsweringTab(
    answer: (directive: DeliveryRequest) => boolean | null,
    primary?: boolean,
  ): DeliveryRequest[] {
    const received: DeliveryRequest[] = [];
    // Not an AgentConnection, which always answers
    const socket = createConnection(socketPath);
    connections.push({
      close() {
        socket.destroy();
      },
    });
    socket.write(encodeMessage({type: 'state', state: 'idle', primary}));
    createInterface({input: socket}).on('line', line => {
      const directive: DeliveryRequest = JSON.parse(line);
      received.push(directive);
      const ok = answer(directive);
      if (ok !== null) {
        socket.write(encodeMessage({type: 'message-ack', id: directive.id, ok}));
      }
    });
    return received;
  }

  function ids(directives: DeliveryRequest[]): string[] {
    return directives.map(({id}) => id);
  }

  it('are given to a tab that connects, in order, before the workspace is ready', async () => {
    messages = [message('a'), message('b')];

    const received = openAnsweringTab(() => true);

    await expect.poll(() => acknowledged).toEqual(['a', 'b']);
    expect(received).toEqual([
      {type: 'deliver-message', id: 'a', text: 'Do a'},
      {type: 'deliver-message', id: 'b', text: 'Do b'},
    ]);
    expect(reports).toEqual([]);
  });

  it('that come later are given to the first tab, or else to the oldest', async () => {
    await restartWithFastPoll();
    const oldest = openAnsweringTab(() => true);
    messages = [message('a')];
    await expect.poll(() => acknowledged).toEqual(['a']);
    const other = openAnsweringTab(() => true);
    const first = openAnsweringTab(() => true, /* primary= */ true);
    // Until all are connected
    await sleep(50);

    messages = [message('b')];

    await expect.poll(() => acknowledged).toEqual(['a', 'b']);
    expect([oldest, other, first].map(tab => ids(tab))).toEqual([['a'], [], ['b']]);
  });

  it('are given to the first tab as soon as it connects', async () => {
    openAnsweringTab(() => false);
    await sleep(50);
    messages = [message('a')];

    openAnsweringTab(() => true, /* primary= */ true);

    await expect.poll(() => acknowledged).toEqual(['a']);
  });

  it.each([
    ['refuses it', false],
    ['does not answer', null],
  ])('wait behind one until the tab no longer %s', async (_name, refusal) => {
    await restartWithFastPoll();
    messages = [message('a'), message('b')];
    let isRefusing = true;

    const received = openAnsweringTab(() => (isRefusing ? refusal : true));

    await expect.poll(() => received.length).toBeGreaterThan(1);
    expect(new Set(ids(received))).toEqual(new Set(['a']));
    expect(acknowledged).toEqual([]);
    isRefusing = false;
    await expect.poll(() => acknowledged).toEqual(['a', 'b']);
    expect(received.at(-1)?.id).toBe('b');
  });

  it('wait behind one that could not be acknowledged, which is given again', async () => {
    await restartWithFastPoll();
    messages = [message('a'), message('b')];
    let failures = 1;
    ackMessage = async () => {
      if (failures > 0) {
        failures--;
        throw new Error('No answer');
      }
    };

    const received = openAnsweringTab(() => true);

    await expect.poll(() => acknowledged).toEqual(['a', 'b']);
    expect(ids(received)).toEqual(['a', 'a', 'b']);
  });

  it('do not wait for a tab that closes before it answers', async () => {
    messages = [message('a')];
    const socket = await connectRaw();
    socket.write('{"type": "state", "state": "idle"}\n');
    await once(createInterface({input: socket}), 'line');

    socket.destroy();
    // Before the time to answer is over
    await sleep(50);
    openAnsweringTab(() => true);

    await expect.poll(() => acknowledged, {timeout: 500}).toEqual(['a']);
  });

  it('are not acknowledged by another tab, or with another ID', async () => {
    messages = [message('a')];
    openAnsweringTab(() => null, /* primary= */ true);
    await sleep(30);
    const other = await connectRaw();

    other.write(encodeMessage({type: 'message-ack', id: 'a', ok: true}));
    other.write(encodeMessage({type: 'message-ack', id: 'b', ok: true}));

    await sleep(150);
    expect(acknowledged).toEqual([]);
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

describe('the result of a job', () => {
  const failure = {status: 'failed', reason: 'Pi failed'} as const;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is the last report, after the one that runs', async () => {
    const first = Promise.withResolvers<void>();
    sendReport = () => first.promise;
    const tab = openTab('working');
    await sendReady(socketPath);
    await expect.poll(() => reports).toHaveLength(1);

    let isAcknowledged = false;
    const sent = sendJobResult(socketPath, {status: 'succeeded'}).then(() => {
      isAcknowledged = true;
    });
    await sleep(100);
    expect(reports).toHaveLength(1);
    expect(isAcknowledged).toBe(false);
    first.resolve();
    await sent;

    const result = {ready: true, agentState: 'done', jobResult: {status: 'succeeded'}};
    expect(reports.slice(1)).toEqual([result]);
    tab.send({state: 'idle'});
    await sleep(100);
    expect(reports).toHaveLength(2);
  });

  it('is reported at once, even if the report before it failed', async () => {
    agent.close();
    agent = createAgent();
    await agent.listen();
    sendReport = ({jobResult}) =>
      jobResult ? Promise.resolve() : Promise.reject(new Error('No answer'));
    await sendReady(socketPath);
    await expect.poll(() => reports.length).toBeGreaterThan(0);

    await sendJobResult(socketPath, failure);

    expect(lastReport()).toEqual({ready: true, agentState: 'error', jobResult: failure});
  });

  it('is reported although the workspace was never ready', async () => {
    await sendJobResult(socketPath, failure);

    expect(reports).toEqual([{ready: true, agentState: 'error', jobResult: failure}]);
    expect(readyCount).toBe(0);
  });

  it.each([null, 500, 503])('is tried again after the status %j', async status => {
    let failures = 2;
    sendReport = async () => {
      if (failures-- > 0) {
        throw status === null
          ? new Error('No answer')
          : new ControlPlaneError('INTERNAL_ERROR', 'Internal error', status);
      }
    };

    await sendJobResult(socketPath, failure);

    expect(reports).toHaveLength(3);
  });

  it('has arrived when the token no longer works', async () => {
    sendReport = () => Promise.reject(new ControlPlaneError('UNAUTHORIZED', 'Revoked', 401));

    await sendJobResult(socketPath, failure);

    expect(reports).toHaveLength(1);
  });

  it.each([400, 404, 422])('is refused at once with the status %i', async status => {
    sendReport = () => Promise.reject(new ControlPlaneError('REFUSED', 'Refused', status));

    await expect(sendJobResult(socketPath, failure)).rejects.toThrow('Refused');

    await sleep(100);
    expect(reports).toHaveLength(1);
  });

  it('fails when the agent stops before the control plane has it', async () => {
    sendReport = () => new Promise(() => undefined);
    const failed = expect(sendJobResult(socketPath, failure)).rejects.toThrow('sofa-agent stopped');
    await expect.poll(() => reports).toHaveLength(1);

    agent.close();

    await failed;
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
  const message: WorkspaceMessage = {
    id: 'a',
    workspaceId: 'taxes',
    text: 'Do it',
    deliveredAt: null,
    createdAt: '2026-12-25T10:00:00.000Z',
  };

  it('answers whether Pi has a message', async () => {
    messages = [message];
    await restartWithFastPoll();
    const answers = [false, true];

    connections.push(
      new AgentConnection(socketPath, {state: 'idle'}, {onMessage: () => answers.shift() ?? false}),
    );

    await expect.poll(() => acknowledged).toEqual(['a']);
    expect(answers).toEqual([]);
  });

  it('gets a message with any line separator as it is', async () => {
    const lines = 'one\u2028two\u2029three\r\nfour';
    messages = [{...message, text: lines}];
    const received: string[] = [];

    connections.push(
      new AgentConnection(
        socketPath,
        {state: 'idle'},
        {
          onMessage(_id, text) {
            received.push(text);
            return true;
          },
        },
      ),
    );

    await expect.poll(() => acknowledged).toEqual(['a']);
    expect(received).toEqual([lines]);
  });

  it('still has its state after an answer, when it connects again', async () => {
    connections.push(
      new AgentConnection(socketPath, {state: 'working', primary: true}, {onMessage: () => true}),
    );
    messages = [message];
    await restartWithFastPoll();
    await expect.poll(() => acknowledged).toEqual(['a']);

    agent.close();
    reports = [];
    agent = createAgent();
    await agent.listen();
    await sendReady(socketPath);

    await expect.poll(() => lastReport()?.agentState).toBe('working');
  });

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
    requests.push({method, url, token: headers.authorization, body: await text(request)});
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

describe('getGitCredential of the control plane', () => {
  it('asks as the workspace, for the repo only', async () => {
    const requests: unknown[] = [];
    const url = await startControlPlane(requests, () => ({
      status: 200,
      body: JSON.stringify({...CREDENTIAL, addedLater: 1}),
    }));

    const client = createControlPlaneClient(url, 'secret');

    const credential = await client.getGitCredential({host: 'github.com', path: 'a'});

    expect(credential).toEqual(CREDENTIAL);
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/internal/git-credential',
        token: 'Bearer secret',
        body: '{"host":"github.com","path":"a"}',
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

    const client = createControlPlaneClient(url, 'secret');

    await expect(client.getGitCredential({host: 'github.com'})).rejects.toMatchObject({
      name: 'ControlPlaneError',
      code,
      message,
    });
  });
});

describe('createControlPlaneClient', () => {
  const message: WorkspaceMessage = {
    id: 'a',
    workspaceId: 'taxes',
    text: 'Do it',
    deliveredAt: null,
    createdAt: '2026-12-25T10:00:00.000Z',
  };

  it('sends each request with the token', async () => {
    const requests: unknown[] = [];
    const url = await startControlPlane(requests, () => ({
      status: 200,
      body: JSON.stringify({ok: true, messages: [{...message, addedLater: 1}]}),
    }));
    const client = createControlPlaneClient(url, 'secret');

    await client.sendReport({ready: true, agentState: 'idle'});
    expect(await client.listMessages()).toEqual([message]);
    await client.ackMessage('a/b');

    const token = 'Bearer secret';
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/internal/report',
        token,
        body: '{"ready":true,"agentState":"idle"}',
      },
      {method: 'GET', url: '/internal/messages', token, body: ''},
      {method: 'POST', url: '/internal/messages/a%2Fb/ack', token, body: ''},
    ]);
  });

  it('fails when a request is refused', async () => {
    const url = await startControlPlane([], () => ({status: 401, body: '{}'}));
    const client = createControlPlaneClient(url, 'secret');

    await expect(client.sendReport({agentState: 'idle'})).rejects.toThrow('HTTP 401');
    await expect(client.listMessages()).rejects.toThrow('HTTP 401');
    await expect(client.ackMessage('a')).rejects.toThrow('HTTP 401');
  });

  it.each(['{}', 'Bad gateway'])('fails when the messages are %j', async body => {
    const url = await startControlPlane([], () => ({status: 200, body}));

    await expect(createControlPlaneClient(url, 'secret').listMessages()).rejects.toThrow();
  });
});

describe('the provider tokens', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockReturnValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('are waited for', async () => {
    const synced = Promise.withResolvers<void>();
    syncTokens = () => synced.promise;
    let isDone = false;

    const waiting = ensureProviderTokens(socketPath).then(() => {
      isDone = true;
    });
    await sleep(50);
    expect(isDone).toBe(false);
    synced.resolve();

    await waiting;
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<void>, string]>([
    ['they do not come', () => Promise.reject(new Error('Down')), 'The control plane did not'],
    ['they take too long', () => new Promise(() => undefined), 'sofa-agent did not answer'],
  ])('only make an error in the log if %s', async (_name, sync, message) => {
    syncTokens = sync;

    await ensureProviderTokens(socketPath, {timeoutMs: 100});

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      'Pi starts without new provider tokens',
      expect.objectContaining({message: expect.stringContaining(message)}),
    );
  });

  it('only make an error in the log without sofa-agent', async () => {
    await ensureProviderTokens(join(directory, 'missing.sock'));

    expect(console.error).toHaveBeenCalledOnce();
  });
});

describe('what Pi said at the end of a run', () => {
  /** Returns the outputs reported so far. */
  const reportedOutputs = () => reports.flatMap(({lastOutput}) => lastOutput ?? []);

  /** Opens a tab, and waits until `sofa-agent` knows it. */
  async function openKnownTab(primary?: boolean): Promise<AgentConnection> {
    const connection = new AgentConnection(socketPath, {state: 'working', primary});
    connections.push(connection);
    await expect.poll(() => lastReport()?.agentState).toBe('working');
    await sleep(50);
    return connection;
  }

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockReturnValue();
    await sendReady(socketPath);
    await expect.poll(reportedStates).toEqual(['idle']);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is reported soon, once, without a change of state', async () => {
    agent.close();
    reports = [];
    agent = createAgent({heartbeatMs: 100});
    await agent.listen();
    await sendReady(socketPath);
    const tab = await openKnownTab(/* primary= */ true);

    tab.sendOutput({text: 'It works', primary: true});

    await expect.poll(reportedOutputs).toEqual(['It works']);
    const count = reports.length;
    await expect.poll(() => reports.length).toBeGreaterThan(count + 1);
    expect(reportedOutputs()).toEqual(['It works']);
    expect(lastReport()).not.toHaveProperty('lastOutput');
    expect(reports.slice(1).every(({agentState}) => agentState === 'working')).toBe(true);
  });

  it('is only that of the first tab while it is open', async () => {
    const first = await openKnownTab(/* primary= */ true);
    const other = await openKnownTab();
    other.sendOutput({text: 'Other'});
    first.sendOutput({text: 'First', primary: true});
    await expect.poll(reportedOutputs).toEqual(['First']);

    first.close();
    await sleep(50);
    other.sendOutput({text: 'Other'});

    await expect.poll(reportedOutputs).toEqual(['First', 'Other']);
  });

  it('is reported again after a failure, unless there is a newer one', async () => {
    const tab = await openKnownTab();
    sendReport = report =>
      report.lastOutput === 'Old' ? Promise.reject(new Error('Down')) : Promise.resolve();
    tab.sendOutput({text: 'Old'});
    await expect.poll(() => reportedOutputs().length).toBeGreaterThan(1);

    tab.sendOutput({text: 'New'});
    await expect.poll(() => reportedOutputs().at(-1)).toBe('New');

    await sleep(150);
    expect(reportedOutputs().filter(output => output === 'New')).toEqual(['New']);
    expect(reportedOutputs().at(-1)).toBe('New');
  });

  it('is kept when it arrives during a report of another one', async () => {
    const tab = await openKnownTab();
    const reported = Promise.withResolvers<void>();
    sendReport = report => (report.lastOutput === 'Old' ? reported.promise : Promise.resolve());
    tab.sendOutput({text: 'Old'});
    await expect.poll(reportedOutputs).toEqual(['Old']);
    tab.sendOutput({text: 'New'});
    await sleep(50);
    reported.resolve();

    await expect.poll(reportedOutputs).toEqual(['Old', 'New']);
  });

  it('does not hold back the states when the control plane refuses it', async () => {
    const tab = await openKnownTab();
    sendReport = ({lastOutput}) =>
      lastOutput === undefined
        ? Promise.resolve()
        : Promise.reject(new ControlPlaneError('VALIDATION_ERROR', 'Unknown field', 400));
    tab.sendOutput({text: 'It works'});
    tab.send({state: 'done'});

    await expect.poll(lastReport).toMatchObject({agentState: 'done'});
    await expect.poll(() => lastReport()?.lastOutput).toBeUndefined();
    expect(reportedOutputs()).toEqual(['It works']);
  });

  it.each(['', ' ', 'a\0b', 'a'.repeat(4_001)])('is ignored when it is %j', async text => {
    const tab = await openKnownTab();
    tab.sendOutput({text});
    tab.send({state: 'done'});

    await expect.poll(() => lastReport()?.agentState).toBe('done');
    expect(reportedOutputs()).toEqual([]);
  });

  it('is not repeated by a new connection', async () => {
    const tab = await openKnownTab();
    agent.close();
    tab.sendOutput({text: 'Lost'});
    reports = [];
    agent = createAgent();
    await agent.listen();
    await sendReady(socketPath);

    await expect.poll(() => lastReport()?.agentState, {timeout: 3_000}).toBe('working');
    expect(reportedOutputs()).toEqual([]);
  });
});
