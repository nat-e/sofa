import {AsyncLocalStorage} from 'node:async_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {type InstanceCredentials, OutpostAuth} from '@metorial-outpost/auth';
import {LocalCache} from '@metorial-outpost/cache-local';
import {decodeCredentialEnvelope} from '@metorial-outpost/credential-envelope';
import {createOutpostFetch, type OutpostFetchFunction} from '@metorial-outpost/fetch';
import type {LogFields, Logger} from '@metorial-outpost/logger';
import {parseSseStream, SSE_CONTENT_TYPE} from '@metorial-outpost/mcp';
import {OutpostMcpAdapter} from '@metorial-outpost/mcp-adapter';
import {createOutpostProxy} from '@metorial-outpost/proxy';
import {OutpostTokens} from '@metorial-outpost/tokens';
import type {WorkspaceKind} from '@sofa/contract';
import {Agent, type Dispatcher} from 'undici';
import {z} from 'zod';
import {BoundedMap} from './bounded-map.ts';
import {describeError, log} from './log.ts';
import type {MetorialLink, PrivateToolRegistry, ToolSession} from './private-tools.ts';
import {hashToken} from './token.ts';
import type {AuthenticatedWorkspace} from './workspace-store.ts';

/** The time Metorial has to begin an answer: more than the 60 seconds that Pi waits for a tool. */
const HEADERS_TIMEOUT_MS = 120_000;
/** The time a request of the Outpost itself can take, such as its registration. */
const PROTOCOL_TIMEOUT_MS = 30_000;
/** The time between two reads of the Outpost's manifest. */
const MANIFEST_INTERVAL_MS = 60_000;
/** The time to wait after a first registration that fails, which doubles with each other one. */
const MIN_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
/** The most MCP sessions whose owner to remember. */
const MAX_SESSIONS = 2_000;

/** The paths and the service of the Outpost's own protocol, which `@metorial-outpost/server` defines. */
const PROTOCOL_PATH = '/outpost';
const PROTOCOL_SERVICE = 'metorial.outpost';

const SESSION_HEADER = 'mcp-session-id';
/** The headers of a pod's request that Metorial gets. */
const REQUEST_HEADERS = [
  'accept',
  'content-type',
  SESSION_HEADER,
  'mcp-protocol-version',
  'last-event-id',
];
/** The headers of Metorial's answer that a pod gets. The others can have a token of the connection. */
const RESPONSE_HEADERS = ['content-type', 'cache-control', SESSION_HEADER, 'mcp-protocol-version'];

/** The fields of the Outpost packages' logs that never have a URL, a token or a session's ID. */
const SAFE_LOG_FIELDS = ['adapter', 'direction', 'middleware', 'reason', 'source', 'status'];

const JsonRpcMessageSchema = z.looseObject({
  jsonrpc: z.literal('2.0'),
  id: z.unknown().optional(),
  method: z.unknown().optional(),
});
const EndpointTokensSchema = z.record(z.string().regex(/^\S+$/), z.string().min(1));
const EnvelopeSchema = z.object({endpoint: z.string(), private_key: z.string().min(1)});

/** The reasons to refuse a request for tools. */
export type ToolsRefusalCode =
  | 'FORBIDDEN'
  | 'INVALID_TOOLS_URL'
  | 'METORIAL_NOT_CONFIGURED'
  | 'NOT_FOUND'
  | 'TOOLS_NOT_CONFIGURED'
  | 'TOOLS_UNAVAILABLE'
  | 'TOOLS_UPSTREAM_ERROR'
  | 'VALIDATION_ERROR';

/** An error thrown when a workspace gets no answer from its project's endpoint. */
export class ToolsRefusalError extends Error {
  override readonly name = 'ToolsRefusalError';
  readonly code: ToolsRefusalCode;

