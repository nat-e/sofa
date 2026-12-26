import {once} from 'node:events';
import {createConnection, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {addAbortSignal} from 'node:stream';
import type {GitCredentialRequest, GitCredentialResponse, JobResult} from '@sofa/contract';
import {
  type AgentError,
  type AgentMessage,
  encodeMessage,
  type GitCredentialReply,
  parseJson,
  type Readiness,
  type ReloadAck,
  type TabDirective,
  type TabOutput,
  type TabState,
} from './protocol.ts';

const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
const REPLY_TIMEOUT_MS = 15_000;
/** The time to wait for the provider tokens: more than the 15 seconds `sofa-agent` tries to get them. */
const SYNC_TOKENS_TIMEOUT_MS = 20_000;

interface AgentConnectionOptions {
  /**
   * Gives Pi a message, and returns whether Pi has it, which `sofa-agent` gets as the answer. Without
   * it, messages have no answer.
   */
  onMessage?: (id: string, text: string) => boolean;
  /** The listener for `sofa-agent` asking the tab to reload, which `acknowledgeReload` answers. */
  onReloadRequest?: (syncId: string) => void;
}

/**
 * A Pi tab's connection to `sofa-agent`, which carries the tab's state, messages for Pi and the requests
 * to reload it. Connects again by itself, and never keeps Pi from exiting.
 */
export class AgentConnection {
  private readonly socketPath: string;
  private readonly options: AgentConnectionOptions;
  private socket?: Socket;
  private retryTimer?: NodeJS.Timeout;
  private retryMs = MIN_RETRY_MS;
  private isClosed = false;
  /** The line with the tab's current state. */
  private line: string;

  constructor(socketPath: string, state: TabState, options: AgentConnectionOptions = {}) {
    this.socketPath = socketPath;
    this.options = options;
    this.line = encodeMessage({type: 'state', ...state});
    this.connect();
  }

  /** Changes the tab's state. */
  send(state: TabState): void {
    const line = encodeMessage({type: 'state', ...state});
    if (line === this.line) {
      return;
    }
    this.line = line;
    // A new connection starts with the current state
    this.write(line);
  }

  /**
   * Sends what Pi said at the end of a run. Lost without a connection, as a later one must not repeat what
   * may be old by then.
   */
  sendOutput(output: TabOutput): void {
    this.write(encodeMessage({type: 'output', ...output}));
  }

  /** Answers a request to reload, and calls `onSent` once the answer has left this process. */
  acknowledgeReload(ack: ReloadAck, onSent: () => void): void {
    this.socket?.write(encodeMessage({type: 'reload-ack', ...ack}), error => {
      if (!error) {
        onSent();
      }
    });
  }

  /** Disconnects for good once all is sent, which makes `sofa-agent` forget the tab. */
  close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    clearTimeout(this.retryTimer);
    if (this.socket?.readyState === 'open') {
      this.socket.end();
    } else {
      this.socket?.destroy();
    }
  }

  private receive(directive: TabDirective): void {
    const {onMessage, onReloadRequest} = this.options;
    if (directive.type === 'reload') {
      onReloadRequest?.(directive.syncId);
    } else if (onMessage) {
      const {id, text} = directive;
      // Lost if the connection has just ended: `sofa-agent` then asks again
      this.write(encodeMessage({type: 'message-ack', id, ok: onMessage(id, text)}));
    }
  }

  private write(line: string): void {
    if (this.socket?.readyState === 'open') {
      this.socket.write(line);
    }
  }

  private connect(): void {
    const socket = createConnection(this.socketPath);
    this.socket = socket;
    socket.unref();
    // Without reading, the end of the connection would go unnoticed too
    const lines = createInterface({input: socket});
    lines.on('line', line => {
      const directive = parseJson(line);
      if (!this.isClosed && isTabDirective(directive)) {
        this.receive(directive);
      }
    });
    // It repeats the errors of the socket, which would end Pi if nothing handled them
    lines.on('error', () => undefined);
    socket.on('connect', () => {
      this.retryMs = MIN_RETRY_MS;
      socket.write(this.line);
    });
    // The event below follows, and handles both
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (!this.isClosed) {
        this.retryTimer = setTimeout(() => {
          this.connect();
        }, this.retryMs).unref();
        this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
      }
    });
  }
}

