import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {type AddressInfo, connect, createServer, type LookupFunction, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {
  MacCpu,
  MacStatus,
  PhonePlatform,
  RealAndroidState,
  ScrollDirection,
} from '@sofa/contract';
import {
  type AgentDeviceClient,
  createAgentDeviceClient,
  isAgentDeviceError,
  type SnapshotNode,
} from 'agent-device';
import {WebSocket} from 'undici';
import {z} from 'zod';
import {describeError, log} from './log.ts';

/** The iPhone that all workspaces get. Simlock chooses the Android phone. */
const IPHONE_MODEL = 'iPhone 17';
/** The time a lease lasts without a renewal: more than Simlock's gateway needs to restart. */
const LEASE_TTL_MS = 15 * 60_000;
/** The time that Simlock has to answer, besides the time that a request asks it to wait. */
const REQUEST_TIMEOUT_MS = 10_000;
/** The longest time for a command on the Mac, which a signal mostly ends earlier. */
const COMMAND_TIMEOUT_MS = 60_000;
/** The seconds that a request waits for a phone that starts. */
const START_POLL_SECONDS = 20;

/** The longest wait for the screen to settle after an action. */
const SETTLE_TIMEOUT_MS = 8_000;
/** The time without a change after which the screen has settled. */
const SETTLE_QUIET_MS = 500;
/** The time to wait for a text before looking whether a message of Android covers the app. */
const WAIT_SLICE_MS = 5_000;
/** The most messages of Android that one look answers. */
const MAX_ANR_ANSWERS = 3;
/** The size of a picture of an Android phone, whose pixels are smaller than those of an iPhone's. */
const ANDROID_PICTURE_SCALE = 0.4;
/** The processors of real Android phones, by the name that Android has for them. */
const CPU_OF_ABI = new Map<string, MacCpu>([
  ['arm64-v8a', 'arm64'],
  ['x86_64', 'x86_64'],
]);
/** The part of a list, on each side of its middle, that a finger moves over to scroll it. */
const SCROLL_REACH = 0.3;

/** The options with which agent-device waits for the screen to settle, and says what changed. */
const SETTLE = {settle: true, timeoutMs: SETTLE_TIMEOUT_MS} as const;

/** The entries in the log of an iPhone about processes that a signal ended. */
const CRASH_PREDICATE =
  'process == "runningboardd" AND eventMessage CONTAINS "termination reported by launchd (2,"';
/** The signals that stop an app on purpose: SIGKILL and SIGTERM. */
const STOP_SIGNALS = ['9', '15'];

/** The most log entries that agent-device returns at once. */
const LOG_PAGE_SIZE = 500;
/** The most characters of the app's log to return, so that the answer keeps its latest lines. */
const MAX_LOG_LENGTH = 10_000;
/** The most lines about crashes to return. */
const MAX_CRASH_LINES = 60;

/** The codes of Simlock's errors after which the same request can succeed later. */
const TEMPORARY_CODES = new Set([
  'CANCELLED',
  'DAEMON_STOPPING',
  'DAEMON_UPDATING',
  'NO_CAPACITY',
  'QUEUE_TIMEOUT',
  // The last phone is still being returned
  'REQUESTER_ALREADY_LEASED',
  // Sofa's own configuration is wrong, which the workspace in line can do nothing about
  'FORBIDDEN',
  'UNAUTHENTICATED',
  // Simlock's gateway has restarted
  'UNKNOWN_LEASE_REQUEST',
  'WORKER_UNREACHABLE',
]);

/** An error thrown when no phone can start now, but one can later: the Mac or Simlock is away or busy. */
export class PhoneUnavailableError extends Error {
  override readonly name = 'PhoneUnavailableError';
}

interface PhoneStartErrorOptions extends ErrorOptions {
  /** Whether another try can succeed, as it can by default. */
  retryable?: boolean;
}

/** An error thrown when the Mac could not start a phone. */
export class PhoneStartError extends Error {
  override readonly name = 'PhoneStartError';
  /** Whether another try can succeed. */
  readonly retryable: boolean;

  constructor(message: string, {retryable = true, ...options}: PhoneStartErrorOptions = {}) {
    super(message, options);
    this.retryable = retryable;
  }
}

/** The reasons why a phone did not do what it was asked. */
type PhoneErrorCode =
  | 'BUILD_NOT_FOUND'
  | 'ELEMENT_OUTDATED'
  | 'MAC_UNAVAILABLE'
  | 'PHONE_FAILED'
  | 'PHONE_LOST'
  | 'PHONE_TIMEOUT'
  | 'PORT_UNAVAILABLE';

/**
 * An error thrown when a phone does not do what it was asked. Its message is for the agent, and can have
 * text of the app's screen: never log it.
 */
export class PhoneError extends Error {
  override readonly name = 'PhoneError';
  readonly code: PhoneErrorCode;

  constructor(code: PhoneErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** A picture of a phone's screen, in base64. */
interface Picture {
  data: string;
  mimeType: string;
}

/** The screen of a phone, as a line for each element, with a picture if one was asked for. */
interface Screen {
  text: string;
  picture?: Picture;
}

/** The app or link to open on a phone, or both. */
interface OpenTarget {
  app?: string;
  url?: string;
  /** Whether to stop the app first. */
  restart: boolean;
}

/** The part of a screen to return, and when. */
interface LookOptions {
  /** The text to wait for. */
  waitFor?: string;
  /** The time to wait for it. */
  waitMs: number;
  picture: boolean;
}

/** The text to type on a phone. */
interface TypedText {
  text: string;
  /** The field to type into. Without it, the one that has the focus. */
  element?: string;
  /** Whether to empty the field first. */
  clear: boolean;
  /** Whether to press Return at the end. */
  submit: boolean;
}

/**
 * A phone that a workspace has borrowed. Its methods throw a `PhoneError` if they fail. Those that act on
 * the screen return what changed, or all of it. An element is a reference such as `@e7`, from the latest
 * answer.
 */
export interface Phone {
  /** Simlock's ID for the loan. */
  readonly leaseId: string;
  readonly cpu: MacCpu;
  /** The model and the version of its system, such as `iPhone 17, iOS 26.2`, and whether it is real. */
  readonly description: string;
  /** Makes `localhost` on the phone reach these ports of the workspace, and no others. */
  setPorts(ports: readonly number[], signal?: AbortSignal): Promise<void>;
  /** Installs the app at a path on the Mac. */
  install(path: string, signal: AbortSignal): Promise<void>;
  open(target: OpenTarget, signal: AbortSignal): Promise<Screen>;
  look(options: LookOptions, signal: AbortSignal): Promise<Screen>;
  tap(element: string, signal: AbortSignal): Promise<string>;
  type(typed: TypedText, signal: AbortSignal): Promise<string>;
  /** Scrolls an element, or the middle of the screen without one. */
  scroll(
    direction: ScrollDirection,
    element: string | undefined,
    signal: AbortSignal,
  ): Promise<string>;
  back(signal: AbortSignal): Promise<string>;
  /** Returns what the app logged since the last call, and its crashes. */
  readLogs(signal: AbortSignal): Promise<string>;
  /** Forgets the phone, without returning it. */
  close(): void;
}

/** The phone to start for a loan. */
export interface PhoneRequest {
  loanId: string;
  platform: PhonePlatform;
  /** Whether to lend the real phone of the Mac, and not start a simulator or an emulator. */
  real: boolean;
  /** Whether an iPhone has every service of iOS. */
  full: boolean;
  /** Returns the address of the workspace's pod, or null while it has none. */
  findHost: () => Promise<string | null>;
  /** The callback invoked once a Mac has taken the request. */
  onStarting: () => void;
}

/** A phone that Simlock has lent to Sofa. */
export interface PhoneLease {
  leaseId: string;
  /** The loan that it was started for. */
  loanId: string | null;
}

/** The way to the phones of a Mac. Its methods throw a `PhoneUnavailableError` if it cannot be reached. */
export interface PhoneDriver {
  /** Returns whether a Mac is connected, and how its real Android phone is. Never rejects. */
  getMacStatus(): Promise<MacStatus>;
  /**
   * Starts a clean phone for a loan, or takes over the one that an earlier call started for it. Aborting
   * it does not always stop the phone, which `listLeases` then has once it is ready.
   *
   * @throws {PhoneUnavailableError}
   * @throws {PhoneStartError}
   */
  startPhone(request: PhoneRequest, signal: AbortSignal): Promise<Phone>;
  /** Returns all phones that Simlock has lent to Sofa. */
  listLeases(): Promise<PhoneLease[]>;
  /** Makes a loan last longer. Returns false if Simlock has ended it. */
  renewLease(leaseId: string): Promise<boolean>;
  /** Gives a phone back, which deletes it, or the apps installed on a real one. Does nothing if that was done before. */
  returnPhone(leaseId: string): Promise<void>;
  /** Closes all connections, but returns no phone. */
  close(): Promise<void>;
}

const ErrorSchema = z.object({error: z.object({code: z.string(), message: z.string()})});

const LeaseSchema = z.object({
  id: z.string(),
  /** The UDID of an iPhone, or the serial number of an Android phone. */
  address: z.string(),
  device: z.string(),
  os: z.string(),
  workerId: z.string().optional(),
});
type Lease = z.infer<typeof LeaseSchema>;

const LeaseListSchema = z.object({
  leases: z.array(z.object({id: z.string(), runId: z.string().optional()})),
});

const LeaseRequestSchema = z.object({
  request: z.object({
    id: z.string(),
    /** `queued` and others until it is `granted`, `failed` or `cancelled`. */
    state: z.string(),
    lease: LeaseSchema.optional(),
    error: z.object({code: z.string(), message: z.string()}).optional(),
  }),
});

const DeviceSchema = z.object({
  /** Whether it is a real phone. */
  physical: z.boolean(),
  state: z.string(),
  /** The reason that a real phone is `absent`. */
  absentReason: z.string().optional(),
  /** Whether a real phone was there at the last look, which `state` follows up to a minute later. */
  presence: z.object({present: z.boolean(), reason: z.string().optional()}).optional(),
  spec: z.object({platform: z.string()}),
});
type Device = z.infer<typeof DeviceSchema>;

const StatusSchema = z.object({
  workers: z.array(
    z.object({
      id: z.string(),
      connection: z.string(),
      /** Whether it takes no new requests. */
      drained: z.boolean().optional(),
      host: z.object({arch: z.string()}).optional(),
      devices: z.array(DeviceSchema).optional(),
    }),
  ),
});

/** An answer of Simlock that refuses a request. */
class SimlockError extends Error {
  override readonly name = 'SimlockError';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface SimlockRequest {
  body?: object;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** The HTTP API of Simlock's gateway, with the key that can borrow phones. */
class SimlockApi {
  readonly url: URL;
  private readonly token: string;

  constructor(url: URL, token: string) {
    this.url = url;
    this.token = token;
  }

  /**
   * Sends a request, and returns the answer that `schema` describes.
   *
   * @throws {SimlockError} If Simlock refuses it.
   * @throws {PhoneUnavailableError} If it does not answer.
   */
  async send<Schema extends z.ZodType>(
    schema: Schema,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    request?: SimlockRequest,
  ): Promise<z.infer<Schema>> {
    const text = await this.sendForText(method, path, request);
    return schema.parse(JSON.parse(text));
  }

  /** Runs `simctl` or `adb` for the phone of a lease on the Mac. Throws the errors of `send`. */
  async execute(
    leaseId: string,
    tool: 'simctl' | 'adb',
    args: readonly string[],
    signal: AbortSignal,
  ): Promise<CommandResult> {
    const text = await this.sendForText('POST', `${leasePath(leaseId)}/exec`, {
      body: {tool, args},
      signal,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return parseCommandEvents(text);
  }

  /** Sends a request like `send`, and returns the text of the answer. */
  async sendForText(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    {body, signal, timeoutMs = REQUEST_TIMEOUT_MS}: SimlockRequest = {},
  ): Promise<string> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(new URL(path, this.url), {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body ? {'content-type': 'application/json'} : {}),
        },
        body: body && JSON.stringify(body),
        // Another server must not get the key
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await response.text();
    } catch (error) {
      signal?.throwIfAborted();
      throw new PhoneUnavailableError('Simlock does not answer', {cause: error});
    }
    if (!response.ok) {
      const {code, message} = parseError(text) ?? {code: `HTTP_${response.status}`, message: ''};
      throw new SimlockError(code, message);
    }
    return text;
  }
}

function parseError(text: string): {code: string; message: string} | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // An answer of a proxy
    return null;
  }
  return ErrorSchema.safeParse(value).data?.error ?? null;
}

/** Returns a `PhoneUnavailableError` for a failure after which another try can succeed, or the error itself. */
function toDriverError(error: unknown): unknown {
  if (isMacAway(error)) {
    return new PhoneUnavailableError('The Mac went away', {cause: error});
  }
  if (
    error instanceof SimlockError &&
    (TEMPORARY_CODES.has(error.code) || error.code.startsWith('HTTP_'))
  ) {
    return new PhoneUnavailableError(`Simlock answered ${error.code}`, {cause: error});
  }
  return error;
}

/** Returns the error for a phone that did not start, by whether another try later makes sense. */
function toStartError(error: unknown): unknown {
  const driverError = toDriverError(error);
  if (driverError instanceof SimlockError) {
    const {code, message} = driverError;
    return new PhoneStartError(message === '' ? code : message, {cause: error});
  }
  if (isAgentDeviceError(driverError)) {
    return new PhoneStartError(driverError.message, {cause: error});
  }
  return driverError;
}

/** Returns the state of a real phone, or undefined if this version of Sofa does not know it. */
function toRealAndroidState({state, absentReason, presence}: Device): RealAndroidState | undefined {
  switch (state) {
    case 'ready':
      return presence?.present === false ? toAbsentState(presence.reason) : 'ready';
    case 'leased':
    case 'reclaiming':
    case 'quarantined':
      return state;
    case 'absent':
      return toAbsentState(absentReason);
    default:
      return undefined;
  }
}

/** Returns the state of a real phone that is absent for this reason. */
function toAbsentState(reason: string | undefined): RealAndroidState {
  return reason === 'untrusted' ? 'untrusted' : 'unplugged';
}

/** Returns the path of a lease, whose ID comes from Simlock. */
function leasePath(leaseId: string): string {
  return `/v1/leases/${encodeURIComponent(leaseId)}`;
}

/**
 * A port on this machine that leads to Simlock, as agent-device refuses to send a key over plain HTTP to
 * any other host. It adds nothing to what passes through.
 */
class LoopbackProxy {
  private readonly target: URL;
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer(client => {
    const upstream = connect({host: this.target.hostname, port: portOf(this.target)});
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      this.sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        this.sockets.delete(socket);
        other.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  private origin?: Promise<string>;

  constructor(target: URL) {
    this.target = target;
  }

  /** Returns the URL of the port, which this opens the first time. */
  getOrigin(): Promise<string> {
    this.origin ??= this.listen();
    return this.origin;
  }

  close(): void {
    this.server.close();
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  private async listen(): Promise<string> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}

function portOf(url: URL): number {
  return url.port === '' ? 80 : Number(url.port);
}

/** The kinds of frames of Simlock's tunnels. */
const FRAME = {
  hello: 0x01,
  open: 0x02,
  data: 0x03,
  credit: 0x04,
  end: 0x05,
  reset: 0x06,
  ready: 0x81,
  refused: 0x82,
} as const;

/** The kind and the connection of a frame come before its payload. */
const FRAME_HEADER_BYTES = 5;
const MAX_FRAME_DATA_BYTES = 65_536;
/** The bytes that each side can send on a new connection before the other one grants more. */
const TUNNEL_WINDOW_BYTES = 262_144;
/** The time that Simlock has to open a tunnel. */
const TUNNEL_READY_TIMEOUT_MS = 15_000;
/** The time between two tries to open a tunnel that broke. */
const TUNNEL_RETRY_MS = 3_000;
/** The time that a port of a workspace has to accept a connection. */
const POD_CONNECT_TIMEOUT_MS = 10_000;

const TunnelOpenSchema = z.object({devicePort: z.number()});
const TunnelRefusalSchema = z.object({code: z.string(), message: z.string()});

/** A connection of the phone to a port of the workspace. */
interface TunnelConnection {
  socket: Socket;
  /** The bytes that Simlock still accepts. */
  window: number;
  /** The bytes that wait for a larger window. */
  pending: Buffer[];
  /** Whether the port has sent all it had. */
  hasEnded: boolean;
  /** Whether Simlock knows that. */
  isEndSent: boolean;
}

/**
 * The tunnel that lets a phone reach ports of its workspace as `localhost`. It opens again by itself when
 * it breaks. It only ever connects to these ports, at the address that `findHost` returns.
 */
class PhoneTunnel {
  private readonly url: URL;
  private readonly token: string;
  private readonly ports: readonly number[];
  private readonly findHost: () => Promise<string | null>;
  private readonly connections = new Map<number, TunnelConnection>();
  private socket?: WebSocket;
  private retryTimer?: NodeJS.Timeout;
  private isClosed = false;

  constructor(
    url: URL,
    token: string,
    ports: readonly number[],
    findHost: () => Promise<string | null>,
  ) {
    this.url = url;
    this.token = token;
    this.ports = ports;
    this.findHost = findHost;
  }

  /**
   * Opens the tunnel, and resolves once the phone reaches the ports. Aborting it afterwards does nothing.
   *
   * @throws {PhoneError} If the Mac cannot open one of the ports, or not in time.
   */
  async open(signal?: AbortSignal): Promise<void> {
    const ready = Promise.withResolvers<void>();
    const socket = new WebSocket(this.url, {headers: {authorization: `Bearer ${this.token}`}});
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    let isReady = false;
    const giveUp = () => {
      socket.close();
      ready.reject(new PhoneError('PORT_UNAVAILABLE', 'The Mac did not open the ports in time'));
    };
    const timer = setTimeout(giveUp, TUNNEL_READY_TIMEOUT_MS);
    signal?.addEventListener('abort', giveUp, {once: true});
    if (signal?.aborted) {
      giveUp();
    }

    socket.addEventListener('open', () => {
      const tunnels = this.ports.map(devicePort => ({kind: 'reverse', devicePort}));
      this.sendJson(FRAME.hello, 0, {tunnels});
    });
    socket.addEventListener('message', ({data}) => {
      const frame = Buffer.from(data);
      const [kind] = frame;
      const payload = frame.subarray(FRAME_HEADER_BYTES);
      if (kind === FRAME.ready) {
        isReady = true;
        ready.resolve();
      } else if (kind === FRAME.refused) {
        const refusal = TunnelRefusalSchema.safeParse(JSON.parse(payload.toString())).data;
        ready.reject(
          new PhoneError('PORT_UNAVAILABLE', refusal?.message ?? 'The Mac refused the ports'),
        );
      } else {
        this.handleFrame(kind, frame.readUInt32BE(1), payload);
      }
    });
    // A `close` event follows, and says no less
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('close', () => {
      this.dropConnections();
      ready.reject(new PhoneError('PORT_UNAVAILABLE', 'The Mac does not open ports now'));
      if (isReady) {
        this.retryLater();
      }
    });

    try {
      await ready.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
    }
  }

  close(): void {
    this.isClosed = true;
    clearTimeout(this.retryTimer);
    this.dropConnections();
    this.socket?.close();
  }

  private retryLater(): void {
    if (this.isClosed) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.open().catch((error: Error) => {
        log.warn('Tunnel of a phone not open yet', {...describeError(error)});
        this.retryLater();
      });
    }, TUNNEL_RETRY_MS);
  }

  private dropConnections(): void {
    for (const {socket} of this.connections.values()) {
      socket.destroy();
    }
    this.connections.clear();
  }

  private handleFrame(kind: number | undefined, id: number, payload: Buffer): void {
    if (kind === FRAME.open) {
      this.openConnection(id, payload);
      return;
    }
    const connection = this.connections.get(id);
    if (!connection) {
      return;
    }
    switch (kind) {
      case FRAME.data:
        connection.socket.write(payload, error => {
          if (!error) {
            const credit = Buffer.alloc(4);
            credit.writeUInt32BE(payload.length);
            this.sendFrame(FRAME.credit, id, credit);
          }
        });
        break;
      case FRAME.credit:
        connection.window += payload.readUInt32BE();
        this.flush(id, connection);
        break;
      case FRAME.end:
        connection.socket.end();
        break;
      case FRAME.reset:
        this.connections.delete(id);
        connection.socket.destroy();
        break;
      default:
        // Of a newer Simlock
        break;
    }
  }

  /** Connects the phone to a port of the workspace. What it sends meanwhile waits. */
  private openConnection(id: number, payload: Buffer): void {
    const port = TunnelOpenSchema.safeParse(JSON.parse(payload.toString())).data?.devicePort;
    if (port === undefined || !this.ports.includes(port)) {
      this.sendFrame(FRAME.reset, id);
      return;
    }
    const lookup: LookupFunction = (_hostname, _options, callback) => {
      this.findHost().then(
        host => {
          callback(host === null ? new Error('The workspace has no pod') : null, host ?? '', 4);
        },
        (error: Error) => {
          callback(error, '', 4);
        },
      );
    };
    const socket = connect({
      host: 'workspace',
      port,
      lookup,
      family: 4,
      autoSelectFamily: false,
      allowHalfOpen: true,
    });
    const connection: TunnelConnection = {
      socket,
      window: TUNNEL_WINDOW_BYTES,
      pending: [],
      hasEnded: false,
      isEndSent: false,
    };
    this.connections.set(id, connection);

    const timer = setTimeout(() => {
      socket.destroy();
    }, POD_CONNECT_TIMEOUT_MS);
    socket.on('connect', () => {
      clearTimeout(timer);
    });
    socket.on('data', chunk => {
      // Never a string, as the socket has no encoding
      connection.pending.push(Buffer.from(chunk));
      this.flush(id, connection);
    });
    socket.on('end', () => {
      connection.hasEnded = true;
      this.flush(id, connection);
    });
    socket.on('error', () => undefined);
    socket.on('close', hadError => {
      clearTimeout(timer);
      // Not if Simlock or `flush` has ended it
      if (this.connections.get(id) !== connection) {
        return;
      }
      if (hadError || !connection.hasEnded) {
        this.connections.delete(id);
        this.sendFrame(FRAME.reset, id);
      } else if (connection.pending.length === 0) {
        this.connections.delete(id);
      }
    });
  }

  /** Sends as much of what waits as Simlock accepts, and stops reading the port while it waits. */
  private flush(id: number, connection: TunnelConnection): void {
    const {socket, pending} = connection;
    for (let chunk = pending[0]; chunk && connection.window > 0; chunk = pending[0]) {
      const size = Math.min(chunk.length, connection.window, MAX_FRAME_DATA_BYTES);
      this.sendFrame(FRAME.data, id, chunk.subarray(0, size));
      connection.window -= size;
      if (size === chunk.length) {
        pending.shift();
      } else {
        pending[0] = chunk.subarray(size);
      }
    }
    if (pending.length > 0) {
      socket.pause();
      return;
    }
    socket.resume();
    if (connection.hasEnded && !connection.isEndSent) {
      connection.isEndSent = true;
      this.sendFrame(FRAME.end, id);
      if (socket.destroyed) {
        this.connections.delete(id);
      }
    }
  }

  private sendJson(kind: number, id: number, value: object): void {
    this.sendFrame(kind, id, Buffer.from(JSON.stringify(value)));
  }

  private sendFrame(kind: number, id: number, payload: Buffer = Buffer.alloc(0)): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    const frame = Buffer.alloc(FRAME_HEADER_BYTES + payload.length);
    frame.writeUInt8(kind, 0);
    frame.writeUInt32BE(id, 1);
    payload.copy(frame, FRAME_HEADER_BYTES);
    this.socket.send(frame);
  }
}

/** The settings with which agent-device talks to one phone. */
type AgentDeviceConfig = NonNullable<Parameters<typeof createAgentDeviceClient>[0]>;

/** The settled screen after an action, as agent-device describes it. */
type Settled = Awaited<ReturnType<AgentDeviceClient['interactions']['press']>>['settle'];

/** The bounds of an element or the screen, in the units of the phone. */
interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const ElementReplySchema = z.object({
  node: z.object({
    rect: z.object({x: z.number(), y: z.number(), width: z.number(), height: z.number()}),
  }),
});

/** The result of a command on the Mac. */
interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const OutputEventSchema = z.object({chunk: z.string(), stream: z.enum(['stdout', 'stderr'])});
const ExitEventSchema = z.object({exitCode: z.number()});

/** The facts about a phone that has started. */
interface SimlockPhoneOptions {
  api: SimlockApi;
  /** The URL on this machine that leads to agent-device, through Simlock. */
  agentDeviceUrl: string;
  lease: Lease;
  loanId: string;
  platform: PhonePlatform;
  real: boolean;
  cpu: MacCpu;
  /** The key that only works for this phone. */
  secret: string;
  /** The folder for what agent-device keeps on this machine, which is deleted with the phone. */
  folder: string;
  findHost: () => Promise<string | null>;
}

/** A phone that Simlock has lent, used through agent-device. */
class SimlockPhone implements Phone {
  readonly leaseId: string;
  readonly cpu: MacCpu;
  readonly description: string;
  private readonly options: SimlockPhoneOptions;
  /** The client of agent-device's own loan of the phone. Only `run` uses it, and replaces it. */
  private client: AgentDeviceClient;
  private tunnel?: PhoneTunnel;
  /** The bundle ID or package of the app that was opened last. */
  private openedApp?: string;
  /** The app whose log is being read. */
  private loggedApp?: string;
  /** The place in that log up to which the agent has read it. */
  private logCursor?: string;
  /** The time up to which the agent knows of crashes, in seconds since 1970. */
  private crashesReadAt = Math.floor(Date.now() / 1_000);
  /** The part of the screen that the app takes, as of the last look. */
  private viewport?: {width: number; height: number};

  private constructor(options: SimlockPhoneOptions, client: AgentDeviceClient) {
    const {lease, cpu, platform, real} = options;
    const system = platform === 'ios' ? 'iOS' : 'Android API';
    this.options = options;
    this.client = client;
    this.leaseId = lease.id;
    this.cpu = cpu;
    this.description = `${lease.device}, ${system} ${lease.os}${real ? ', real phone' : ''}`;
  }

  /** Returns a phone that agent-device can use. */
  static async join(options: SimlockPhoneOptions, signal: AbortSignal): Promise<SimlockPhone> {
    return new SimlockPhone(options, await joinPhone(options, signal));
  }

  async setPorts(ports: readonly number[], signal?: AbortSignal): Promise<void> {
    this.tunnel?.close();
    this.tunnel = undefined;
    if (ports.length === 0) {
      return;
    }
    const {api, secret, findHost} = this.options;
    const url = new URL(`${leasePath(this.leaseId)}/tunnel`, api.url);
    url.protocol = 'ws:';
    const tunnel = new PhoneTunnel(url, secret, ports, findHost);
    this.tunnel = tunnel;
    await tunnel.open(signal);
  }

  async install(path: string, signal: AbortSignal): Promise<void> {
    // -r replaces the app, and -t takes builds that are only for tests. Simlock only uninstalls the apps of
    // the current user, so a real phone must not get them in its other profiles, such as Secure Folder
    const args = this.isIphone
      ? ['install', path]
      : ['install', '-r', '-t', ...(this.options.real ? ['--user', 'current'] : []), path];
    const {exitCode, stdout, stderr} = await this.execute(args, signal);
    if (exitCode === 0) {
      return;
    }
    const output = `${stdout}\n${stderr}`;
    if (output.includes('No such file or directory')) {
      throw new PhoneError('BUILD_NOT_FOUND', 'The Mac does not have this build');
    }
    if (output.includes('INSTALL_FAILED_NO_MATCHING_ABIS')) {
      throw new PhoneError(
        'PHONE_FAILED',
        `This APK has no ${this.cpu} native code for this phone.`,
      );
    }
    throw new PhoneError('PHONE_FAILED', `The app was not installed:\n${output.trim()}`);
  }

  async open({app, url, restart}: OpenTarget, signal: AbortSignal): Promise<Screen> {
    const {platform} = this.options;
    const {appId} = await this.run(signal, client =>
      client.apps.open({
        ...(app === undefined ? {app: url} : {app, url}),
        platform,
        relaunch: restart,
        // This looks at the screen itself, as a message of Android could cover it
        snapshot: false,
        signal,
      }),
    );
    // A link alone can leave the app unknown, which is then most likely the same
    this.openedApp = appId ?? app ?? this.openedApp;
    await this.followLog(signal);
    return this.look({waitMs: 0, picture: false}, signal);
  }

  async look({waitFor, waitMs, picture}: LookOptions, signal: AbortSignal): Promise<Screen> {
    const isShown = waitFor === undefined || (await this.waitForText(waitFor, waitMs, signal));
    const elements = await this.readScreen(signal);
    return {
      text: isShown
        ? elements
        : `The text did not show within ${Math.round(waitMs / 1_000)} seconds.\n\n${elements}`,
      picture: picture ? await this.takePicture(signal) : undefined,
    };
  }

  async tap(element: string, signal: AbortSignal): Promise<string> {
    const {settle} = await this.run(signal, client =>
      client.interactions.press({ref: element, ...SETTLE, signal}),
    );
    return this.describeChange(settle, signal);
  }

  async type({text, element, clear, submit}: TypedText, signal: AbortSignal): Promise<string> {
    if (element !== undefined && clear) {
      const {settle} = await this.run(signal, client =>
        client.interactions.fill({ref: element, text, ...SETTLE, signal}),
      );
      if (!submit) {
        return this.describeChange(settle, signal);
      }
    } else {
      if (element !== undefined) {
        // Gives it the focus
        await this.run(signal, client =>
          client.interactions.press({ref: element, ...SETTLE, signal}),
        );
      }
      await this.run(signal, client => client.interactions.type({text, signal}));
    }
    if (submit) {
      await this.run(signal, client => client.command.keyboard({action: 'enter', signal}));
    }
    // agent-device cannot say what changed since before these
    await this.waitUntilStable(signal);
    return this.readScreen(signal);
  }

  async scroll(
    direction: ScrollDirection,
    element: string | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    if (element === undefined) {
      const {settle} = await this.run(signal, client =>
        client.interactions.scroll({direction, ...SETTLE, signal}),
      );
      return this.describeChange(settle, signal);
    }
    const reply = await this.run(signal, client =>
      client.interactions.get({ref: element, format: 'attrs', signal}),
    );
    const {rect} = ElementReplySchema.parse(reply).node;
    const {from, to} = scrollPath(clip(rect, this.viewport), direction);
    const answer = await this.run(signal, client =>
      client.interactions.swipe({from, to, ...SETTLE, signal}),
    );
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: its types leave out what each action returns
    return this.describeChange((answer as {settle?: Settled}).settle, signal);
  }

  async back(signal: AbortSignal): Promise<string> {
    const {settle} = await this.run(signal, client => client.command.back({...SETTLE, signal}));
    return this.describeChange(settle, signal);
  }

  async readLogs(signal: AbortSignal): Promise<string> {
    const app = this.openedApp;
    if (app === undefined) {
      throw new PhoneError('PHONE_FAILED', 'No app was opened on this phone yet');
    }
    await this.followLog(signal);
    const lines = await this.readLogLines(signal);
    const crashes = this.isIphone
      ? await this.readIphoneCrashes(app, signal)
      : await this.readAndroidCrashes(signal);
    const shown = takeLast(lines, MAX_LOG_LENGTH);
    const count =
      shown.length < lines.length ? `, the last ${shown.length} of ${lines.length}` : '';
    return [
      `# Crashes since the last call\n\n${crashes.join('\n') || 'None'}`,
      `# Log of ${app} since the last call${count}\n\n${shown.join('\n') || 'Nothing'}`,
    ].join('\n\n');
  }

  close(): void {
    this.tunnel?.close();
    void rm(this.options.folder, {recursive: true, force: true}).catch((error: Error) => {
      log.warn('Folder of a phone not deleted', {error});
    });
  }

  private get isIphone(): boolean {
    return this.options.platform === 'ios';
  }

  /**
   * Returns what agent-device does. If agent-device has restarted on the Mac and forgot the phone, joins it
   * again, goes on with the log of the opened app, and calls `act` once more.
   *
   * @throws {PhoneError}
   */
  private async run<Result>(
    signal: AbortSignal,
    act: (client: AgentDeviceClient) => Promise<Result>,
  ): Promise<Result> {
    try {
      return await act(this.client);
    } catch (error) {
      if (signal.aborted || reasonOf(error) !== 'LEASE_NOT_FOUND') {
        throw toPhoneError(error, signal);
      }
    }
    try {
      const client = await joinPhone(this.options, signal);
      this.client = client;
      this.loggedApp = undefined;
      this.logCursor = undefined;
      try {
        await this.startLog(client, signal);
      } catch (error) {
        this.skipLog(error, signal);
      }
      return await act(client);
    } catch (error) {
      throw toPhoneError(error, signal);
    }
  }

  /** Runs `simctl` or `adb` for this phone on the Mac, with the key that borrows phones. */
  private async execute(args: string[], signal: AbortSignal): Promise<CommandResult> {
    const tool = this.isIphone ? 'simctl' : 'adb';
    try {
      return await this.options.api.execute(this.leaseId, tool, args, signal);
    } catch (error) {
      throw toPhoneError(error, signal);
    }
  }

  /** Waits for a text on the screen. Returns whether it showed in time. */
  private async waitForText(text: string, waitMs: number, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const isShown = await this.run(signal, async client => {
        const timeoutMs = Math.max(Math.min(deadline - Date.now(), WAIT_SLICE_MS), 1_000);
        try {
          await client.command.wait({text, timeoutMs, signal});
          return true;
        } catch (error) {
          if (reasonOf(error) !== 'wait_target_absent') {
            throw error;
          }
          return false;
        }
      });
      if (isShown) {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      // Could cover the app that shows it
      await this.capture(signal);
    }
  }

  private async waitUntilStable(signal: AbortSignal): Promise<void> {
    try {
      await this.run(signal, client =>
        client.command.wait({
          stable: true,
          quietMs: SETTLE_QUIET_MS,
          timeoutMs: SETTLE_TIMEOUT_MS,
          signal,
        }),
      );
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      // A screen that never stops moving can still be read
      log.info('Screen of a phone did not settle', {...describeError(error)});
    }
  }

  /** Returns the elements of the screen, one on each line. */
  private async readScreen(signal: AbortSignal): Promise<string> {
    const {nodes, truncated} = await this.capture(signal);
    const lines = nodes.flatMap(node => formatElement(node) ?? []);
    if (lines.length === 0) {
      return 'The screen has no elements that can be read. Ask for a picture of it.';
    }
    return [...lines, ...(truncated ? ['… [more elements were left out]'] : [])].join('\n');
  }

  /**
   * Returns the elements of the screen. Answers "Wait" first when Android says that the system itself is
   * not responding, as it does on a slow Mac. The same message about the app stays, for the agent.
   */
  private async capture(signal: AbortSignal) {
    for (let answers = 0; ; answers++) {
      const snapshot = await this.run(signal, client =>
        client.capture.snapshot({interactiveOnly: true, signal}),
      );
      this.viewport = snapshot.viewport;
      const wait = snapshot.nodes.find(({identifier}) => identifier === 'android:id/aerr_wait');
      if (
        this.isIphone ||
        !wait ||
        answers === MAX_ANR_ANSWERS ||
        !(await this.isAboutSystem(signal))
      ) {
        return snapshot;
      }
      try {
        await this.run(signal, client =>
          client.interactions.press({ref: `@${wait.ref}`, ...SETTLE, signal}),
        );
      } catch (error) {
        // It may have gone by itself, which the next look tells
        if (signal.aborted) {
          throw error;
        }
      }
    }
  }

  /** Returns whether the message that covers the screen is about something else than the opened app. */
  private async isAboutSystem(signal: AbortSignal): Promise<boolean> {
    const command = 'dumpsys window displays | grep mCurrentFocus';
    const {stdout} = await this.execute(['shell', command], signal);
    const subject = /Application Not Responding: ([\w.]+)/.exec(stdout)?.[1];
    return subject !== undefined && subject !== this.openedApp;
  }

  /** Returns what an action changed on the screen, or all of the screen if agent-device cannot tell. */
  private async describeChange(settle: Settled, signal: AbortSignal): Promise<string> {
    const diff = settle?.diff;
    const isCovered = diff?.lines.some(({text}) => text.includes("isn't responding")) ?? false;
    if (!diff || diff.truncated || diff.summary.unchanged === 0 || isCovered) {
      return this.readScreen(signal);
    }
    const lines = diff.lines.flatMap(({kind, text}) => {
      if (isNoise(text)) {
        return [];
      }
      switch (kind) {
        case 'added':
          return [`+ ${text}`];
        case 'removed':
          // Without its reference, which may now be that of another element
          return [`- ${text.replace(/^\s*@e\d+ /, '')}`];
        default:
          return [];
      }
    });
    if (lines.length === 0) {
      return `Nothing changed. The screen is still:\n\n${await this.readScreen(signal)}`;
    }
    return `What changed on the screen. Look at the phone for the other elements:\n\n${lines.join('\n')}`;
  }

  private async takePicture(signal: AbortSignal): Promise<Picture> {
    const path = join(this.options.folder, 'screen.png');
    await this.run(signal, client =>
      client.capture.screenshot({
        path,
        // That of an iPhone is small already
        ...(this.isIphone ? {} : {scale: ANDROID_PICTURE_SCALE}),
        signal,
      }),
    );
    return {data: await readFile(path, 'base64'), mimeType: 'image/png'};
  }

  /** Makes agent-device keep the log of the opened app. A failure only makes that log shorter. */
  private async followLog(signal: AbortSignal): Promise<void> {
    try {
      await this.run(signal, client => this.startLog(client, signal));
    } catch (error) {
      this.skipLog(error, signal);
    }
  }

  /** Makes a client keep the log of the opened app, if there is one and its log is not kept yet. */
  private async startLog({observability}: AgentDeviceClient, signal: AbortSignal): Promise<void> {
    if (this.openedApp === undefined || this.openedApp === this.loggedApp) {
      return;
    }
    if (this.loggedApp !== undefined) {
      await observability.logs({action: 'stop', signal});
      this.loggedApp = undefined;
    }
    const {cursor} = await observability.logs({action: 'start', signal});
    this.logCursor = cursor;
    this.loggedApp = this.openedApp;
  }

  /** Goes on without the log of the app after `startLog` failed, unless the call was aborted. */
  private skipLog(error: unknown, signal: AbortSignal): void {
    if (signal.aborted) {
      throw toPhoneError(error, signal);
    }
    log.warn('Log of an app not kept', {...describeError(error)});
  }

  /** Returns the lines of the app itself that it logged since the last call. */
  private async readLogLines(signal: AbortSignal): Promise<string[]> {
    const lines: string[] = [];
    let hasMore = true;
    while (hasMore) {
      const page = await this.run(signal, async client =>
        // `run` may have joined the phone again, but not its log
        this.loggedApp === undefined
          ? null
          : client.observability.logs({
              action: 'read',
              limit: LOG_PAGE_SIZE,
              cursor: this.logCursor,
              signal,
            }),
      );
      if (!page) {
        break;
      }
      this.logCursor = page.endCursor;
      hasMore = page.nextCursor !== undefined;
      for (const {kind, raw, level = 'info', source = ''} of page.entries) {
        const isFromApp = this.isIphone
          ? isFromIphoneApp(raw)
          : level !== 'debug' || source.startsWith('ReactNative');
        if (kind === 'log' && isFromApp) {
          lines.push(raw);
        }
      }
    }
    return lines;
  }

  private async readAndroidCrashes(signal: AbortSignal): Promise<string[]> {
    const args = ['logcat', '-b', 'crash', '-d', '-v', 'epoch', '-s', 'AndroidRuntime:E'];
    const {stdout} = await this.execute(args, signal);
    const lines = stdout.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\.\d+\s/.exec(line);
      if (!match) {
        return [];
      }
      const time = Number(match[1]);
      return time > this.crashesReadAt ? [{time, line}] : [];
    });
    this.crashesReadAt = Math.max(this.crashesReadAt, ...lines.map(({time}) => time));
    return lines.slice(-MAX_CRASH_LINES).map(({line}) => line);
  }

  /** Returns a line for each time that the app got a fatal signal, which only the system logs. */
  private async readIphoneCrashes(app: string, signal: AbortSignal): Promise<string[]> {
    const args = [
      ...['spawn', this.options.lease.address, 'log', 'show', '--style', 'compact'],
      ...['--start', `@${this.crashesReadAt}`, '--predicate', CRASH_PREDICATE],
    ];
    const readAt = Math.floor(Date.now() / 1_000);
    const {stdout} = await this.execute(args, signal);
    // Not before, or the next call would miss the crashes that this one could not read
    this.crashesReadAt = readAt;
    return stdout.split('\n').flatMap(line => {
      // 2 stands for a signal. Simlock and agent-device stop an app in other ways
      const match = /^(\S+ \S+).*\[app<([\w.-]+)[^\]]*\] termination .*\(2, (\d+), \d+\)/.exec(
        line,
      );
      const isCrash = match?.[2] === app && !STOP_SIGNALS.includes(match[3] ?? '');
      return isCrash ? [`${match[1]} ${app} crashed with signal ${match[3]}`] : [];
    });
  }
}