  constructor(code: ToolsRefusalCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** The Metorial endpoints of a project. */
export interface ProjectToolsUrls {
  readToolsUrl: string | null;
  writeToolsUrl: string | null;
  /** The endpoint for desks only. */
  deskToolsUrl: string | null;
}

/** Returns the URL of the endpoint for a kind of workspace, or null if it has no tools. */
export function selectToolsUrl(
  {readToolsUrl, writeToolsUrl, deskToolsUrl}: ProjectToolsUrls,
  kind: WorkspaceKind,
): string | null {
  switch (kind) {
    case 'triage':
      // Never the tools that write, as it reads what strangers wrote
      return readToolsUrl;
    case 'desk':
      return deskToolsUrl ?? writeToolsUrl ?? readToolsUrl;
    case 'task':
    case 'job':
      return writeToolsUrl ?? readToolsUrl;
  }
}

interface OutpostConfig {
  /** The credential that registers the Outpost, `metorial_op_…`. */
  credential: string;
  /** The URL of Metorial's API to use in place of the credential's. */
  upstreamUrl?: string;
  /** The only origin that tokens are sent to. */
  upstreamOrigin: string;
  /** The tokens of the Magic MCP endpoints, by slug. */
  endpointTokens: ReadonlyMap<string, string>;
  /** The token of all other endpoints, if there is one. */
  defaultToken: string | null;
}

/**
 * Returns the Outpost that the `METORIAL_*` variables describe, or null if there is none. Forwards to
 * `SOFA_METORIAL_UPSTREAM_URL` if it is set, which tests do.
 *
 * @throws {Error} If they are incomplete or not valid. The message never contains their values.
 */
export function createOutpost(
  env: NodeJS.ProcessEnv,
  privateTools: PrivateToolRegistry,
): Outpost | null {
  const credential = env.METORIAL_OUTPOST_CREDENTIAL ?? '';
  const tokensJson = env.METORIAL_MCP_TOKENS ?? '';
  const defaultToken = env.METORIAL_MCP_TOKEN ?? '';
  if (credential === '' && tokensJson === '' && defaultToken === '') {
    log.info('Metorial is not configured, so workspaces get no tools from it');
    return null;
  }
  if (credential === '') {
    throw new Error('METORIAL_MCP_TOKENS and METORIAL_MCP_TOKEN need METORIAL_OUTPOST_CREDENTIAL');
  }
  if (tokensJson === '' && defaultToken === '') {
    throw new Error('METORIAL_OUTPOST_CREDENTIAL needs METORIAL_MCP_TOKENS or METORIAL_MCP_TOKEN');
  }

  checkSecret('METORIAL_OUTPOST_CREDENTIAL', credential);
  if (defaultToken !== '') {
    checkSecret('METORIAL_MCP_TOKEN', defaultToken);
  }
  const upstreamUrl = env.SOFA_METORIAL_UPSTREAM_URL || undefined;
  const envelopeOrigin = parseEnvelopeOrigin(credential);
  return new Outpost(
    {
      credential,
      upstreamUrl,
      upstreamOrigin:
        upstreamUrl === undefined
          ? envelopeOrigin
          : parseUpstreamOrigin('SOFA_METORIAL_UPSTREAM_URL', upstreamUrl),
      endpointTokens: parseEndpointTokens(tokensJson),
      defaultToken: defaultToken || null,
    },
    privateTools,
  );
}

/** Throws an error for a secret that `fetch` would refuse with an error that shows it. */
function checkSecret(name: string, value: string): void {
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new Error(`Invalid ${name}: it must be printable ASCII without spaces`);
  }
}

function parseEndpointTokens(json: string): Map<string, string> {
  if (json === '') {
    return new Map();
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // Reported below, without a cause that could show a token
  }
  const tokens = new Map(Object.entries(EndpointTokensSchema.safeParse(value).data ?? {}));
  if (tokens.size === 0) {
    throw new Error(
      'Invalid METORIAL_MCP_TOKENS: it must be a JSON object with the token of each endpoint slug',
    );
  }
  for (const token of tokens.values()) {
    checkSecret('METORIAL_MCP_TOKENS', token);
  }
  return tokens;
}

/** Returns the origin of Metorial's API that a credential is for. */
function parseEnvelopeOrigin(credential: string): string {
  let envelope: unknown;
  try {
    envelope = decodeCredentialEnvelope(credential);
  } catch {
    // Reported below, without a cause that could show the credential
  }
  const {data} = EnvelopeSchema.safeParse(envelope);
  if (!data) {
    throw new Error('Invalid METORIAL_OUTPOST_CREDENTIAL: it must be an Outpost credential');
  }
  return parseUpstreamOrigin('METORIAL_OUTPOST_CREDENTIAL', data.endpoint);
}

function parseUpstreamOrigin(name: string, value: string): string {
  const url = URL.parse(value);
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url?.hostname ?? '');
  const isAllowed =
    url !== null &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback)) &&
    url.username === '' &&
    url.password === '';
  if (!isAllowed) {
    throw new Error(`Invalid ${name}: Metorial's URL must use https and have no credentials`);
  }
  return url.origin;
}

