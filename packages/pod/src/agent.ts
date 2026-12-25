import {once} from 'node:events';
import {chmodSync, rmSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import type {AgentState, WorkspaceReport} from '@sofa/contract';
import {AgentMessageSchema, type TabState} from './agent-message.ts';

/** The states of a tab, from the one that needs the user most. */
const STATES_BY_URGENCY: readonly AgentState[] = [
  'waiting',
  'error',
  'done',
  'working',
  'background',
  'idle',
];

const IDLE: TabState = {type: 'state', state: 'idle'};

interface AgentOptions {
  socketPath: string;
  /** Sends a report to the control plane. */
  sendReport: (report: WorkspaceReport) => Promise<void>;
  /** How long to wait after a change for others that follow it. */
  debounceMs?: number;
  /** How long to wait after a report before the next one, when nothing changes. */
  heartbeatMs?: number;
  /** How long to wait before another try, when a report fails. */
  retryMs?: number;
}

/**
 * Collects the state of every Pi tab from a Unix socket, and reports the most urgent one: once the
 * workspace is ready, then on each change and regularly. A tab counts for as long as it is connected.
 */
export class Agent {
  private readonly tabs = new Map<Socket, TabState>();
  private readonly server = createServer(socket => {
    this.accept(socket);
  });
  private readonly options: Required<AgentOptions>;
  private reported = IDLE;
  private isReady = false;
  private isClosed = false;
  /** Ends the wait for the next report. */
  private wait = new AbortController();

  constructor(options: AgentOptions) {
    this.options = {debounceMs: 200, heartbeatMs: 60_000, retryMs: 5_000, ...options};
  }

  /** Creates the socket. Only this user can connect to it. */
  async listen(): Promise<void> {
    const {socketPath} = this.options;
    rmSync(socketPath, {force: true});
    this.server.listen(socketPath);
    await once(this.server, 'listening');
    chmodSync(socketPath, 0o600);
  }

  /** Disconnects the tabs, and stops reporting. */
  close(): void {
    this.isClosed = true;
    this.wait.abort();
    this.server.close();
    for (const socket of this.tabs.keys()) {
      socket.destroy();
    }
  }

  private accept(socket: Socket): void {
    socket.on('error', error => {
      console.error('A connection failed', error);
    });
    socket.on('close', () => {
      this.tabs.delete(socket);
      this.onChange();
    });
    createInterface({input: socket}).on('line', line => {
      this.receive(socket, line);
    });
  }

  private receive(socket: Socket, line: string): void {
    const message = AgentMessageSchema.safeParse(parseJson(line)).data;
    if (!message) {
      console.error('Ignored an invalid message');
    } else if (message.type === 'state') {
      this.tabs.set(socket, message);
      this.onChange();
    } else if (!this.isReady) {
      this.isReady = true;
      void this.reportForever();
    }
  }

  /** Reports soon if the most urgent state is another one than reported. */
  private onChange(): void {
    if (!isDeepStrictEqual(this.mostUrgentTab(), this.reported)) {
      this.wait.abort();
    }
  }

  private mostUrgentTab(): TabState {
    const tabs = [...this.tabs.values()];
    for (const state of STATES_BY_URGENCY) {
      const tab = tabs.find(candidate => candidate.state === state);
      if (tab) {
        return tab;
      }
    }
    return IDLE;
  }

  /** Reports one state after the other, so that an older one never arrives last. */
  private async reportForever(): Promise<void> {
    const {sendReport, debounceMs, heartbeatMs, retryMs} = this.options;
    while (!this.isClosed) {
      this.wait = new AbortController();
      this.reported = this.mostUrgentTab();
      const {state, waitingFor} = this.reported;
      let delayMs = heartbeatMs;
      try {
        await sendReport({
          // Repeated, in case the control plane missed the first report
          ready: true,
          agentState: state,
          waitingFor: waitingFor ?? null,
          activity: state === 'working' || state === 'background',
        });
      } catch (error) {
        console.error('Could not report', error);
        delayMs = retryMs;
      }

      const {signal} = this.wait;
      await sleep(delayMs, undefined, {signal}).catch(() => undefined);
      if (signal.aborted) {
        await sleep(debounceMs);
      }
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Returns the function that sends a report to the control plane, as the workspace with `token`. */
export function createReporter(apiUrl: string, token: string): AgentOptions['sendReport'] {
  return async report => {
    const response = await fetch(`${apiUrl}/internal/report`, {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`The control plane answered HTTP ${response.status}`);
    }
  };
}
