import {execFileSync} from 'node:child_process';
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
  type WorkspaceMessage,
  WorkspaceMessageListResponseSchema,
  type WorkspaceReport,
} from '@sofa/contract';
import {z} from 'zod';
import {
  type AgentError,
  type AgentMessage,
  encodeMessage,
  type GitCredentialReply,
  type MessageAck,
  type Readiness,
  type TabDirective,
  type TabState,
} from './protocol.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const TMUX_TIMEOUT_MS = 2_000;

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
    primary: z.boolean().optional(),
  }),
  z.object({type: z.literal('message_ack'), id: z.string(), ok: z.boolean()}),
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

/** The part of all the tabs' states that the control plane needs to know. */
interface Summary {
  state: AgentState;
  waitingFor?: string;
  /** Whether any tab is at work, even if another one is more urgent. */
  hasActiveTab: boolean;
}

/** The control plane, as a workspace sees it. Every method rejects if it does not accept the request. */
export interface ControlPlaneClient {
  sendReport(report: WorkspaceReport): Promise<void>;
  /** Returns the messages that wait for Pi, oldest first. */
  listMessages(): Promise<WorkspaceMessage[]>;
  /** Tells that Pi has a message, which `listMessages` then leaves out. */
  ackMessage(id: string): Promise<void>;
}

interface AgentOptions {
  socketPath: string;
  controlPlane: ControlPlaneClient;
  /**
   * Gets a credential from the control plane.
   *
   * @throws {ControlPlaneError} If it refuses.
   */
  getGitCredential: (request: GitCredentialRequest) => Promise<GitCredentialResponse>;
  /**
   * Returns the time of the last key press in any tab, in seconds since 1970, or null if it is not
   * known.
   */
  readActivitySec?: () => number | null;
  /** The time between two looks for key presses and messages. */
  pollMs?: number;
  /** The time a tab has to answer when it gets a message. */
  ackTimeoutMs?: number;
  /** The time to wait after a change for others that follow it. */
  debounceMs?: number;
  /** The time to wait after a report before the next one, when nothing changes. */
  heartbeatMs?: number;
  /** The time to wait before another try, when a report fails. */
  retryMs?: number;
}

/**
 * Collects the state of every Pi tab from a Unix socket, and reports the most urgent one: once the
 * workspace is ready, then on each change, after key presses and regularly. A tab counts for as long as
 * it is connected.
 *
 * Gives the messages from the control plane to the first tab, or else to the one that has been
 * connected longest, in order and at least once.
 *
 * Also gets Git credentials for the pod's other processes, which do not have the workspace's token.
 */
export class Agent {
  /** All the connections, those of tabs included. */
  private readonly sockets = new Set<Socket>();
  private readonly tabs = new Map<Socket, TabState>();
  private readonly server = createServer(socket => {
    this.accept(socket);
  });
  private readonly options: Required<AgentOptions>;
  private reported: Summary = {state: 'idle', hasActiveTab: false};
  /** The time of the last key press seen, and of the last one that was reported. */
  private lastInputSec = 0;
  private reportedInputSec = 0;
  private isReady = false;
  private isClosed = false;
  private pollTimer?: NodeJS.Timeout;
  private isDelivering = false;
  /** The message a tab must answer, with the function that takes the answer. */
  private awaitedAck?: {id: string; tab: Socket; resolve: (ok: boolean) => void};
  /** The controller that ends the wait for the next report. */
  private wait = new AbortController();

  constructor({
    socketPath,
    controlPlane,
    getGitCredential,
    readActivitySec = readTmuxActivitySec,
    pollMs = 10_000,
    ackTimeoutMs = 5_000,
    debounceMs = 200,
    heartbeatMs = 60_000,
    retryMs = 5_000,
  }: AgentOptions) {
    this.options = {
      socketPath,
      controlPlane,
      getGitCredential,
      readActivitySec,
      pollMs,
      ackTimeoutMs,
      debounceMs,
      heartbeatMs,
      retryMs,
    };
  }

  /** Creates the socket, which only this user can connect to, and looks for key presses and messages. */
  async listen(): Promise<void> {
    const {socketPath, pollMs} = this.options;
    rmSync(socketPath, {force: true});
    this.server.listen(socketPath);
    await once(this.server, 'listening');
    chmodSync(socketPath, 0o600);
    this.pollTimer = setInterval(() => {
      this.checkInput();
      void this.deliverMessages();
    }, pollMs);
  }