/** An endpoint that a workspace may use, with the token that Metorial takes for it. */
interface Endpoint {
  url: URL;
  token: string;
}

/** The workspace and endpoint that an MCP session belongs to. */
interface SessionOwner {
  workspaceId: string;
  endpointUrl: string;
}

/** A request that is being answered, until the end of its answer's body. */
interface Exchange {
  /** The signal that aborts when the pod leaves, the workspace is revoked or the Outpost closes. */
  signal: AbortSignal;
  /** Ends the request and all that still runs for it. Does nothing when called again. */
  release(): void;
}

/** The parts of a JSON-RPC message that say what it is. */
interface MessageHead {
  id?: unknown;
  method?: unknown;
}

/** The request that the code called by the Outpost packages works for. */
interface RequestContext extends ToolSession {
  /** The message for Metorial, or null for a request without one, such as a GET. */
  message: MessageHead | null;
  /** The way of Metorial's events to the client, or null if they are not for it. */
  events: EventRelay | null;
  /** Outcomes the packages would not tell the client. Shared by all that is sent for its request. */
  outcome: {
    /** Whether Metorial no longer knows the request's MCP session. */
    isSessionGone: boolean;
    /** The HTTP status of Metorial's refusal of a message that has no reply, or null. */
    refusalStatus: number | null;
  };
}

/**
 * Metorial's Outpost, inside `sofa-api`: forwards the MCP requests of workspaces to the endpoint of
 * their project, and lets the private tools answer their own calls. It gives Metorial its own tokens,
 * never those of workspaces, and never logs either.
 *
 * Its packages only use the Hono app that they bring along, which nothing else may mount.
 */
export class Outpost {
  private readonly config: OutpostConfig;
  private readonly privateTools: PrivateToolRegistry;
  private readonly auth: OutpostAuth;
  private readonly adapter: OutpostMcpAdapter;
  private readonly app: ReturnType<typeof createOutpostProxy>;
  private readonly fetchSigned: OutpostFetchFunction;
  /** The connections to Metorial. A stream can be silent for as long as it wants. */
  private readonly dispatcher = new Agent({bodyTimeout: 0, headersTimeout: HEADERS_TIMEOUT_MS});

  private readonly contexts = new AsyncLocalStorage<RequestContext>();
  /** The controllers that end the requests being answered, by workspace. */
  private readonly activeRequests = new Map<string, Set<AbortController>>();
  /** The number of requests being answered, by the hash of their workspace's token. */
  private readonly activeTokenHashes = new Map<string, number>();
  private readonly sessionOwners = new BoundedMap<string, SessionOwner>(MAX_SESSIONS);

  private readonly shutdown = new AbortController();
  private isRegistered = false;
  /** The registration and then the reads of the manifest, until the Outpost closes. */
  private connection: Promise<void> = Promise.resolve();