/** Makes agent-device use the phone of a lease, and returns a client that is bound to it. */
async function joinPhone(
  {agentDeviceUrl, lease, loanId, platform, secret, folder}: SimlockPhoneOptions,
  signal: AbortSignal,
): Promise<AgentDeviceClient> {
  const config: AgentDeviceConfig = {
    daemonBaseUrl: agentDeviceUrl,
    daemonAuthToken: secret,
    // Each phone has its own, or they would share one
    session: `sofa-${loanId}`,
    stateDir: folder,
  };
  // Without the variables of this process, which could name another server
  const host = {env: {}, cwd: folder};
  // Simlock puts its own name and ID in their place
  const names = {tenant: 'sofa', runId: loanId, clientId: randomBytes(8).toString('hex')};
  const joined = await createAgentDeviceClient(config, {host}).leases.allocate({
    ...names,
    leaseId: randomBytes(16).toString('hex'),
    leaseBackend: platform === 'ios' ? 'ios-instance' : 'android-instance',
    leaseProvider: 'proxy',
    // Only `returnPhone` ends the loan
    retainOnClose: true,
    ttlMs: LEASE_TTL_MS,
    signal,
  });
  log.info('Phone joined', {loanId, leaseId: lease.id});
  return createAgentDeviceClient(
    {
      ...config,
      tenant: joined.tenantId,
      runId: joined.runId,
      leaseId: joined.leaseId,
      leaseBackend: joined.backend,
      leaseProvider: 'proxy',
      clientId: joined.clientId ?? names.clientId,
      deviceKey: joined.deviceKey,
    },
    {host},
  );
}

