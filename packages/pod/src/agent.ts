import {once} from 'node:events';
import {chmodSync, rmSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {
  type AgentState,
  AgentStateSchema,
  SshEd25519PublicKeySchema,
  type WorkspaceReport,
} from '@sofa/contract';
import {z} from 'zod';
import type {AgentMessage, Readiness, TabState} from './protocol.ts';

/** A line that `sofa-agent` receives. */
export const AgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state'),
    state: AgentStateSchema,
    waitingFor: z.string().optional(),
  }),
  z.object({
    type: z.literal('ready'),
    sshHostPublicKey: SshEd25519PublicKeySchema.optional(),
  }),
]) satisfies z.ZodType<AgentMessage>;

/** The states of a tab, from the one that needs the user most. */
const STATES_BY_URGENCY: readonly AgentState[] = [
  'waiting',
  'error',
  'done',
  'working',
  'background',
  'idle',
];

const IDLE: TabState = {state: 'idle'};

interface AgentOptions {
  socketPath: string;
  /** Sends a report to the control plane. */
  sendReport: (report: WorkspaceReport) => Promise<void>;
  /** The time to wait after a change for others that follow it. */
  debounceMs?: number;
  /** The time to wait after a report before the next one, when nothing changes. */
  heartbeatMs?: number;
  /** The time to wait before another try, when a report fails. */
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
  /** The controller that ends the wait for the next report. */
  private wait = new AbortController();

  constructor({
    socketPath,
    sendReport,
    debounceMs = 200,
    heartbeatMs = 60_000,
    retryMs = 5_000,
  }: AgentOptions) {
    this.options = {socketPath, sendReport, debounceMs, heartbeatMs, retryMs};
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
      void this.reportForever(message);
    }
  }

  /** Reports soon if the most urgent state is another one than reported. */
  private onChange(): void {
    const {state, waitingFor} = this.mostUrgentTab();
    if (state !== this.reported.state || waitingFor !== this.reported.waitingFor) {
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
  private async reportForever({sshHostPublicKey}: Readiness): Promise<void> {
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
          sshHostPublicKey,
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
      headers: {'authorization': `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`The control plane answered HTTP ${response.status}`);
    }
  };
}
