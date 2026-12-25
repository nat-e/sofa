import {once} from 'node:events';
import {chmodSync, rmSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {
  type AgentState,
  AgentStateSchema,
  ErrorEnvelopeSchema,
  type GitCredentialRequest,
  GitCredentialRequestSchema,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
  SshEd25519PublicKeySchema,
  type WorkspaceReport,
} from '@sofa/contract';
import {z} from 'zod';
import {
  type AgentError,
  type AgentMessage,
  encodeMessage,
  type GitCredentialReply,
  type Readiness,
  type ReloadAck,
  type ReloadRequest,
  type TabState,
} from './protocol.ts';

const REQUEST_TIMEOUT_MS = 10_000;
/** The time a Pi tab has to answer a request to reload. */
const RELOAD_TIMEOUT_MS = 2_000;

/** An error thrown when the control plane refuses a request, with the code it gives. */
export class ControlPlaneError extends Error {
  override readonly name = 'ControlPlaneError';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A line that `sofa-agent` receives. */
export const AgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state'),
    state: AgentStateSchema,
    waitingFor: z.string().optional(),
  }),
  z.object({
    type: z.literal('reload-ack'),
    syncId: z.string(),
    status: z.enum(['reloading', 'deferred']),
  }),
  z.object({
    type: z.literal('ready'),
    sshHostPublicKey: SshEd25519PublicKeySchema.optional(),
  }),
  z.object({type: z.literal('git-credential'), ...GitCredentialRequestSchema.shape}),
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

/** The number of tabs by their answer to a request to reload. */
export interface TabReloads {
  reloaded: number;
  /** The tabs that reload once they are idle. */
  deferred: number;
  timedOut: number;
}

interface AgentOptions {
  socketPath: string;
  /** Sends a report to the control plane. */
  sendReport: (report: WorkspaceReport) => Promise<void>;
  /**
   * Gets a credential from the control plane.
   *
   * @throws {ControlPlaneError} If it refuses.
   */
  getGitCredential: (request: GitCredentialRequest) => Promise<GitCredentialResponse>;
  /** The listener for the end of the workspace's setup. Called once. */
  onReady?: () => void;
  /** The time to wait after a change for others that follow it. */
  debounceMs?: number;
  /** The time to wait after a report before the next one, when nothing changes. */
  heartbeatMs?: number;
  /** The time to wait before another try, when a report fails. */
  retryMs?: number;
  /** The time a tab has to answer a request to reload. */
  reloadTimeoutMs?: number;
}

/**
 * Collects the state of every Pi tab from a Unix socket, and reports the most urgent one: once the
 * workspace is ready, then on each change and regularly. A tab counts for as long as it is connected.
 *
 * Also asks the tabs to reload their config, and gets Git credentials for the pod's other processes,
 * which do not have the workspace's token.
 */