/** Returns the reason that an error of agent-device gives, or undefined. */
function reasonOf(error: unknown): unknown {
  return isAgentDeviceError(error) ? error.details?.reason : undefined;
}

/** Returns whether agent-device failed as Simlock could not reach the Mac. */
function isMacAway(error: unknown): boolean {
  const reason = reasonOf(error);
  return reason === 'WORKER_UNREACHABLE' || reason === 'SIMLOCK_UNAVAILABLE';
}

/** The reasons of agent-device for refusing an element that an earlier answer named. */
const OUTDATED_ELEMENT_REASONS: readonly unknown[] = [
  'plain_ref_requires_complete_frame',
  'ref_frame_expired',
  'ref_generation_mismatch',
  'ref_not_found',
];

/** Returns the error that tells an agent why agent-device or Simlock failed. */
function toPhoneError(error: unknown, signal: AbortSignal): unknown {
  if (error instanceof PhoneError) {
    return error;
  }
  if (signal.aborted) {
    return new PhoneError(
      'PHONE_TIMEOUT',
      'The phone did not finish in time. It may still do it: look at it again',
      {cause: error},
    );
  }
  if (error instanceof PhoneUnavailableError) {
    return macUnavailable(error);
  }
  if (error instanceof SimlockError) {
    const {code, message} = error;
    if (code === 'UNKNOWN_LEASE' || code === 'EXEC_LEASE_ENDED') {
      return phoneLost(error);
    }
    return TEMPORARY_CODES.has(code)
      ? macUnavailable(error)
      : new PhoneError('PHONE_FAILED', message, {cause: error});
  }
  if (!isAgentDeviceError(error)) {
    return error;
  }

  const reason = reasonOf(error);
  const {code, message, details} = error;
  if (OUTDATED_ELEMENT_REASONS.includes(reason)) {
    return new PhoneError(
      'ELEMENT_OUTDATED',
      'The latest answer has no such element. Look at the phone again, and use the new references',
      {cause: error},
    );
  }
  if (
    reason === 'LEASE_ENDED_BY_HOST' ||
    code === 'UNAUTHORIZED' ||
    // The key of a phone ends with its loan
    message.includes('Unknown bearer token')
  ) {
    return phoneLost(error);
  }
  if (isMacAway(error)) {
    return macUnavailable(error);
  }
  if (details?.runnerErrorCode === 'APP_NOT_RUNNING') {
    return new PhoneError(
      'PHONE_FAILED',
      'The app does not run. If it was open, its logs say whether it crashed. Open it again',
      {cause: error},
    );
  }
  const hint = typeof details?.hint === 'string' ? details.hint : '';
  // Those about its own commands mean nothing here
  const isUseful = hint !== '' && !/diagnostics log|\bhelp\b|snapshot|--/.test(hint);
  return new PhoneError('PHONE_FAILED', isUseful ? `${message}\n${hint}` : message, {cause: error});
}

