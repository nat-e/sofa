import {once} from 'node:events';
import {createConnection, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {addAbortSignal} from 'node:stream';
import type {GitCredentialRequest, GitCredentialResponse} from '@sofa/contract';
import {
  encodeMessage,
  type GitCredentialReply,
  type Readiness,
  type TabDirective,
  type TabState,
} from './protocol.ts';

const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
const REPLY_TIMEOUT_MS = 15_000;

/**
 * A Pi tab's connection to `sofa-agent`, which carries the tab's state, and messages for Pi. Connects
 * again by itself, and never keeps Pi from exiting.
 */
export class AgentConnection {
  private readonly socketPath: string;
  private readonly onDirective?: (directive: TabDirective) => boolean;
  private socket?: Socket;
  private retryTimer?: NodeJS.Timeout;
  private retryMs = MIN_RETRY_MS;
  private isClosed = false;
  /** The line with the tab's current state. */
  private line: string;

  /**
   * Connects a tab in this state. `onDirective` gives Pi a message, and returns whether Pi has it, which
   * `sofa-agent` gets as the answer. Without it, messages have no answer.
   */
  constructor(
    socketPath: string,
    state: TabState,
    onDirective?: (directive: TabDirective) => boolean,
  ) {
    this.socketPath = socketPath;
    this.onDirective = onDirective;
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

  /** Disconnects for good, which makes `sofa-agent` forget the tab. */
  close(): void {
    this.isClosed = true;
    clearTimeout(this.retryTimer);
    this.socket?.destroy();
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
      if (this.onDirective && isTabDirective(directive)) {
        const ok = this.onDirective(directive);
        // Lost if the connection has just ended: `sofa-agent` then asks again
        this.write(encodeMessage({type: 'message-ack', id: directive.id, ok}));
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
  const timeout = AbortSignal.timeout(timeoutMs);
  const socket = addAbortSignal(timeout, createConnection(socketPath));
  socket.setEncoding('utf8');
  socket.write(encodeMessage({type: 'git-credential', ...request}));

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
    throw new Error(timeout.aborted ? 'sofa-agent did not answer' : 'Could not reach sofa-agent', {
      cause: error,
    });
  }
  if (!line.endsWith('\n')) {
    throw new Error('sofa-agent stopped before it answered');
  }

  const reply = parseReply(line);
  if (!reply.ok) {
    throw new Error(reply.message);
  }
  return reply.credential;
}

function parseReply(line: string): GitCredentialReply {
  const reply = parseJson(line);
  if (!isGitCredentialReply(reply)) {
    throw new Error('sofa-agent sent an invalid reply');
  }
  return reply;
}

/** Returns the value of a line, or undefined if it is not JSON. */
function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // Without the error, whose message can quote a credential
    return undefined;
  }
}

// The functions below check values without Zod, which would end up in the Pi extension

function isTabDirective(value: unknown): value is TabDirective {
  return (
    isRecord(value) &&
    value.type === 'deliver-message' &&
    typeof value.id === 'string' &&
    typeof value.text === 'string'
  );
}

/** Returns whether a value is a reply. */
function isGitCredentialReply(value: unknown): value is GitCredentialReply {
  if (!isRecord(value)) {
    return false;
  }
  const {ok, code, message, credential} = value;
  if (ok === false) {
    return typeof code === 'string' && typeof message === 'string';
  }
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