  /** Disconnects every process, and stops reporting. */
  close(): void {
    this.isClosed = true;
    clearInterval(this.pollTimer);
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
      if (this.awaitedAck?.tab === socket) {
        this.awaitedAck.resolve(false);
      }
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
      reply(socket, {ok: false, code: 'INVALID_MESSAGE', message: 'Invalid message to sofa-agent'});
    } else if (message.type === 'state') {
      const isFirstOrPrimary = this.tabs.size === 0 || message.primary === true;
      const isNew = !this.tabs.has(socket);
      this.tabs.set(socket, message);
      this.onChange();
      if (isNew && isFirstOrPrimary) {
        void this.deliverMessages();
      }
    } else if (message.type === 'message_ack') {
      this.receiveAck(socket, message);
    } else if (message.type === 'git-credential') {
      const {host, path} = message;
      void this.answerGitCredential(socket, {host, path});
    } else if (!this.isReady) {
      this.isReady = true;
      void this.reportForever(message);
    }
  }

  /** Answers a credential request without rejecting, as the process that asks gets the error. */
  private async answerGitCredential(socket: Socket, request: GitCredentialRequest): Promise<void> {
    try {
      reply(socket, {ok: true, credential: await this.options.getGitCredential(request)});
    } catch (error) {
      console.error('Could not get a Git credential', error);
      reply(socket, toAgentError(error));
    }
  }

  /** Reports soon if the tabs' states no longer add up to what was reported. */
  private onChange(): void {
    const {state, waitingFor, hasActiveTab} = this.summarizeTabs();
    if (
      state !== this.reported.state ||
      waitingFor !== this.reported.waitingFor ||
      hasActiveTab !== this.reported.hasActiveTab
    ) {
      this.wait.abort();
    }
  }

  /** Reports soon if there were key presses since the last report. */
  private checkInput(): void {
    // Without an answer, the last known time stays: a later one must not seem new again
    this.lastInputSec = Math.max(this.lastInputSec, this.options.readActivitySec() ?? 0);
    if (this.lastInputSec > this.reportedInputSec) {
      this.wait.abort();
    }
  }

  private summarizeTabs(): Summary {
    const tabs = [...this.tabs.values()];
    const hasActiveTab = tabs.some(({state}) => state === 'working' || state === 'background');
    for (const state of STATES_BY_URGENCY) {
      const tab = tabs.find(candidate => candidate.state === state);
      if (tab) {
        return {state, waitingFor: tab.waitingFor, hasActiveTab};
      }
    }
    return {state: 'idle', hasActiveTab};
  }

  /**
   * Gives the waiting messages to Pi, one after the other. Stops at the first that fails, so that none
   * overtakes it: the next call begins with it again. Does nothing while another call runs, or without
   * a tab.
   */
  private async deliverMessages(): Promise<void> {
    if (this.isDelivering || this.tabs.size === 0) {
      return;
    }
    const {controlPlane} = this.options;
    this.isDelivering = true;
    try {
      for (const {id, text} of await controlPlane.listMessages()) {
        if (!(await this.deliver({type: 'deliver_message', id, text}))) {
          return;
        }
        await controlPlane.ackMessage(id);
      }
    } catch (error) {
      console.error('Could not deliver the messages', error);
    } finally {
      this.isDelivering = false;
    }
  }

  /** Gives a message to a tab. Returns whether the tab answers in time that Pi has it. */
  private async deliver(directive: TabDirective): Promise<boolean> {
    const tabs = [...this.tabs];
    const [tab] = tabs.find(([, {primary}]) => primary) ?? tabs[0] ?? [];
    if (!tab?.writable) {
      return false;
    }
    const {promise, resolve} = Promise.withResolvers<boolean>();
    this.awaitedAck = {id: directive.id, tab, resolve};
    const timer = setTimeout(() => {
      resolve(false);
    }, this.options.ackTimeoutMs);
    tab.write(encodeMessage(directive));
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.awaitedAck = undefined;
    }
  }

  /** Takes the answer of a tab, unless it comes too late. */
  private receiveAck(tab: Socket, {id, ok}: MessageAck): void {
    if (this.awaitedAck?.tab === tab && this.awaitedAck.id === id) {
      this.awaitedAck.resolve(ok);
    }
  }

  /** Reports one state after the other, so that an older one never arrives last. */
  private async reportForever({sshHostPublicKey}: Readiness): Promise<void> {
    const {controlPlane, debounceMs, heartbeatMs, retryMs} = this.options;
    while (!this.isClosed) {
      this.wait = new AbortController();
      this.reported = this.summarizeTabs();
      const {state, waitingFor, hasActiveTab} = this.reported;
      const inputSec = this.lastInputSec;
      let delayMs = heartbeatMs;
      try {
        await controlPlane.sendReport({
          // Repeated, in case the control plane missed the first report
          ready: true,
          agentState: state,
          waitingFor: waitingFor ?? null,
          activity: hasActiveTab || inputSec > this.reportedInputSec,
          sshHostPublicKey,
        });
        this.reportedInputSec = inputSec;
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

/** Answers a process, unless it is gone. */
function reply(socket: Socket, message: GitCredentialReply): void {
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

/**
 * Returns the time of the last key press in tmux, or null if tmux does not answer. What the panes print
 * and a terminal that is only connected do not count.
 */
function readTmuxActivitySec(): number | null {
  let output: string;
  try {
    output = execFileSync('tmux', ['list-sessions', '-F', '#{session_activity}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: TMUX_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  const times = output.split('\n').filter(line => /^\d+$/.test(line));
  return times.length > 0 ? Math.max(...times.map(time => Number(time))) : null;
}

/** Returns the control plane, as the workspace with `token` sees it. */
export function createControlPlaneClient(apiUrl: string, token: string): ControlPlaneClient {
  /** Sends a request, and returns the text of the answer. */
  async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<string> {
    const response = await send(method, `${apiUrl}/internal/${path}`, token, body);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`The control plane answered HTTP ${response.status}`);
    }
    return text;
  }

  return {
    async sendReport(report) {
      await request('POST', 'report', report);
    },
    async listMessages() {
      const answer = parseJson(await request('GET', 'messages'));
      return WorkspaceMessageListResponseSchema.parse(answer).messages;
    },
    async ackMessage(id) {
      await request('POST', `messages/${encodeURIComponent(id)}/ack`);
    },
  };
}

/** Returns the function that gets a Git credential, as the workspace with `token`. */
export function createCredentialGetter(
  apiUrl: string,
  token: string,
): AgentOptions['getGitCredential'] {
  return async request => {
    const response = await send('POST', `${apiUrl}/internal/git-credential`, token, request);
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

function send(
  method: 'GET' | 'POST',
  url: string,
  token: string,
  body?: unknown,
): Promise<Response> {
  return fetch(url, {
    method,
    headers: {'authorization': `Bearer ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}