function phoneLost(cause: Error): PhoneError {
  return new PhoneError('PHONE_LOST', 'The Mac took the phone back. Borrow another one', {cause});
}

function macUnavailable(cause: Error): PhoneError {
  return new PhoneError('MAC_UNAVAILABLE', 'The Mac does not answer. Try again in a minute', {
    cause,
  });
}

/** Returns the last lines that fit in `maxLength` characters together. */
function takeLast(lines: readonly string[], maxLength: number): string[] {
  let length = 0;
  const start = lines.findLastIndex(line => {
    length += line.length + 1;
    return length > maxLength;
  });
  return lines.slice(start + 1);
}

/** The libraries of iOS that log what the code of an app says, such as `NSLog`. */
const APP_LOG_LIBRARIES = ['Foundation', 'libswiftCore.dylib'];

/**
 * Returns whether the code of an app wrote a line of its log, and not one of the many libraries of iOS,
 * which mostly log what agent-device does.
 */
function isFromIphoneApp(line: string): boolean {
  // Date, time, level, process, then the subsystem or the library
  const match = /^\S+ \S+ (\w+) +(.+?)\[[\d:a-f]+\] (?:\[([^\]:]+)[^\]]*\]|\(([^)]+)\))?/.exec(
    line,
  );
  if (!match) {
    return true;
  }
  const [, level, process, subsystem, library] = match;
  if (level === 'A') {
    return false;
  }
  if (subsystem !== undefined) {
    return !subsystem.startsWith('com.apple.');
  }
  return library === undefined || library === process || APP_LOG_LIBRARIES.includes(library);
}

