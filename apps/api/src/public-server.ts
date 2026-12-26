import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
  STATUS_CODES,
  request as sendRequest,
} from 'node:http';
import type {Socket} from 'node:net';
import {pipeline} from 'node:stream/promises';
import {getRequestListener} from '@hono/node-server';
import {isAllowedPreviewPort} from '@sofa/contract';
import type {Hono} from 'hono';
import type {Database} from './database.ts';
import type {WorkspaceCluster} from './k8s.ts';
import {log} from './log.ts';
import {matchPreviewHost, normalizeHost, type PreviewHost} from './preview-url.ts';
import {resourceName} from './workspace-manifests.ts';
import {
  findWorkspaceByPreviewToken,
  isPodOfWorkspace,
  type PreviewedWorkspace,
} from './workspace-store.ts';

/** The time running requests get to end when the server closes. */
const DRAIN_TIMEOUT_MS = 5_000;
/** The time a pod's address is used before Kubernetes is asked again. */
const POD_IP_TTL_MS = 5_000;
/** The time a request waits for Kubernetes. */
const GET_POD_TIMEOUT_MS = 2_000;
/** The most bytes that a pod's refusal of a WebSocket can have. The rest is cut. */
const MAX_REFUSAL_BYTES = 64 * 1024;

/** The headers that only concern one connection, besides those that `Connection` names. */
const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** The headers of every answer: the address is a secret, for other sites and search engines. */
const PRIVACY_HEADERS = {
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};

/** The codes of the errors after which a pod may have another address. */
const CONNECT_ERROR_CODES: readonly unknown[] = [
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
];

/** The limits of the previews. */
export interface PreviewLimits {
  /** The time a pod gets to accept a connection. */
  connectTimeoutMs: number;
  /** The time a WebSocket gets to open. */
  handshakeTimeoutMs: number;
  /** The time a connection gets to end once one side has. */
  halfCloseTimeoutMs: number;
  /** The most WebSockets of a workspace. */
  maxWebSocketsPerWorkspace: number;
  /** The most WebSockets of all workspaces. */
  maxWebSockets: number;
}

const DEFAULT_LIMITS: PreviewLimits = {
  connectTimeoutMs: 10_000,
  handshakeTimeoutMs: 15_000,
  halfCloseTimeoutMs: 5_000,
  maxWebSocketsPerWorkspace: 64,
  maxWebSockets: 256,
};

interface PublicServerOptions {
  database: Database;
  cluster: WorkspaceCluster;
  /** The domain that previews are under. Without it, there are none. */
  previewDomain?: string;
  /**
   * The only host that `fallbackApp` answers on, from `parseWebhookHost`. It can be under
   * `previewDomain`. Without it, `fallbackApp` answers on all hosts that are not under that domain.
   */
  webhookHost?: string;
  /** The app that answers the requests that are not for previews. */
  fallbackApp: Hono;
  /** The limits of previews to change, in tests. */
  previewLimits?: Partial<PreviewLimits>;
  drainTimeoutMs?: number;
}

/** The server that the internet reaches. */
export interface PublicServer {
  /** The server to listen with. */
  readonly server: Server;
  /** Closes the WebSockets of a workspace's previews at once, and forgets where its pod is. */
  revokeWorkspace(workspaceId: string): void;
  /**
   * Closes all WebSockets at once and refuses new ones, then waits for running requests, but only for
   * a few seconds.
   */
  close(): Promise<void>;
}