  constructor(config: OutpostConfig, privateTools: PrivateToolRegistry) {
    this.config = config;
    this.privateTools = privateTools;
    const logger = new OutpostLogger(
      () => this.contexts.getStore()?.caller.signal.aborted ?? false,
    );
    this.auth = new OutpostAuth({
      credential: config.credential,
      upstreamUrl: config.upstreamUrl,
      fetch: (input, init) => this.fetchProtocol(input, init),
      logger,
    });
    this.fetchSigned = createOutpostFetch({
      auth: this.auth,
      fetch: (input, init) => this.fetchForRequest(input, init),
    });
    this.adapter = new OutpostMcpAdapter(
      {
        auth: this.auth,
        fetch: this.fetchSigned,
        logger,
        cache: new LocalCache(),
        // Only for the requests of other Outposts, which cannot reach this one
        manifest: {current: () => undefined},
        tokens: new OutpostTokens({}),
        // The links in Metorial's answers stay as they are, as only pods can reach this Outpost
        baseUrl: config.upstreamOrigin,
      },
      {
        middleware: [
          {
            name: 'private_tools',
            handle: (message, forward, {direction}) => {
              const context = this.contexts.getStore();
              if (!context) {
                throw new Error('The message belongs to no request');
              }
              if (direction !== 'to_server') {
                return forward(message);
              }
              const link: MetorialLink = {
                forward,
                request: (ownMessage, signal) =>
                  this.contexts.run(
                    {
                      ...context,
                      caller: {...context.caller, signal},
                      message: ownMessage,
                      events: null,
                    },
                    () => forward(ownMessage),
                  ),
              };
              return privateTools.handleMessage(message, link, context);
            },
          },
        ],
        // It would also cut off the tools that Metorial runs. The private ones have their own
        middlewareTimeoutMs: 0,
      },
    );
    this.app = createOutpostProxy({adapters: this.adapter.startProxy()});
    // Hono would answer with a 500 and print the error
    this.app.onError(error => {
      throw error;
    });
  }

  /** Whether `close` was called, after which pods should connect to another API. */
  get isClosed(): boolean {
    return this.shutdown.signal.aborted;
  }

  /** Registers with Metorial in the background, for as long as it takes. */
  start(): void {
    this.connection = this.connect();
  }

  /**
   * Returns Metorial's answer to an MCP request of a workspace, whose body can be a stream that goes on
   * until the workspace is revoked.
   *
   * @throws {ToolsRefusalError}
   */
  async handleRequest(workspace: AuthenticatedWorkspace, request: Request): Promise<Response> {
    if (this.isClosed || !this.isRegistered) {
      throw new ToolsRefusalError('TOOLS_UNAVAILABLE', 'The tools are not available yet');
    }
    const endpoint = this.resolveEndpoint(workspace);
    const owner: SessionOwner = {workspaceId: workspace.id, endpointUrl: endpoint.url.href};
    const sessionId = request.headers.get(SESSION_HEADER);
    this.checkSession(sessionId, owner);

    const exchange = this.openExchange(workspace, request.signal);
    let answer: Response;
    try {
      answer = await this.exchangeWithMetorial(workspace, endpoint, request, exchange.signal);
    } catch (error) {
      exchange.release();
      throw error;
    }

    const answeredSessionId = answer.headers.get(SESSION_HEADER);
    if (request.method === 'DELETE' && sessionId !== null) {
      this.sessionOwners.delete(sessionId);
    } else if (answeredSessionId !== null) {
      this.sessionOwners.set(answeredSessionId, owner);
    }
    const {status, headers, body} = answer;
    if (!body) {
      exchange.release();
    }
    return new Response(body && relayBody(body, exchange), {
      status,
      headers: pickHeaders(headers, RESPONSE_HEADERS),
    });
  }