/** Returns the result of a command from the events that Simlock answers with. */
function parseCommandEvents(text: string): CommandResult {
  const result: CommandResult = {exitCode: -1, stdout: '', stderr: ''};
  for (const block of text.split('\n\n')) {
    const name = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (data === undefined) {
      continue;
    }
    const value: unknown = JSON.parse(data);
    if (name === 'output') {
      const {stream, chunk} = OutputEventSchema.parse(value);
      result[stream] += chunk;
    } else if (name === 'exit') {
      result.exitCode = ExitEventSchema.parse(value).exitCode;
    } else if (name === 'error') {
      result.stderr += ErrorSchema.safeParse(value).data?.error.message ?? 'The command failed';
    }
  }
  return result;
}

/** The kinds of elements that `phone_scroll` can name, even without a text. */
const SCROLLABLE_KINDS = ['collection', 'list', 'scroll-area', 'table', 'web-view'];

/** Returns the line of an element, or null for a key, or one that says nothing and cannot scroll. */
function formatElement(node: SnapshotNode): string | null {
  const {ref, kind = 'other', label, value, identifier} = node;
  // `phone_type` types, and a keyboard has dozens of them
  if (kind === 'key') {
    return null;
  }
  const name = label || identifier;
  const content = node.password ? undefined : value;
  if (!name && !content && !SCROLLABLE_KINDS.includes(kind)) {
    return null;
  }
  const states = [
    node.enabled === false && 'disabled',
    node.focused === true && 'focused',
    node.selected === true && 'selected',
  ].filter(state => state !== false);
  return [
    `@${ref} [${kind}]`,
    ...(name ? [JSON.stringify(name)] : []),
    ...(content && content !== name ? [`= ${JSON.stringify(content)}`] : []),
    ...(states.length > 0 ? [`(${states.join(', ')})`] : []),
  ].join(' ');
}

