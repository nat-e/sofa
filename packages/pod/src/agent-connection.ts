import {once} from 'node:events';
import {createConnection, type Socket} from 'node:net';
import {encodeMessage, type Readiness, type TabState} from './protocol.ts';

const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;

/**
 * A Pi tab's connection to `sofa-agent`, which carries the tab's state. Connects again by itself, and
 * never keeps Pi from exiting.
 */
export class AgentConnection {
  private readonly socketPath: string;
  private socket?: Socket;
  private retryTimer?: NodeJS.Timeout;
  private retryMs = MIN_RETRY_MS;
  private isClosed = false;
  /** The line with the tab's current state. */
  private line: string;

  constructor(socketPath: string, state: TabState) {
    this.socketPath = socketPath;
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
    if (this.socket?.readyState === 'open') {
      this.socket.write(line);
    }
  }

  /** Disconnects for good, which makes `sofa-agent` forget the tab. */
  close(): void {
    this.isClosed = true;
    clearTimeout(this.retryTimer);
    this.socket?.destroy();
  }

  private connect(): void {
    const socket = createConnection(this.socketPath);
    this.socket = socket;
    socket.unref();
    // Without reading, the end of the connection would go unnoticed
    socket.resume();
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