/** Returns a server for the previews of workspaces, and for an app on another host. */
export function createPublicServer({
  database,
  cluster,
  previewDomain,
  webhookHost,
  fallbackApp,
  previewLimits,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
}: PublicServerOptions): PublicServer {
  const proxy = new PreviewProxy({database, cluster, limits: previewLimits});
  const handleFallback = getRequestListener(fallbackApp.fetch);

  // An upload can take any time, but not its headers
  const server = createServer({requestTimeout: 0, headersTimeout: 15_000});
  server.on('request', (request, response) => {
    const {isUnderDomain, host} = matchPreviewHost(request.headers.host, previewDomain);
    const isForFallback =
      webhookHost === undefined
        ? !isUnderDomain
        : normalizeHost(request.headers.host ?? '') === webhookHost;
    // The proxy also refuses the hosts that nothing uses
    void (isForFallback
      ? handleFallback(request, response)
      : proxy.handleRequest(request, response, host));
  });
  // Only previews have WebSockets. No other host has a `host` here, which the proxy refuses
  server.on('upgrade', (request, _socket, head) => {
    const {host} = matchPreviewHost(request.headers.host, previewDomain);
    void proxy.handleUpgrade(request, head, host);
  });

  return {
    server,
    revokeWorkspace(workspaceId) {
      proxy.revokeWorkspace(workspaceId);
    },
    async close() {
      const closed = new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
      });
      proxy.closeWebSockets();
      const timer = setTimeout(() => {
        // Destroys the sockets that are still sending a refusal, which the server no longer tracks
        proxy.closeWebSockets();
        server.closeAllConnections();
      }, drainTimeoutMs);
      await closed;
      clearTimeout(timer);
    },
  };
}

interface PreviewProxyOptions {
  database: Database;
  cluster: WorkspaceCluster;
  limits?: Partial<PreviewLimits>;
}

/** An answer of the proxy itself, thrown instead of the pod's. */
class RefusalError extends Error {
  override readonly name = 'RefusalError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Returns the same refusal whatever is missing, so that nobody can tell which addresses exist. */
function notFound(): RefusalError {
  return new RefusalError(404, 'Not found');
}

function badRequest(): RefusalError {
  return new RefusalError(400, 'Bad request');
}

function notRunning(): RefusalError {
  return new RefusalError(503, 'This workspace is not running');
}

function unavailable(): RefusalError {
  return new RefusalError(503, 'This preview is unavailable, try again soon');
}

function badGateway(): RefusalError {
  return new RefusalError(502, 'Nothing answers on the port of this preview');
}

/** The port of a pod that a preview shows. */
interface Target {
  workspaceId: string;
  podIp: string;
  port: number;
}

/** A pod's answer to a request, with the connection if it switched to another protocol. */
interface UpstreamAnswer {
  response: IncomingMessage;
  upgraded?: {socket: Socket; head: Buffer};
}

/** The address of a pod, which may still be on its way, in one version of its workspace. */
interface CachedPodIp {
  version: number;
  podIp: Promise<string | null>;
}

/** The description of a request to a pod. */
interface UpstreamRequest {
  method?: string;
  path?: string;
  headers: OutgoingHttpHeaders;
  /** The request whose body to send too. */
  body?: IncomingMessage;
}

/** A request to a preview, as far as the proxy understands it yet. */
interface Exchange {
  kind: 'preview' | 'preview_ws';
  method?: string;
  /** The path without its query, or undefined if the URL is not a path. */
  path?: string;
  /** The parts of its host, or null if it is not a preview's. The token in it must not be logged. */
  host: PreviewHost | null;
  workspaceId?: string;
  startedAt: number;
}

/**
 * The proxy between browsers and the ports of workspaces' pods. The token in a preview's host is all
 * that a browser needs, so the proxy keeps it out of logs and other sites. It streams bodies without
 * buffering them, and answers every failure itself, so its methods never throw or reject.
 */
class PreviewProxy {
  private readonly database: Database;
  private readonly cluster: WorkspaceCluster;
  private readonly limits: PreviewLimits;

  /** The addresses by workspace. Each goes away after `POD_IP_TTL_MS`. */
  private readonly podIps = new Map<string, CachedPodIp>();
  /** For each lookup that still runs, the workspaces revoked since: it may have read old data. */
  private readonly revokedDuringLookups = new Set<Set<string>>();
  /** The browsers' sockets that have a WebSocket or wait for one. */
  private readonly webSockets = new Set<Socket>();
  /** The part of `webSockets` whose workspace is known. */
  private readonly webSocketsByWorkspace = new Map<string, Set<Socket>>();
  private isClosing = false;

