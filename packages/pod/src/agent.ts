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
  type JobResult,
  JobResultSchema,
  SshEd25519PublicKeySchema,
  type TabReloads,
  type WorkspaceMessage,
  WorkspaceMessageListResponseSchema,
  type WorkspaceReport,
  WorkspaceReportSchema,
} from '@sofa/contract';
import {z} from 'zod';
import {
  type AgentError,
  type AgentMessage,
  type DeliveryRequest,
  encodeMessage,
  type GitCredentialReply,
  type JobResultReply,
  type MessageAck,
  parseJson,
  type Readiness,
  type ReloadAck,
  type SyncTokensReply,
  type TabDirective,
  type TabOutput,
  type TabState,
} from './protocol.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const TMUX_TIMEOUT_MS = 2_000;
/** The time a Pi tab has to answer a request to reload. */
const RELOAD_TIMEOUT_MS = 2_000;

/** An error thrown when the control plane refuses a request, or gives an invalid answer. */
export class ControlPlaneError extends Error {
  override readonly name = 'ControlPlaneError';
  readonly code: string;
  /** The HTTP status of a refusal, or null for an invalid answer. */
  readonly status: number | null;

  constructor(code: string, message: string, status: number | null = null) {
    super(message);
    this.code = code;
    this.status = status;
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
  z.object({type: z.literal('message-ack'), id: z.string(), ok: z.boolean()}),
  z.object({
    type: z.literal('reload-ack'),
    syncId: z.string(),
    status: z.enum(['reloading', 'deferred']),
  }),
  z.object({
    type: z.literal('output'),
    // A report that the control plane refuses would hold back the states too
    text: WorkspaceReportSchema.shape.lastOutput.unwrap(),
    primary: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('ready'),
    sshHostPublicKey: SshEd25519PublicKeySchema.optional(),
  }),
  z.object({type: z.literal('git-credential'), ...GitCredentialRequestSchema.shape}),
  z.object({type: z.literal('sync-tokens')}),
  z.object({type: z.literal('job-result'), result: JobResultSchema}),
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

/** The source of the credentials that a pod gives Git. */
export interface GitCredentialClient {
  getGitCredential(request: GitCredentialRequest): Promise<GitCredentialResponse>;
}

/**
 * The control plane, as a workspace sees it. Every method rejects with a `ControlPlaneError` if it
 * refuses the request, and with another error if it does not answer.
 */
export interface ControlPlaneClient extends GitCredentialClient {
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
   * Returns the time of the last key press in any tab, in seconds since 1970, or null if it is not
   * known. Before any key press, this is the time at which tmux started.
   */
  readActivitySec?: () => number | null;
  /** The listener for the end of the workspace's setup. Called once. */
  onReady?: () => void;
  /** Waits until Pi's `auth.json` has the provider tokens. Does nothing by default. */
  syncTokens?: () => Promise<void>;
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
  /** The time a tab has to answer a request to reload. */
  reloadTimeoutMs?: number;
}

/**
 * Collects the state of every Pi tab from a Unix socket, and reports the most urgent one: once the
 * workspace is ready, then on each change, after key presses and regularly. A tab counts for as long as
 * it is connected. Adds to one report what Pi said at the end of its last run, in the first tab or, while
 * that is closed, in any tab.
 *
 * Gives the messages from the control plane to the first tab, or else to the one that has been
 * connected longest, in order and at least once.
 *
 * Gives the control plane the result of a scheduled job, which is the last report.
 *
 * Also asks the tabs to reload their config, and gets Git credentials and the provider tokens for the
 * pod's other processes, which do not have the workspace's token.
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
  private reported: Summary = {state: 'idle', hasActiveTab: false};
  /** What Pi said at the end of its last run, until the control plane has it. */
  private unreportedOutput?: string;
  /** The time of the last key press seen, or null until tmux has answered. */
  private lastInputSec: number | null = null;
  /** The time up to which key presses were reported, or came before the first answer of tmux. */
  private reportedInputSec = 0;
  /** Whether the reports have begun. */
  private isReporting = false;
  /** The end of the job, with the process that waits until the control plane knows. */
  private finishedJob?: {socket: Socket; result: JobResult};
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
    readActivitySec = readTmuxActivitySec,
    onReady = () => undefined,
    syncTokens = () => Promise.resolve(),
    pollMs = 10_000,
    ackTimeoutMs = 5_000,
    debounceMs = 200,
    heartbeatMs = 60_000,
    retryMs = 5_000,
    reloadTimeoutMs = RELOAD_TIMEOUT_MS,
  }: AgentOptions) {
    this.options = {
      socketPath,
      controlPlane,
      readActivitySec,
      onReady,
      syncTokens,
      pollMs,
      ackTimeoutMs,
      debounceMs,
      heartbeatMs,
      retryMs,
      reloadTimeoutMs,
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
      const isFirstOrPrimary = this.tabs.size === 0 || message.primary === true;
      const isNew = !this.tabs.has(socket);
      this.tabs.set(socket, message);
      this.onChange();
      if (isNew && isFirstOrPrimary) {
        void this.deliverMessages();
      }
    } else if (message.type === 'message-ack') {
      this.receiveAck(socket, message);
    } else if (message.type === 'reload-ack') {
      this.reloads.get(socket)?.(message);
    } else if (message.type === 'output') {
      this.receiveOutput(message);
    } else if (message.type === 'git-credential') {
      const {host, path} = message;
      void answerCredentialRequest(socket, this.options.controlPlane, {host, path});
    } else if (message.type === 'sync-tokens') {
      void this.answerSyncTokens(socket);
    } else if (message.type === 'job-result') {
      this.finishedJob = {socket, result: message.result};
      this.wait.abort();
      // A job can fail before the workspace is ready
      this.startReports({});
    } else if (!this.isReporting) {
      this.options.onReady();
      this.checkInput();
      this.startReports(message);
    }
  }

  /** Reports what Pi said soon, unless the first tab is open and it comes from another one. */
  private receiveOutput({text, primary = false}: TabOutput): void {
    if (primary || ![...this.tabs.values()].some(tab => tab.primary)) {
      this.unreportedOutput = text;
      this.wait.abort();
    }
  }

  /** Tells a process once Pi's `auth.json` has the provider tokens, or that it does not get them. */
  private async answerSyncTokens(socket: Socket): Promise<void> {
    try {
      await this.options.syncTokens();
      send(socket, {ok: true});
    } catch (error) {
      send(socket, toAgentError(error));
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
    const inputSec = this.options.readActivitySec();
    // Without an answer, the last known time stays: a later one must not seem new again
    if (inputSec === null) {
      return;
    }
    // The first time can be that of the session's creation, when nobody has pressed a key
    if (this.lastInputSec === null) {
      this.reportedInputSec = inputSec;
    }
    this.lastInputSec = Math.max(this.lastInputSec ?? 0, inputSec);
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
        if (!(await this.deliver({type: 'deliver-message', id, text}))) {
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
  private async deliver(request: DeliveryRequest): Promise<boolean> {
    const tabs = [...this.tabs];
    const [tab] = tabs.find(([, {primary}]) => primary) ?? tabs[0] ?? [];
    if (!tab?.writable) {
      return false;
    }
    const {promise, resolve} = Promise.withResolvers<boolean>();
    this.awaitedAck = {id: request.id, tab, resolve};
    const timer = setTimeout(() => {
      resolve(false);
    }, this.options.ackTimeoutMs);
    send(tab, request);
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

  private startReports(readiness: Readiness): void {
    if (!this.isReporting) {
      this.isReporting = true;
      void this.reportForever(readiness);
    }
  }

  /**
   * Reports one state after the other, so that an older one never arrives last. The result of a job
   * waits for its turn too, and ends the reports.
   */
  private async reportForever({sshHostPublicKey}: Readiness): Promise<void> {
    const {controlPlane, debounceMs, heartbeatMs, retryMs} = this.options;
    while (!this.isClosed) {
      this.wait = new AbortController();
      if (this.finishedJob) {
        await this.reportJobResult(this.finishedJob);
        return;
      }
      this.reported = this.summarizeTabs();
      const {state, waitingFor, hasActiveTab} = this.reported;
      const inputSec = this.lastInputSec ?? 0;
      const hasInput = inputSec > this.reportedInputSec;
      const lastOutput = this.unreportedOutput;
      let delayMs = heartbeatMs;
      try {
        await controlPlane.sendReport({
          // Repeated, in case the control plane missed the first report
          ready: true,
          agentState: state,
          waitingFor: waitingFor ?? null,
          activity: hasActiveTab || hasInput,
          ...(hasInput ? {userActivity: true} : {}),
          ...(lastOutput === undefined ? {} : {lastOutput}),
          sshHostPublicKey,
        });
        // Otherwise, the first answer of tmux may have come during the report
        if (hasInput) {
          this.reportedInputSec = inputSec;
        }
        this.forgetOutput(lastOutput);
      } catch (error) {
        console.error('Could not report', error);
        if (error instanceof ControlPlaneError && error.status === 400) {
          // An older API refuses the field, which must not hold back the states
          this.forgetOutput(lastOutput);
        }
        delayMs = retryMs;
      }

      const {signal} = this.wait;
      await sleep(delayMs, undefined, {signal}).catch(() => undefined);
      if (signal.aborted) {
        await sleep(debounceMs);
      }
    }
  }

  /** Leaves an output out of the next reports, unless a newer one has replaced it. */
  private forgetOutput(output: string | undefined): void {
    if (this.unreportedOutput === output) {
      this.unreportedOutput = undefined;
    }
  }

  /** Reports the result of a job until the control plane answers, and tells the process that waits. */
  private async reportJobResult({
    socket,
    result,
  }: {
    socket: Socket;
    result: JobResult;
  }): Promise<void> {
    const {controlPlane, retryMs} = this.options;
    const agentState = result.status === 'succeeded' ? 'done' : 'error';
    while (!this.isClosed) {
      try {
        await controlPlane.sendReport({ready: true, agentState, jobResult: result});
        send(socket, {ok: true});
        return;
      } catch (error) {
        console.error('Could not report the result of the job', error);
        const status = error instanceof ControlPlaneError ? error.status : null;
        if (status !== null && status >= 400 && status < 500) {
          // The job has ended for the control plane if the token is revoked, such as when the answer
          // to an earlier try was lost. Any other refusal would come again
          send(socket, status === 401 ? {ok: true} : toAgentError(error));
          return;
        }
      }
      await sleep(retryMs);
    }
  }
}

/** Answers a credential request without rejecting, as the process that asks gets the error. */
export async function answerCredentialRequest(
  socket: Socket,
  controlPlane: GitCredentialClient,
  request: GitCredentialRequest,
): Promise<void> {
  try {
    const credential = await controlPlane.getGitCredential(request);
    send(socket, {ok: true, credential});
  } catch (error) {
    console.error('Could not get a Git credential', error);
    send(socket, toAgentError(error));
  }
}

/** Sends a message to a process, unless it is gone. */
function send(
  socket: Socket,
  message: GitCredentialReply | SyncTokensReply | JobResultReply | TabDirective,
): void {
  if (socket.writable) {
    socket.write(encodeMessage(message));
  }
}

function toAgentError(error: unknown): AgentError {
  return error instanceof ControlPlaneError
    ? {ok: false, code: error.code, message: error.message}
    : {ok: false, code: 'CONTROL_PLANE_UNAVAILABLE', message: 'The control plane did not answer'};
}

/**
 * Returns the time of the last key press in tmux, or of the start of its session before any, or null if
 * tmux does not answer. What the panes print and a terminal that is only connected do not count.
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
  /** Sends a request, and returns the JSON of the answer, or undefined if it is not JSON. */
  async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const response = await fetchAsWorkspace(`${apiUrl}/internal/${path}`, token, {method, body});
    const answer = parseJson(await response.text());
    if (!response.ok) {
      const error = ErrorEnvelopeSchema.safeParse(answer).data?.error;
      throw new ControlPlaneError(
        error?.code ?? 'CONTROL_PLANE_ERROR',
        error?.message ?? `The control plane answered HTTP ${response.status}`,
        response.status,
      );
    }
    return answer;
  }

  return {
    async sendReport(report) {
      await request('POST', 'report', report);
    },
    async listMessages() {
      const answer = await request('GET', 'messages');
      const list = WorkspaceMessageListResponseSchema.safeParse(answer).data;
      if (!list) {
        throw new ControlPlaneError(
          'CONTROL_PLANE_ERROR',
          'The control plane answered without valid messages',
        );
      }
      return list.messages;
    },
    async ackMessage(id) {
      await request('POST', `messages/${encodeURIComponent(id)}/ack`);
    },
    async getGitCredential(credentialRequest) {
      const answer = await request('POST', 'git-credential', credentialRequest);
      const credential = GitCredentialResponseSchema.safeParse(answer).data;
      if (!credential) {
        throw new ControlPlaneError(
          'CONTROL_PLANE_ERROR',
          'The control plane answered without a valid credential',
        );
      }
      return credential;
    },
  };
}

interface WorkspaceRequest {
  method: 'GET' | 'POST';
  /** A value to send as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** The signal that ends the request early. */
  signal?: AbortSignal;
}

/** Sends a request to the control plane, as the workspace with `token`. */
export function fetchAsWorkspace(
  url: string,
  token: string,
  {method, body, headers, timeoutMs = REQUEST_TIMEOUT_MS, signal}: WorkspaceRequest,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, {
    method,
    headers: {
      ...headers,
      'authorization': `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}