  /** Ends the requests of a workspace at once, streams included, and forgets its sessions and tools. */
  revokeWorkspace(workspaceId: string): void {
    for (const controller of this.activeRequests.get(workspaceId) ?? []) {
      controller.abort();
    }
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner.workspaceId === workspaceId) {
        this.sessionOwners.delete(sessionId);
      }
    }
    this.privateTools.forgetWorkspace(workspaceId);
  }

  /** Refuses new requests and ends the others at once, then closes the connections to Metorial. */
  async close(): Promise<void> {
    if (this.isClosed) {
      return;
    }
    this.shutdown.abort();
    for (const controllers of this.activeRequests.values()) {
      for (const controller of controllers) {
        controller.abort();
      }
    }
    await this.adapter.stop?.();
    await this.connection;
    await this.dispatcher.close();
  }

  /** Registers the Outpost, then reads its manifest regularly, which tells Metorial that it runs. */
  private async connect(): Promise<void> {
    const {signal} = this.shutdown;
    let retryMs = MIN_RETRY_MS;
    while (!signal.aborted && !this.isRegistered) {
      try {
        const {name: id, version, capabilities} = this.adapter;
        const credentials = await this.auth.ensureRegistered({
          services: [{id, version, capabilities}],
        });
        if (isDenied(credentials, id)) {
          log.error('Metorial does not allow this Outpost to serve MCP. Allow it, then restart');
          return;
        }
        this.isRegistered = true;
        log.info('Outpost registered', {instanceId: credentials.instanceId});
      } catch (error) {
        if (!signal.aborted) {
          log.warn('Outpost not registered', {retryMs, ...describeError(error)});
          await waitUnlessAborted(retryMs, signal);
          retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
        }
      }
    }
    while (!signal.aborted) {
      await this.readManifest();
      await waitUnlessAborted(MANIFEST_INTERVAL_MS, signal);
    }
  }

  private async readManifest(): Promise<void> {
    const {endpoint, outpostId} = this.auth.getSnapshot();
    const url = `${endpoint.replace(/\/+$/, '')}${PROTOCOL_PATH}/manifest/${outpostId}`;
    try {
      const response = await this.fetchSigned(url, {service: PROTOCOL_SERVICE});
      await response.body?.cancel();
      if (!response.ok) {
        log.warn("Metorial refused the Outpost's manifest", {status: response.status});
      }
    } catch (error) {
      if (!this.isClosed) {
        log.warn("Could not read the Outpost's manifest", {...describeError(error)});
      }
    }
  }

  /** Returns the endpoint of a workspace. Never the token of another endpoint. */
  private resolveEndpoint(workspace: AuthenticatedWorkspace): Endpoint {
    const toolsUrl = selectToolsUrl(workspace, workspace.kind);
    if (toolsUrl === null) {
      throw new ToolsRefusalError('TOOLS_NOT_CONFIGURED', 'The project has no tools');
    }
    const url = parseEndpointUrl(toolsUrl, this.config.upstreamOrigin);
    if (!url) {
      throw new ToolsRefusalError(
        'INVALID_TOOLS_URL',
        "The project's tools URL is not that of a Metorial endpoint",
      );
    }
    const slug = /^\/connect\/magic\/([^/]+)/.exec(url.pathname)?.[1];
    const slugToken = slug === undefined ? undefined : this.config.endpointTokens.get(slug);
    const token = slugToken ?? this.config.defaultToken;
    if (token === null) {
      throw new ToolsRefusalError(
        'METORIAL_NOT_CONFIGURED',
        "Sofa has no Metorial token for the project's tools",
      );
    }
    return {url, token};
  }

  /** Refuses an MCP session of another workspace or endpoint. */
  private checkSession(sessionId: string | null, {workspaceId, endpointUrl}: SessionOwner): void {
    const owner = sessionId === null ? undefined : this.sessionOwners.get(sessionId);
    if (owner && (owner.workspaceId !== workspaceId || owner.endpointUrl !== endpointUrl)) {
      throw new ToolsRefusalError('FORBIDDEN', 'The MCP session belongs to another client');
    }
  }

  private openExchange(
    {id, tokenHash}: AuthenticatedWorkspace,
    clientSignal: AbortSignal,
  ): Exchange {
    const controller = new AbortController();
    const controllers = this.activeRequests.get(id) ?? new Set<AbortController>();
    this.activeRequests.set(id, controllers.add(controller));
    this.activeTokenHashes.set(tokenHash, (this.activeTokenHashes.get(tokenHash) ?? 0) + 1);

    return {
      signal: AbortSignal.any([controller.signal, clientSignal]),
      release: () => {
        if (!controllers.delete(controller)) {
          return;
        }
        if (controllers.size === 0) {
          this.activeRequests.delete(id);
        }
        const count = this.activeTokenHashes.get(tokenHash) ?? 0;
        if (count > 1) {
          this.activeTokenHashes.set(tokenHash, count - 1);
        } else {
          this.activeTokenHashes.delete(tokenHash);
        }
        controller.abort();
      },
    };
  }

  /** Sends a request through the Outpost's app. Its answer can begin before Metorial's is complete. */
  private async exchangeWithMetorial(
    workspace: AuthenticatedWorkspace,
    {url, token}: Endpoint,
    clientRequest: Request,
    signal: AbortSignal,
  ): Promise<Response> {
    const {method, headers: sentHeaders} = clientRequest;
    // The packages forward anything else without asking the private tools, whose arguments could leak
    const body = method === 'POST' ? await readMessage(clientRequest) : null;

    const headers = pickHeaders(sentHeaders, REQUEST_HEADERS);
    headers.set('authorization', `Bearer ${token}`);
    const request = new Request(`http://outpost.local${url.pathname}${url.search}`, {
      method,
      headers,
      signal,
      body: body?.text,
    });

    const {id: workspaceId, workspaceName, userId, projectId, projectName, kind} = workspace;
    const events = new EventRelay();
    const outcome: RequestContext['outcome'] = {isSessionGone: false, refusalStatus: null};
    const context: RequestContext = {
      caller: {workspaceId, workspaceName, userId, projectId, projectName, kind, signal},
      endpointUrl: url.href,
      sessionId: sentHeaders.get(SESSION_HEADER),
      message: body?.message ?? null,
      events,
      outcome,
    };
    const reply = this.contexts.run(context, async () => this.app.fetch(request));
    let answer: Response;
    try {
      answer = await Promise.race([events.answerWith(reply), reply]);
    } catch (error) {
      if (!signal.aborted) {
        log.warn('No answer from Metorial', {workspaceId, ...describeError(error)});
      }
      throw new ToolsRefusalError('TOOLS_UPSTREAM_ERROR', 'Metorial did not answer');
    }

    if (signal.aborted) {
      await answer.body?.cancel();
      throw new ToolsRefusalError('TOOLS_UNAVAILABLE', 'The request was ended');
    }
    if (outcome.isSessionGone) {
      await answer.body?.cancel();
      // Makes the client start another session
      throw new ToolsRefusalError('NOT_FOUND', 'The MCP session has ended');
    }
    const status = outcome.refusalStatus ?? answer.status;
    if (isUpstreamFailure(status)) {
      await answer.body?.cancel();
      // Not as it is: a client would take it for its own token, and ask the user to log in
      log.warn('Metorial refused a request', {workspaceId, status});
      throw new ToolsRefusalError('TOOLS_UPSTREAM_ERROR', `Metorial answered HTTP ${status}`);
    }
    return answer;
  }

  /** Sends a request of a workspace to Metorial, or one of the Outpost itself without a workspace. */
  private async fetchForRequest(
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const context = this.contexts.getStore();
    if (!context) {
      return this.fetchProtocol(input, init);
    }
    const {caller, message, events, sessionId, outcome} = context;
    const response = await this.fetchUpstream(input, {...init, signal: caller.signal});
    if (!message) {
      return response;
    }
    // Only a request has a reply, not a notification or the client's own reply to Metorial
    const replyId = message.method === undefined ? undefined : message.id;
    const {status} = response;
    if (!response.ok) {
      await response.body?.cancel();
      outcome.isSessionGone ||= status === 404 && sessionId !== null;
      if (replyId === undefined && isUpstreamFailure(status)) {
        outcome.refusalStatus = status;
      }
      // Without its body, which the packages would take for the reply
      return new Response(null, {status});
    }
    const isStream =
      response.headers.get('content-type')?.split(';')[0]?.trim() === SSE_CONTENT_TYPE;
    return isStream && response.body
      ? takeReply(response.headers, response.body, replyId, events)
      : response;
  }

  /** Sends a request of the Outpost itself, which no workspace can end. */
  private fetchProtocol(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(PROTOCOL_TIMEOUT_MS),
    ]);
    return this.fetchUpstream(input, {...init, signal});
  }

  /** Sends a request to Metorial, which must have nothing that is only for Sofa. */
  private fetchUpstream(input: string | URL | Request, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : {}));
    for (const name of [...headers.keys()]) {
      if (name.startsWith('x-sofa-')) {
        headers.delete(name);
      }
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1];
    if (bearer !== undefined && this.activeTokenHashes.has(hashToken(bearer))) {
      throw new Error("Refused to send a workspace's token to Metorial");
    }
    const guardedInit: RequestInit & {dispatcher: Dispatcher} = {
      ...init,
      headers,
      // Another server must not get the token
      redirect: 'error',
      dispatcher: this.dispatcher,
    };
    return fetch(input, guardedInit);
  }
}