  constructor({database, cluster, limits = {}}: PreviewProxyOptions) {
    this.database = database;
    this.cluster = cluster;
    this.limits = {...DEFAULT_LIMITS, ...limits};
  }

  /** Answers a request with what the port of the preview at `host` answers, or refuses it. */
  async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    host: PreviewHost | null,
  ): Promise<void> {
    const exchange = startExchange('preview', request, host);
    const closed = new AbortController();
    // Not when `request` closes, which only says that its body was read
    response.on('close', () => {
      logExchange(exchange, response.headersSent ? response.statusCode : undefined);
      closed.abort();
    });
    // Without a listener, a write to a browser that left would crash Node
    response.on('error', () => undefined);

    try {
      if (!host) {
        throw notFound();
      }
      checkUrl(request);
      const target = await this.findTarget(host, exchange);
      closed.signal.throwIfAborted();

      const {method, url: path} = request;
      const headers = {...forwardedHeaders(request, host), ...framingHeaders(request)};
      const answer = await this.send(target, {method, path, headers, body: request}, closed.signal);
      if (answer.upgraded) {
        answer.upgraded.socket.destroy();
        throw new Error('The pod switched protocols without being asked');
      }

      response.writeHead(answer.response.statusCode ?? 0, {
        ...endToEndHeaders(answer.response.headers),
        ...PRIVACY_HEADERS,
      });
      // A stream can wait for long before its first event
      response.flushHeaders();
      // Destroys the response if the pod's is cut off, so that no browser takes it for a whole one
      await pipeline(answer.response, response);
    } catch (error) {
      // The browser left
      if (closed.signal.aborted) {
        return;
      }
      const refusal = toRefusal(error, exchange);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const isHtml = request.headers.accept?.includes('text/html') ?? false;
      const {headers, body} = renderRefusal(refusal, isHtml);
      response.writeHead(refusal.status, headers).end(body);
    }
  }

  /**
   * Connects a request to upgrade its connection to the WebSocket of the preview at `host`. Refuses
   * any other protocol. `head` is what the browser sent after the request.
   */
  async handleUpgrade(
    request: IncomingMessage,
    head: Buffer,
    host: PreviewHost | null,
  ): Promise<void> {
    const {socket: browser} = request;
    const exchange = startExchange('preview_ws', request, host);
    const handshake = new AbortController();
    const leave = () => {
      browser.destroy();
      handshake.abort();
    };
    // Before anything that waits, as an error without a listener would crash Node
    browser.on('error', () => undefined);
    browser.once('end', leave);
    browser.once('close', leave);
    browser.pause();
    this.webSockets.add(browser);
    browser.once('close', () => {
      this.webSockets.delete(browser);
    });
    const timer = setTimeout(() => {
      handshake.abort(badGateway());
    }, this.limits.handshakeTimeoutMs);

    let status: number | undefined;
    try {
      if (this.isClosing) {
        throw unavailable();
      }
      if (!host) {
        throw notFound();
      }
      checkUrl(request);
      checkWebSocketHandshake(request);
      const target = await this.findTarget(host, exchange, browser);
      handshake.signal.throwIfAborted();

      const headers = {
        ...forwardedHeaders(request, host),
        connection: 'Upgrade',
        upgrade: 'websocket',
      };
      const {response, upgraded} = await this.send(
        target,
        {method: 'GET', path: request.url, headers},
        handshake.signal,
      );
      status = response.statusCode;
      if (upgraded) {
        browser.off('end', leave);
        this.openTunnel(browser, head, response, upgraded);
      } else {
        const body = await readStart(response, MAX_REFUSAL_BYTES);
        handshake.signal.throwIfAborted();
        // From here on, a browser that ends its side still reads the answer
        browser.off('end', leave);
        this.answerAndClose(browser, status, endToEndHeaders(response.headers), body);
      }
    } catch (error) {
      if (browser.destroyed) {
        status = undefined;
        return;
      }
      // The reason of a timeout is the refusal to answer with
      const refusal = toRefusal(
        handshake.signal.aborted ? handshake.signal.reason : error,
        exchange,
      );
      status = refusal.status;
      const {headers, body} = renderRefusal(refusal, /* isHtml= */ false);
      browser.off('end', leave);
      this.answerAndClose(browser, status, headers, Buffer.from(body));
    } finally {
      clearTimeout(timer);
      logExchange(exchange, status);
    }
  }