export class Agent {
  /** All the connections, those of tabs included. */
  private readonly sockets = new Set<Socket>();
  private readonly tabs = new Map<Socket, TabState>();
  /** The functions that take a tab's answer to a request to reload, or null if it disconnects. */
  private readonly reloads = new Map<Socket, (ack: ReloadAck | null) => void>();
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
    getGitCredential,
    onReady = () => undefined,
    debounceMs = 200,
    heartbeatMs = 60_000,
    retryMs = 5_000,
    reloadTimeoutMs = RELOAD_TIMEOUT_MS,
  }: AgentOptions) {
    this.options = {
      socketPath,
      sendReport,
      getGitCredential,
      onReady,
      debounceMs,
      heartbeatMs,
      retryMs,
      reloadTimeoutMs,
    };
  }

  /** Creates the socket. Only this user can connect to it. */
  async listen(): Promise<void> {
    const {socketPath} = this.options;
    rmSync(socketPath, {force: true});
    this.server.listen(socketPath);
    await once(this.server, 'listening');
    chmodSync(socketPath, 0o600);
  }

  /** Asks every tab to reload its config, and returns their answers. Leaves out those that close. */
  async reloadTabs(syncId: string): Promise<TabReloads> {
    const answers = await Promise.all(
      [...this.tabs.keys()].map(socket => this.reloadTab(socket, syncId)),
    );
    const count = (answer: (typeof answers)[number]) =>
      answers.filter(other => other === answer).length;
    return {
      reloaded: count('reloading'),
      deferred: count('deferred'),
      timedOut: count('timedOut'),
    };
  }

  private async reloadTab(
    socket: Socket,
    syncId: string,
  ): Promise<ReloadAck['status'] | 'timedOut' | 'closed'> {
    const {promise, resolve} = Promise.withResolvers<ReloadAck['status'] | 'timedOut' | 'closed'>();
    const timer = setTimeout(() => {
      resolve('timedOut');
    }, this.options.reloadTimeoutMs);
    this.reloads.set(socket, ack => {
      // A late answer can be about an earlier sync
      if (ack === null || ack.syncId === syncId) {
        resolve(ack?.status ?? 'closed');
      }
    });
    send(socket, {type: 'reload', syncId});
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.reloads.delete(socket);
    }
  }

  /** Disconnects every process, and stops reporting. */
  close(): void {
    this.isClosed = true;
    this.wait.abort();
    this.server.close();
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', error => {
      console.error('A connection failed', error);
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
      this.reloads.get(socket)?.(null);
      if (this.tabs.delete(socket)) {
        this.onChange();
      }
    });
    const lines = createInterface({input: socket});
    lines.on('line', line => {
      this.receive(socket, line);
    });
    // It repeats the errors of the socket, which would end the process if nothing handled them
    lines.on('error', () => undefined);
  }

  private receive(socket: Socket, line: string): void {
    const message = AgentMessageSchema.safeParse(parseJson(line)).data;
    if (!message) {
      console.error('Ignored an invalid message');
      send(socket, {ok: false, code: 'INVALID_MESSAGE', message: 'Invalid message to sofa-agent'});
    } else if (message.type === 'state') {
      this.tabs.set(socket, message);
      this.onChange();
    } else if (message.type === 'reload-ack') {
      this.reloads.get(socket)?.(message);
    } else if (message.type === 'git-credential') {
      const {host, path} = message;
      void this.answerGitCredential(socket, {host, path});
    } else if (!this.isReady) {
      this.isReady = true;
      this.options.onReady();
      void this.reportForever(message);
    }
  }

  /** Answers a credential request without rejecting, as the process that asks gets the error. */
  private async answerGitCredential(socket: Socket, request: GitCredentialRequest): Promise<void> {
    try {
      send(socket, {ok: true, credential: await this.options.getGitCredential(request)});
    } catch (error) {
      console.error('Could not get a Git credential', error);
      send(socket, toAgentError(error));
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

/** Sends a message to a process, unless it is gone. */
function send(socket: Socket, message: GitCredentialReply | ReloadRequest): void {
  if (socket.writable) {
    socket.write(encodeMessage(message));
  }
}

function toAgentError(error: unknown): AgentError {
  return error instanceof ControlPlaneError
    ? {ok: false, code: error.code, message: error.message}
    : {ok: false, code: 'CONTROL_PLANE_UNAVAILABLE', message: 'The control plane did not answer'};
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
    const response = await post(`${apiUrl}/internal/report`, token, report);
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`The control plane answered HTTP ${response.status}`);
    }
  };
}

/** Returns the function that gets a Git credential, as the workspace with `token`. */
export function createCredentialGetter(
  apiUrl: string,
  token: string,
): AgentOptions['getGitCredential'] {
  return async request => {
    const response = await post(`${apiUrl}/internal/git-credential`, token, request);
    const body = parseJson(await response.text());
    if (!response.ok) {
      const error = ErrorEnvelopeSchema.safeParse(body).data?.error;
      throw new ControlPlaneError(
        error?.code ?? 'CONTROL_PLANE_ERROR',
        error?.message ?? `The control plane answered HTTP ${response.status}`,
      );
    }
    const credential = GitCredentialResponseSchema.safeParse(body).data;
    if (!credential) {
      throw new ControlPlaneError(
        'CONTROL_PLANE_ERROR',
        'The control plane answered without a valid credential',
      );
    }
    return credential;
  };
}

/** Sends JSON to the control plane, as the workspace with `token`. */
export function post(url: string, token: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {'authorization': `Bearer ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}