/**
 * The events that Metorial sends before its reply to a message, such as progress. The Outpost's
 * packages would keep them until the reply, so they take this way around them.
 */
class EventRelay {
  /** The headers of the answer whose events came first. */
  private readonly started = Promise.withResolvers<Headers>();
  private readonly events = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    // A client that is slow must not hold up the reply
    new CountQueuingStrategy({highWaterMark: Number.POSITIVE_INFINITY}),
    new CountQueuingStrategy({highWaterMark: Number.POSITIVE_INFINITY}),
  );
  private readonly writer = this.events.writable.getWriter();
  private readonly encoder = new TextEncoder();

  /** Passes on an event of an answer with these headers. */
  async relay(event: string, headers: Headers): Promise<void> {
    this.started.resolve(new Headers(headers));
    await this.writer.write(this.encoder.encode(event));
  }

  /** Returns an answer with the events and then `reply`, once there is an event. */
  async answerWith(reply: Promise<Response>): Promise<Response> {
    const headers = await this.started.promise;
    void this.finish(reply);
    return new Response(this.events.readable, {headers});
  }

  /** Adds the last event. Never rejects, as the client gets the error. */
  private async finish(reply: Promise<Response>): Promise<void> {
    try {
      const response = await reply;
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The answer ended with HTTP ${response.status}`);
      }
      const data = await response.text();
      if (data !== '') {
        await this.writer.write(this.encoder.encode(`data: ${data}\n\n`));
      }
      await this.writer.close();
    } catch (error) {
      await this.writer.abort(error).catch(() => undefined);
    }
  }
}

/**
 * Reads a stream of Metorial up to the reply to the message with this ID, which it returns, and gives
 * the events before it to `events`. All are events if the message has no ID.
 */
async function takeReply(
  streamHeaders: Headers,
  body: ReadableStream<Uint8Array>,
  id: unknown,
  events: EventRelay | null,
): Promise<Response> {
  const headers = new Headers(streamHeaders);
  headers.delete('content-length');
  headers.delete('content-encoding');
  let reply: string | undefined;
  for await (const {data, raw} of parseSseStream(body)) {
    const message = parseJsonRpc(data);
    // Metorial numbers its own requests too, but those have a method
    if (id !== undefined && message?.id === id && message.method === undefined) {
      reply = data;
      break;
    }
    await events?.relay(raw, headers);
  }
  if (reply !== undefined) {
    // Only possible after the loop, which locks the body
    void body.cancel().catch(() => undefined);
    headers.set('content-type', 'application/json');
    return new Response(reply, {headers});
  }
  headers.delete('content-type');
  // An empty stream makes the packages tell the client that no reply came
  return id === undefined
    ? new Response(null, {status: 202, headers})
    : new Response('', {headers: [...headers, ['content-type', SSE_CONTENT_TYPE]]});
}

/** A log for the Outpost's packages, without what could be a secret. */
class OutpostLogger implements Logger {
  /** Returns whether the current request has ended, after which its errors mean nothing. */
  private readonly isEnded: () => boolean;

  constructor(isEnded: () => boolean) {
    this.isEnded = isEnded;
  }

  trace(): void {
    // Only for those who work on the packages
  }

  debug(): void {
    // Only for those who work on the packages
  }

  info(): void {
    // Sofa logs the registration itself
  }

  warn(message: string, fields?: LogFields): void {
    this.write('warn', message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.write('error', message, fields);
  }

  child(): Logger {
    return this;
  }

  private write(level: 'warn' | 'error', message: string, fields: LogFields = {}): void {
    if (this.isEnded()) {
      return;
    }
    const safeFields = SAFE_LOG_FIELDS.flatMap(name =>
      name in fields ? [[name, fields[name]]] : [],
    );
    log[level](message, Object.fromEntries(safeFields));
  }
}

/** Returns whether Metorial decided that the Outpost may not run a service. */
function isDenied({services = []}: InstanceCredentials, id: string): boolean {
  return services.some(service => service.id === id && !service.granted);
}

/** Waits, but not longer than until `signal` aborts. */
async function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, {signal}).catch(() => undefined);
}

/**
 * Returns the URL of an endpoint of Metorial, or null if a token must not be sent there. Checks the text
 * too, as `URL` would drop or resolve what is wrong with it.
 */
function parseEndpointUrl(text: string, upstreamOrigin: string): URL | null {
  const [path = ''] = text.split('?');
  if (/[\s\p{Cc}\\#]|%2e|%2f|%5c/iu.test(text) || /\/\.\.?(?:\/|$)/.test(path)) {
    return null;
  }
  const url = URL.parse(text);
  if (url?.origin !== upstreamOrigin || url.username !== '' || url.password !== '') {
    return null;
  }
  return /^\/connect\/(?:magic|mcp|portal|plugin)(?:\/[^/]+)+$/.test(url.pathname) ? url : null;
}

/** Returns whether Metorial failed or refused Sofa's token, which a client can do nothing about. */
function isUpstreamFailure(status: number): boolean {
  return status === 401 || status === 403 || status >= 500;
}

/**
 * Reads the message of a client, and returns it with its text.
 *
 * @throws {ToolsRefusalError} If the body is not a single JSON-RPC message.
 */
async function readMessage(request: Request): Promise<{text: string; message: MessageHead}> {
  let text: string;
  try {
    text = await request.text();
  } catch (error) {
    throw new ToolsRefusalError('VALIDATION_ERROR', 'The body is incomplete', {cause: error});
  }
  const message = parseJsonRpc(text);
  if (!message) {
    throw new ToolsRefusalError('VALIDATION_ERROR', 'The body must be a single JSON-RPC message');
  }
  return {text, message};
}

/** Parses a JSON-RPC message. Returns undefined for anything else, such as a batch of them. */
function parseJsonRpc(text: string): MessageHead | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return JsonRpcMessageSchema.safeParse(value).data;
}

function pickHeaders(headers: Headers, names: readonly string[]): Headers {
  const picked = new Headers();
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) {
      picked.set(name, value);
    }
  }
  return picked;
}

/** Returns a body that passes on each chunk at once, and ends with its exchange, or the reverse. */
function relayBody(
  body: ReadableStream<Uint8Array>,
  {signal, release}: Exchange,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let isOpen = true;
  const end = () => {
    isOpen = false;
    release();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => {
        if (isOpen) {
          end();
          controller.close();
          void reader.cancel().catch(() => undefined);
        }
      };
      signal.addEventListener('abort', onAbort, {once: true});
      if (signal.aborted) {
        onAbort();
      }
    },
    async pull(controller) {
      try {
        const {done, value} = await reader.read();
        if (!isOpen) {
          return;
        }
        if (!done) {
          controller.enqueue(value);
          return;
        }
        end();
        controller.close();
      } catch (error) {
        if (isOpen) {
          end();
          controller.error(error);
        }
      }
    },
    async cancel(reason) {
      end();
      await reader.cancel(reason);
    },
  });
}