  /**
   * Closes the WebSockets of a workspace at once, and forgets the address of its pod. Requests that
   * have not reached the pod yet no longer do.
   */
  revokeWorkspace(workspaceId: string): void {
    this.podIps.delete(workspaceId);
    for (const revoked of this.revokedDuringLookups) {
      revoked.add(workspaceId);
    }
    for (const browser of this.webSocketsByWorkspace.get(workspaceId) ?? []) {
      browser.destroy();
    }
  }

  /** Closes all WebSockets at once, those that are still opening included, and refuses new ones. */
  closeWebSockets(): void {
    this.isClosing = true;
    for (const browser of this.webSockets) {
      browser.destroy();
    }
  }

  /**
   * Returns the port that a preview shows, or throws a `RefusalError`. `webSocket` then counts as one of
   * the workspace's, unless it has too many.
   */
  private async findTarget(
    {previewName, previewToken}: PreviewHost,
    exchange: Exchange,
    webSocket?: Socket,
  ): Promise<Target> {
    const revoked = new Set<string>();
    this.revokedDuringLookups.add(revoked);
    try {
      const workspace = await findWorkspaceByPreviewToken(this.database, previewToken);
      const preview = workspace?.previews.find(({name}) => name === previewName);
      if (
        !workspace ||
        workspace.state === 'archived' ||
        !preview ||
        !isAllowedPreviewPort(preview.port)
      ) {
        throw notFound();
      }
      exchange.workspaceId = workspace.id;
      if (workspace.state !== 'running') {
        throw notRunning();
      }

      const podIp = await this.findPodIp(workspace);
      if (podIp === null || revoked.has(workspace.id)) {
        throw unavailable();
      }
      if (webSocket) {
        // Here, so that no revocation comes between the check and this
        this.countWebSocket(workspace.id, webSocket);
      }
      return {workspaceId: workspace.id, podIp, port: preview.port};
    } catch (error) {
      if (error instanceof RefusalError) {
        throw error;
      }
      logFailure('Preview not found', error, exchange);
      throw unavailable();
    } finally {
      this.revokedDuringLookups.delete(revoked);
    }
  }

  /**
   * Returns the address of the pod of a running workspace, or null if it does not run. Requests at
   * the same time share one answer of Kubernetes.
   */
  private findPodIp(workspace: PreviewedWorkspace): Promise<string | null> {
    const {id, version} = workspace;
    const cached = this.podIps.get(id);
    if (cached?.version === version) {
      return cached.podIp;
    }

    const entry: CachedPodIp = {version, podIp: this.readPodIp(workspace)};
    this.podIps.set(id, entry);
    const forget = () => {
      // Another version, or a later answer, may have replaced it
      if (this.podIps.get(id) === entry) {
        this.podIps.delete(id);
      }
    };
    setTimeout(forget, POD_IP_TTL_MS).unref();
    entry.podIp.then(podIp => {
      if (podIp === null) {
        forget();
      }
    }, forget);
    return entry.podIp;
  }

  private async readPodIp(workspace: PreviewedWorkspace): Promise<string | null> {
    const pod = await this.cluster.getPod(resourceName(workspace.id), {
      timeoutMs: GET_POD_TIMEOUT_MS,
    });
    const isUsable =
      pod !== null &&
      pod.phase === 'Running' &&
      pod.deletionTimestamp === null &&
      pod.workspaceId === workspace.id &&
      isPodOfWorkspace(workspace, pod.startVersion);
    return isUsable ? pod.podIp : null;
  }