/** Tells `sofa-agent` that the workspace is set up. */
export async function sendReady(socketPath: string, readiness: Readiness = {}): Promise<void> {
  const socket = createConnection(socketPath);
  socket.resume();
  socket.end(encodeMessage({type: 'ready', ...readiness}));
  await once(socket, 'close');
}

interface ReplyOptions {
  timeoutMs?: number;
}

/**
 * Gets a Git credential from the control plane, through `sofa-agent`.
 *
 * @throws {Error} If there is none. The message is for the user.
 */
export async function requestGitCredential(
  socketPath: string,
  request: GitCredentialRequest,
  {timeoutMs = REPLY_TIMEOUT_MS}: ReplyOptions = {},
): Promise<GitCredentialResponse> {
  const message: AgentMessage = {type: 'git-credential', ...request};
  const reply = await exchange(socketPath, message, AbortSignal.timeout(timeoutMs));
  if (!isGitCredentialReply(reply)) {
    throw new Error('sofa-agent sent an invalid reply');
  }
  if (!reply.ok) {
    throw new Error(reply.message);
  }
  return reply.credential;
}

/**
 * Waits until Pi's `auth.json` has the tokens of the model subscriptions, which `sofa-agent` writes.
 * Only logs an error, as the workspace works without.
 */
export async function ensureProviderTokens(
  socketPath: string,
  {timeoutMs = SYNC_TOKENS_TIMEOUT_MS}: ReplyOptions = {},
): Promise<void> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const reply = await exchange(socketPath, {type: 'sync-tokens'}, timeout);
    if (isAgentError(reply)) {
      throw new Error(reply.message);
    }
  } catch (error) {
    console.error('Pi starts without new provider tokens', error);
  }
}

/**
 * Gives the control plane the result of a scheduled job, through `sofa-agent`. Waits until it has it,
 * for as long as `sofa-agent` runs.
 *
 * @throws {Error} If the control plane refuses it, or `sofa-agent` stops.
 */
export async function sendJobResult(socketPath: string, result: JobResult): Promise<void> {
  const reply = await exchange(socketPath, {type: 'job-result', result});
  if (isAgentError(reply)) {
    throw new Error(reply.message);
  }
}

/**
 * Sends a message to `sofa-agent`, and returns the value of its answer.
 *
 * @throws {Error} If there is none, or `timeout` aborts first. The message is for the user.
 */
async function exchange(
  socketPath: string,
  message: AgentMessage,
  timeout?: AbortSignal,
): Promise<unknown> {
  const socket = createConnection(socketPath);
  if (timeout) {
    addAbortSignal(timeout, socket);
  }
  socket.setEncoding('utf8');
  socket.write(encodeMessage(message));

  let line = '';
  try {
    // Leaving the loop disconnects
    for await (const chunk of socket) {
      line += chunk;
      if (line.endsWith('\n')) {
        break;
      }
    }
  } catch (error) {
    throw new Error(timeout?.aborted ? 'sofa-agent did not answer' : 'Could not reach sofa-agent', {
      cause: error,
    });
  }
  if (!line.endsWith('\n')) {
    throw new Error('sofa-agent stopped before it answered');
  }
  return parseJson(line);
}

// The functions below check values without Zod, which would end up in the Pi extension

function isTabDirective(value: unknown): value is TabDirective {
  if (!isRecord(value)) {
    return false;
  }
  return value.type === 'reload'
    ? typeof value.syncId === 'string'
    : value.type === 'deliver-message' &&
        typeof value.id === 'string' &&
        typeof value.text === 'string';
}

function isAgentError(value: unknown): value is AgentError {
  return (
    isRecord(value) &&
    value.ok === false &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

function isGitCredentialReply(value: unknown): value is GitCredentialReply {
  if (isAgentError(value)) {
    return true;
  }
  if (!isRecord(value)) {
    return false;
  }
  const {ok, credential} = value;
  return (
    ok === true &&
    isRecord(credential) &&
    [credential.username, credential.password, credential.expiresAt].every(
      field => typeof field === 'string',
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