/** Returns whether agent-device describes an element that `formatElement` would leave out. */
function isNoise(text: string): boolean {
  const [, kind = '', content = ''] = /^\s*@e\d+ \[([\w-]+)\](.*)$/.exec(text) ?? [];
  return kind === 'key' || (content.trim() === '' && !SCROLLABLE_KINDS.includes(kind));
}

/** Returns the part of an element that is on the screen, which starts at 0. */
function clip(
  {x, y, width, height}: Bounds,
  screen: {width: number; height: number} | undefined,
): Bounds {
  if (!screen) {
    return {x, y, width, height};
  }
  const left = Math.max(x, 0);
  const top = Math.max(y, 0);
  return {
    x: left,
    y: top,
    width: Math.max(Math.min(x + width, screen.width) - left, 0),
    height: Math.max(Math.min(y + height, screen.height) - top, 0),
  };
}

interface Point {
  x: number;
  y: number;
}

/** Returns the way of a finger that scrolls an element: it moves up to show what is below. */
function scrollPath(
  {x, y, width, height}: Bounds,
  direction: ScrollDirection,
): {from: Point; to: Point} {
  const reachX = direction === 'left' || direction === 'right' ? width * SCROLL_REACH : 0;
  const reachY = direction === 'up' || direction === 'down' ? height * SCROLL_REACH : 0;
  const sign = direction === 'down' || direction === 'right' ? 1 : -1;
  const at = (side: number): Point => ({
    x: Math.round(x + width / 2 + side * reachX),
    y: Math.round(y + height / 2 + side * reachY),
  });
  return {from: at(sign), to: at(-sign)};
}