  /** Counts a browser's socket as a workspace's until it closes, or throws a `RefusalError`. */
  private countWebSocket(workspaceId: string, browser: Socket): void {
    if (browser.destroyed) {
      return;
    }
    const sockets = this.webSocketsByWorkspace.get(workspaceId) ?? new Set<Socket>();
    let total = 0;
    for (const {size} of this.webSocketsByWorkspace.values()) {
      total += size;
    }
    if (
      sockets.size >= this.limits.maxWebSocketsPerWorkspace ||
      total >= this.limits.maxWebSockets
    ) {
      throw new RefusalError(503, 'Too many WebSockets are open');
    }

    this.webSocketsByWorkspace.set(workspaceId, sockets.add(browser));
    browser.once('close', () => {
      sockets.delete(browser);
      if (sockets.size === 0) {
        this.webSocketsByWorkspace.delete(workspaceId);
      }
    });
  }

  /**
   * Sends a request to a pod, and returns the start of its answer. Rejects if there is none, or once
   * `signal` aborts, which also ends an answer that has not switched protocols.
   */
  private send(
    {workspaceId, podIp, port}: Target,
    {method, path, headers, body}: UpstreamRequest,
    signal: AbortSignal,
  ): Promise<UpstreamAnswer> {
    return new Promise((resolve, reject) => {
      const upstream = sendRequest({
        host: podIp,
        port,
        method,
        path,
        headers,
        signal,
        // A connection that is kept could end just as it is used again
        agent: false,
      });
      const timer = setTimeout(() => {
        const error = new Error('The pod did not accept the connection in time');
        upstream.destroy(Object.assign(error, {code: 'ETIMEDOUT'}));
      }, this.limits.connectTimeoutMs);
      upstream.once('socket', socket => {
        socket.once('connect', () => {
          clearTimeout(timer);
        });
      });

      upstream.once('response', response => {
        // Whoever reads it learns of errors too, but one can come before
        response.on('error', () => undefined);
        resolve({response});
      });
      // Node would say nothing about a pod that switches protocols if nobody listened
      upstream.once('upgrade', (response, socket, head) => {
        socket.on('error', () => undefined);
        resolve({response, upgraded: {socket, head}});
      });
      // Can come more than once, and after the answer
      upstream.on('error', error => {
        if ('code' in error && CONNECT_ERROR_CODES.includes(error.code)) {
          this.podIps.delete(workspaceId);
        }
        reject(error);
      });
      upstream.once('close', () => {
        clearTimeout(timer);
        reject(new Error('The pod closed the connection without an answer'));
        // The pod can answer before it has read everything. The browser still sends the rest
        body?.unpipe(upstream);
        body?.resume();
      });

      if (body) {
        body.pipe(upstream);
      } else {
        upstream.end();
      }
    });
  }

  /** Accepts a browser's WebSocket as its pod did, and connects the two until one of them ends. */
  private openTunnel(
    browser: Socket,
    browserHead: Buffer,
    response: IncomingMessage,
    {socket: pod, head: podHead}: {socket: Socket; head: Buffer},
  ): void {
    let answer: Buffer;
    try {
      if (browser.destroyed || pod.destroyed) {
        throw new Error('The connection closed while the WebSocket opened');
      }
      if (response.headers.upgrade?.toLowerCase() !== 'websocket') {
        throw new Error('The pod switched to another protocol than WebSocket');
      }
      answer = serializeAnswer(101, {
        ...endToEndHeaders(response.headers),
        ...PRIVACY_HEADERS,
        'connection': 'Upgrade',
        'upgrade': 'websocket',
        // Not allowed in this answer, which has no body
        'content-length': undefined,
      });
    } catch (error) {
      pod.destroy();
      throw error;
    }

    let timer: NodeJS.Timeout | undefined;
    const endSoon = () => {
      timer ??= setTimeout(() => {
        browser.destroy();
        pod.destroy();
      }, this.limits.halfCloseTimeoutMs);
    };
    browser.once('end', endSoon);
    pod.once('end', endSoon);
    pod.once('close', () => {
      if (!browser.destroyed) {
        endSoon();
        // Sends what the pod said last
        browser.destroySoon();
      }
    });
    browser.once('close', () => {
      clearTimeout(timer);
      pod.destroy();
    });

    for (const socket of [browser, pod]) {
      socket.setNoDelay(true);
      socket.setTimeout(0);
    }
    browser.write(Buffer.concat([answer, podHead]));
    pod.write(browserHead);
    browser.pipe(pod);
    pod.pipe(browser);
  }

