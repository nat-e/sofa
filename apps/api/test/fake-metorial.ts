import {generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import {createServer, type IncomingHttpHeaders, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import {encodeCredentialEnvelope} from '@metorial-outpost/credential-envelope';

/** A JSON-RPC message, as far as the tests look at it. */
export interface RpcMessage {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: {name?: string; cursor?: string; arguments?: unknown};
}

/** A request of a workspace that reached Metorial. */
export interface MetorialRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  message: RpcMessage | undefined;
}

/** A handler that answers a request to an endpoint. */
export type EndpointHandler = (
  request: MetorialRequest,
  response: ServerResponse,
) => Promise<void> | void;

/** Returns a credential of an Outpost, with a key that Metorial would not know. */
export function createCredential(endpoint = 'https://api.metorial.example'): string {
  const {privateKey} = generateKeyPairSync('ed25519');
  return encodeCredentialEnvelope({
    version: 1,
    endpoint,
    outpost_id: 'otp_test',
    credential_id: 'otc_test',
    private_key: privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64url'),
  });
}

/** Answers with JSON. */
export function sendJson(response: ServerResponse, body: unknown, headers = {}): void {
  response.writeHead(200, {'content-type': 'application/json', ...headers});
  response.end(JSON.stringify(body));
}

/** Metorial's API on a local port: registers any Outpost, and answers for its endpoints. */
export class FakeMetorial {
  /** The requests to endpoints so far. */
  readonly requests: MetorialRequest[] = [];
  /** The paths of the Outpost protocol that were requested so far. */
  readonly protocolPaths: string[] = [];
  /** Whether it refuses registrations with an error that has a secret. */
  isDown = false;
  /** Whether it allows Outposts to serve MCP. */
  isGranted = true;
  /** The tools that `tools/list` answers with, in pages. */
  toolPages: string[][] = [[]];
  /** The handler to use in place of `answer`. */
  handler?: EndpointHandler;
  private readonly credential = createCredential();
  private readonly server: Server;

  private constructor() {
    this.server = createServer(async (request, response) => {
      const {method = '', url = '', headers} = request;
      const body = await text(request);
      if (url.startsWith('/outpost/')) {
        this.protocolPaths.push(url);
        this.answerProtocol(url, response);
        return;
      }
      const received = {method, url, headers, message: body ? JSON.parse(body) : undefined};
      this.requests.push(received);
      await (this.handler ?? this.answer)(received, response);
    });
  }

  static async start(): Promise<FakeMetorial> {
    const metorial = new FakeMetorial();
    metorial.server.listen(0, '127.0.0.1');
    await once(metorial.server, 'listening');
    return metorial;
  }

  get origin(): string {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** The variables that make the API use it. */
  get env(): NodeJS.ProcessEnv {
    return {
      METORIAL_OUTPOST_CREDENTIAL: this.credential,
      METORIAL_MCP_TOKEN: 'metorial_sk_default',
      SOFA_METORIAL_UPSTREAM_URL: this.origin,
    };
  }

  /** Returns the requests that had this JSON-RPC method. */
  requestsOf(rpcMethod: string): MetorialRequest[] {
    return this.requests.filter(({message}) => message?.method === rpcMethod);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  /** The usual answers: starts a session, lists the tools and says which tool was called. */
  readonly answer: EndpointHandler = ({message}, response) => {
    const {id, method, params} = message ?? {};
    if (id === undefined) {
      response.writeHead(202).end();
    } else if (method === 'initialize') {
      sendJson(response, {jsonrpc: '2.0', id, result: {}}, {'mcp-session-id': 'session-1'});
    } else if (method === 'tools/list') {
      const page = Number(params?.cursor ?? 0);
      const tools = (this.toolPages[page] ?? []).map(name => ({
        name,
        title: name,
        inputSchema: {},
      }));
      const nextCursor = page + 1 < this.toolPages.length ? {nextCursor: `${page + 1}`} : {};
      sendJson(response, {jsonrpc: '2.0', id, result: {tools, ...nextCursor}});
    } else {
      const content = [{type: 'text', text: `Metorial ran ${params?.name}`}];
      sendJson(response, {jsonrpc: '2.0', id, result: {content}});
    }
  };

  private answerProtocol(url: string, response: ServerResponse): void {
    if (this.isDown) {
      response.writeHead(503).end('secret-of-metorial');
    } else if (url.endsWith('/challenge')) {
      sendJson(response, {challenge_id: 'och_1', challenge: 'AAAA'});
    } else if (url.endsWith('/register')) {
      const services = [{id: 'mcp_connection_proxy', granted: this.isGranted}];
      sendJson(response, {instance_token: 'instance-token', services});
    } else {
      sendJson(response, {access: []});
    }
  }
}