/** The phones of Macs that are connected to a gateway of Simlock. */
class SimlockDriver implements PhoneDriver {
  private readonly api: SimlockApi;
  private readonly proxy: LoopbackProxy;

  constructor(url: URL, token: string) {
    this.api = new SimlockApi(url, token);
    this.proxy = new LoopbackProxy(url);
  }

  async getMacStatus(): Promise<MacStatus> {
    let status: z.infer<typeof StatusSchema>;
    try {
      status = await this.api.send(StatusSchema, 'GET', '/v1/status', {timeoutMs: 3_000});
    } catch (error) {
      log.warn('Simlock has no status', {...describeError(error)});
      return {state: 'unknown'};
    }
    const macs = status.workers.filter(({connection}) => connection === 'connected');
    if (macs.length === 0) {
      return {state: 'disconnected'};
    }
    const phone = macs
      .flatMap(({drained, devices = []}) => (drained ? [] : devices))
      // Simlock keeps the record of a phone that is no longer registered for a while
      .find(
        ({physical, state, spec}) => physical && spec.platform === 'android' && state !== 'deleted',
      );
    const realAndroid = phone && toRealAndroidState(phone);
    return {state: 'connected', ...(realAndroid === undefined ? {} : {realAndroid})};
  }

  async startPhone(request: PhoneRequest, signal: AbortSignal): Promise<Phone> {
    const {loanId, platform, real, findHost} = request;
    let leaseId: string | undefined;
    let folder: string | undefined;
    try {
      // Sofa may have restarted while it waited for this phone
      const started = (await this.listLeases()).find(lease => lease.loanId === loanId);
      leaseId = started?.leaseId ?? (await this.requestLease(request, signal));
      if (real) {
        await this.wakeScreen(leaseId, signal);
      }
      const [{lease}, {secret}] = await Promise.all([
        this.api.send(z.object({lease: LeaseSchema}), 'GET', leasePath(leaseId), {signal}),
        this.api.send(z.object({secret: z.string()}), 'POST', `${leasePath(leaseId)}/handovers`, {
          signal,
        }),
      ]);
      folder = await mkdtemp(join(tmpdir(), 'sofa-phone-'));
      return await SimlockPhone.join(
        {
          api: this.api,
          agentDeviceUrl: `${await this.proxy.getOrigin()}/v1/agent-device`,
          lease,
          loanId,
          platform,
          real,
          cpu: real ? await this.readPhoneCpu(leaseId, signal) : await this.findMacCpu(lease),
          secret,
          folder,
          findHost,
        },
        signal,
      );
    } catch (error) {
      if (folder !== undefined) {
        await rm(folder, {recursive: true, force: true});
      }
      if (leaseId !== undefined) {
        await this.returnPhone(leaseId).catch((returnError: unknown) => {
          log.warn('Phone not returned yet', {loanId, ...describeError(returnError)});
        });
      }
      signal.throwIfAborted();
      const isUnregistered = error instanceof SimlockError && error.code === 'UNKNOWN_MODEL';
      throw real && isUnregistered ? await this.explainUnregistered(error) : toStartError(error);
    }
  }