  /** Answers a request that gets no WebSocket, and closes its connection. */
  private answerAndClose(
    browser: Socket,
    status: number | undefined,
    headers: OutgoingHttpHeaders,
    body: Buffer,
  ): void {
    const answer = serializeAnswer(status, {
      ...headers,
      ...PRIVACY_HEADERS,
      'connection': 'close',
      'content-length': contentLength(status, headers, body),
    });
    const timer = setTimeout(() => {
      browser.destroy();
    }, this.limits.halfCloseTimeoutMs);
    browser.once('close', () => {
      clearTimeout(timer);
    });
    // Unread data would make the system drop the answer
    browser.resume();
    browser.write(Buffer.concat([answer, body]));
    browser.destroySoon();
  }
}

function startExchange(
  kind: Exchange['kind'],
  {method, url = ''}: IncomingMessage,
  host: PreviewHost | null,
): Exchange {
  const queryStart = url.indexOf('?');
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  // Any other URL can have a host, with its token
  return {kind, method, path: isPath(url) ? path : undefined, host, startedAt: performance.now()};
}

function logExchange(exchange: Exchange, status: number | undefined): void {
  const {kind, method, path, host, workspaceId, startedAt} = exchange;
  log.info('Request', {
    listener: 'public',
    kind,
    preview: host?.previewName,
    workspaceId,
    method,
    path: path && redact(path, host),
    // Undefined when the browser left before an answer
    status,
    durationMs: Math.round(performance.now() - startedAt),
  });
}

/** Logs an error by its name, code and message only: its cause could have the token. */
function logFailure(message: string, error: unknown, {kind, host, workspaceId}: Exchange): void {
  const fields =
    error instanceof Error
      ? {
          name: error.name,
          code: 'code' in error ? error.code : undefined,
          message: redact(error.message, host),
        }
      : undefined;
  log.warn(message, {
    listener: 'public',
    kind,
    preview: host?.previewName,
    workspaceId,
    error: fields,
  });
}

/** Returns a text without the token of a preview's host. */
function redact(text: string, host: PreviewHost | null): string {
  return host ? text.replaceAll(new RegExp(host.previewToken, 'gi'), '****') : text;
}

/** Returns the refusal that an error is, or that of a pod that did not answer well, which it logs. */
function toRefusal(error: unknown, exchange: Exchange): RefusalError {
  if (error instanceof RefusalError) {
    return error;
  }
  logFailure('Preview failed', error, exchange);
  return badGateway();
}

function isPath(url: string): boolean {
  return url.startsWith('/');
}

/** Throws a `RefusalError` for a URL that is not a path, as it could name another host. */
function checkUrl({method, url = ''}: IncomingMessage): void {
  if (!isPath(url) && !(method === 'OPTIONS' && url === '*')) {
    throw badRequest();
  }
}

/** Throws a `RefusalError` for a request that does not ask for a WebSocket the way browsers do. */
function checkWebSocketHandshake({method, headers}: IncomingMessage): void {
  const isHandshake =
    method === 'GET' &&
    connectionTokens(headers).includes('upgrade') &&
    headers.upgrade?.toLowerCase() === 'websocket' &&
    Boolean(headers['sec-websocket-key']) &&
    // A body would be taken for the first messages
    headers['transfer-encoding'] === undefined &&
    Number(headers['content-length'] ?? 0) === 0;
  if (!isHandshake) {
    throw badRequest();
  }
}

/** Returns the names in a `Connection` header, in lowercase. */
function connectionTokens({connection = ''}: IncomingHttpHeaders): string[] {
  return connection.split(',').map(token => token.trim().toLowerCase());
}

/** Returns the headers that are not only for the connection they came from. */
function endToEndHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const dropped = new Set([...HOP_BY_HOP_HEADERS, ...connectionTokens(headers)]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name)));
}

/** Returns the headers of a browser's request for the pod, with where it really came from. */
function forwardedHeaders(request: IncomingMessage, host: PreviewHost): OutgoingHttpHeaders {
  const {
    forwarded: _forwarded,
    // Node already answered it
    expect: _expect,
    'content-length': _contentLength,
    'x-forwarded-for': forwardedFor,
    ...headers
  } = endToEndHeaders(request.headers);
  return {
    ...headers,
    'host': host.canonicalHost,
    'x-forwarded-for': [forwardedFor, request.socket.remoteAddress]
      .filter(address => Boolean(address))
      .join(', '),
    'x-forwarded-host': host.canonicalHost,
    'x-forwarded-port': '443',
    'x-forwarded-proto': 'https',
  };
}

/**
 * Returns the headers that tell where a request's body ends. Always from the request itself: without
 * them, the pod would take the body for another request.
 */
function framingHeaders({headers}: IncomingMessage): OutgoingHttpHeaders {
  if (headers['transfer-encoding'] !== undefined) {
    return {'transfer-encoding': 'chunked'};
  }
  const length = headers['content-length'];
  return length === undefined ? {} : {'content-length': length};
}

/** Returns the `Content-Length` of an answer with this body, or undefined if it must have none. */
function contentLength(
  status: number | undefined,
  headers: OutgoingHttpHeaders,
  body: Buffer,
): OutgoingHttpHeaders['content-length'] {
  switch (status) {
    case 204:
      return undefined;
    case 304:
      // The length of the page that the browser already has
      return headers['content-length'];
    default:
      return body.length;
  }
}

/** Returns the headers and body of a refusal, as a page for browsers or else as text. */
function renderRefusal({message}: RefusalError, isHtml: boolean) {
  const body = isHtml
    ? `<!doctype html><meta name="viewport" content="width=device-width"><title>${message}</title><p>${message}</p>\n`
    : `${message}\n`;
  const headers: OutgoingHttpHeaders = {
    ...PRIVACY_HEADERS,
    'cache-control': 'no-store',
    'connection': 'close',
    'content-type': `text/${isHtml ? 'html' : 'plain'}; charset=utf-8`,
    'content-length': Buffer.byteLength(body),
  };
  return {headers, body};
}

/** Reads at most `maxBytes` of an answer's body, and drops the rest. Rejects if it is cut off. */
async function readStart(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= maxBytes) {
      break;
    }
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

/**
 * Returns the start of an HTTP answer, for a connection that Node's server no longer handles. Leaves
 * out the headers that are undefined.
 */
function serializeAnswer(status: number | undefined, headers: OutgoingHttpHeaders): Buffer {
  const reason = STATUS_CODES[status ?? 0];
  if (reason === undefined) {
    throw new Error(`The pod answered with the unknown status ${status}`);
  }
  const lines = Object.entries(headers).flatMap(([name, value]) =>
    [value ?? []].flat().map(item => `${name}: ${item}`),
  );
  if (lines.some(line => /[\r\n]/.test(line))) {
    throw new Error('The pod answered with a header that has a line break');
  }
  return Buffer.from([`HTTP/1.1 ${status} ${reason}`, ...lines, '', ''].join('\r\n'), 'latin1');
}