  async listLeases(): Promise<PhoneLease[]> {
    try {
      const {leases} = await this.api.send(LeaseListSchema, 'GET', '/v1/leases');
      return leases.map(({id, runId}) => ({leaseId: id, loanId: runId ?? null}));
    } catch (error) {
      throw toDriverError(error);
    }
  }

  async renewLease(leaseId: string): Promise<boolean> {
    try {
      await this.api.send(z.unknown(), 'POST', `${leasePath(leaseId)}/renew`);
      return true;
    } catch (error) {
      if (error instanceof SimlockError && error.code === 'UNKNOWN_LEASE') {
        return false;
      }
      throw toDriverError(error);
    }
  }

  async returnPhone(leaseId: string): Promise<void> {
    try {
      await this.api.sendForText('DELETE', leasePath(leaseId));
    } catch (error) {
      if (!(error instanceof SimlockError && error.code === 'UNKNOWN_LEASE')) {
        throw toDriverError(error);
      }
    }
  }

  async close(): Promise<void> {
    this.proxy.close();
  }

  /** Asks Simlock for a clean phone, and returns the ID of its lease once it has started. */
  private async requestLease(
    {loanId, platform, real, full, onStarting}: PhoneRequest,
    signal: AbortSignal,
  ): Promise<string> {
    let {request} = await this.api.send(LeaseRequestSchema, 'POST', '/v1/lease-requests', {
      body: {
        platform,
        // Tells which loan a lease is for
        runId: loanId,
        ttlMs: LEASE_TTL_MS,
        ...(platform === 'ios' ? {device: IPHONE_MODEL, mode: full ? 'full' : 'slim'} : {}),
        // Simlock allows one request in line for each platform, so one for a phone that is unplugged would
        // keep all workspaces from the emulator
        ...(real ? {physical: true, noWait: true} : {}),
      },
      signal,
    });
    onStarting();
    const path = `/v1/lease-requests/${encodeURIComponent(request.id)}`;
    try {
      while (!request.lease) {
        const {error} = request;
        if (error || request.state === 'cancelled') {
          throw new SimlockError(error?.code ?? 'CANCELLED', error?.message ?? '');
        }
        ({request} = await this.api.send(
          LeaseRequestSchema,
          'GET',
          `${path}?wait=${START_POLL_SECONDS}`,
          {signal, timeoutMs: START_POLL_SECONDS * 1_000 + REQUEST_TIMEOUT_MS},
        ));
      }
    } catch (error) {
      if (signal.aborted) {
        // Simlock refuses once it has begun to start the phone
        await this.api.sendForText('DELETE', path).catch(() => undefined);
      }
      throw error;
    }
    return request.lease.id;
  }

  /**
   * Returns the error for a Mac that knows no real Android phone. Another try only makes sense if the Mac is
   * away, as Simlock may then not know its phones.
   */
  private async explainUnregistered(cause: SimlockError): Promise<Error> {
    const {state} = await this.getMacStatus();
    return state === 'connected'
      ? new PhoneStartError('No real Android phone is registered on the Mac.', {
          cause,
          retryable: false,
        })
      : new PhoneUnavailableError('The Mac with the real Android phone is away', {cause});
  }

  /** Turns the screen of a real phone on, as a dark one has no elements. It is lent even if that fails. */
  private async wakeScreen(leaseId: string, signal: AbortSignal): Promise<void> {
    try {
      const args = ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'];
      await this.api.execute(leaseId, 'adb', args, signal);
    } catch (error) {
      signal.throwIfAborted();
      log.warn('Screen of a real phone not turned on', {leaseId, ...describeError(error)});
    }
  }

  /**
   * Returns the processor of a real Android phone, which is not that of its Mac.
   *
   * @throws {PhoneStartError} If the phone does not say, or no build can be for it.
   */
  private async readPhoneCpu(leaseId: string, signal: AbortSignal): Promise<MacCpu> {
    const args = ['shell', 'getprop', 'ro.product.cpu.abi'];
    const {exitCode, stdout} = await this.api.execute(leaseId, 'adb', args, signal);
    if (exitCode !== 0) {
      throw new PhoneStartError('The real Android phone does not tell its processor');
    }
    const abi = stdout.trim();
    const cpu = CPU_OF_ABI.get(abi);
    if (cpu === undefined) {
      throw new PhoneStartError(`No build can be for the processor of the phone, ${abi}`);
    }
    return cpu;
  }

  /** Returns the processor of the Mac that lends a phone, which its simulators and emulators share. */
  private async findMacCpu({workerId}: Lease): Promise<MacCpu> {
    const {workers} = await this.api.send(StatusSchema, 'GET', '/v1/status');
    const arch = workers.find(({id}) => id === workerId)?.host?.arch;
    // Simlock uses the names of Node
    return arch === 'arm64' ? 'arm64' : 'x86_64';
  }
}

/**
 * Returns the way to the phones that `SOFA_SIMLOCK_URL` and `SOFA_SIMLOCK_TOKEN` describe, or null if
 * there are none.
 *
 * @throws {Error} If they are incomplete or not valid. The message never contains the token.
 */
export function createPhoneDriver(env: NodeJS.ProcessEnv): PhoneDriver | null {
  const urlText = env.SOFA_SIMLOCK_URL ?? '';
  const token = env.SOFA_SIMLOCK_TOKEN ?? '';
  if (urlText === '' && token === '') {
    return null;
  }
  if (urlText === '' || token === '') {
    throw new Error('SOFA_SIMLOCK_URL and SOFA_SIMLOCK_TOKEN need each other');
  }
  const url = URL.parse(urlText);
  // The gateway is in the same cluster, and speaks no HTTPS
  if (
    url?.protocol !== 'http:' ||
    url.pathname !== '/' ||
    url.username !== '' ||
    url.search !== ''
  ) {
    throw new Error(
      "Invalid SOFA_SIMLOCK_URL: it must be the http URL of Simlock's gateway, without a path",
    );
  }
  // fetch refuses other characters with an error that shows them
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('Invalid SOFA_SIMLOCK_TOKEN: it must be printable ASCII without spaces');
  }
  return new SimlockDriver(url, token);
}
