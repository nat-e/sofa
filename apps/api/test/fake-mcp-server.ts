import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import type {UserLogins} from '../src/user-logins.ts';

/** A request that reached the server. */
interface McpServerRequest {
  method: string;
  /** The path with the query. */
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A client that registered itself. */
interface RegisteredClient {
  client_id: string;
  client_secret: string;
  token_endpoint_auth_method: string;
  [field: string]: unknown;
}

const AUTHORIZE_PATH = '/oauth/authorize';
const REGISTER_PATH = '/oauth/register';
const TOKEN_PATH = '/oauth/token';
const REVOKE_PATH = '/oauth/revoke';
const RESOURCE_PREFIX = '/.well-known/oauth-protected-resource';
const ISSUER_PREFIX = '/.well-known/oauth-authorization-server';

/**
 * An MCP server on a local port that users sign in to like to Metorial. Each path outside `/oauth` and
 * `/.well-known` is an MCP endpoint, which only takes the tokens of its users. Codes, secrets and tokens
 * start with `secret-`, and are numbered.
 */
export class FakeMcpServer {
  /** The requests to the MCP endpoints so far whose body has arrived. */
  readonly requests: McpServerRequest[] = [];
  /** The requests for tokens and to revoke them so far, with the fields of their form. */
  readonly tokenRequests: Array<Record<string, string>> = [];
  /** The clients that registered so far. */
  readonly clients: RegisteredClient[] = [];
  /** The access tokens that it takes. */
  readonly accessTokens = new Set<string>();
  /** The life of new access tokens. Without one, it says nothing about it. */
  expiresInSec?: number = 3600;
  /** The fields that replace those of a new client, both in its answer and for itself. */
  clientFields: Partial<RegisteredClient> = {};
  /** The fields that replace those of the description of its sign-in. */
  metadata: Record<string, unknown> = {};
  /** Answers a request to an MCP endpoint, by default with an empty JSON object. */
  answer: (response: ServerResponse) => void = response => {
    response.writeHead(200, {'content-type': 'application/json'}).end('{}');
  };
  /** Answers a request for tokens in place of the server, if it is set. */
  answerTokens: ((response: ServerResponse) => void) | null = null;
  /** Sees a request before its body has arrived. Does nothing by default. */
  onStart: (request: IncomingMessage) => void = () => undefined;
  private readonly server: Server;
  /** The parameters of the sign-ins that users have approved, by code. */
  private readonly codes = new Map<string, Record<string, string>>();
  private readonly refreshTokens = new Set<string>();
  private count = 0;

  private constructor() {
    this.server = createServer(async (request, response) => {
      const {method = '', url = '', headers} = request;
      this.onStart(request);
      const body = await text(request).catch(() => null);
      if (body === null) {
        // The API has left
        return;
      }
      if (url.startsWith('/oauth/') || url.startsWith('/.well-known/')) {
        this.answerOAuth({method, url, headers, body}, response);
        return;
      }
      this.requests.push({method, url, headers, body});
      if (this.accessTokens.has(headers.authorization?.replace('Bearer ', '') ?? '')) {
        this.answer(response);
      } else {
        response.writeHead(401, {'www-authenticate': 'Bearer error="invalid_token"'}).end('secret');
      }
    });
  }

  static async start(): Promise<FakeMcpServer> {
    const server = new FakeMcpServer();
    server.server.listen(0, '127.0.0.1');
    await once(server.server, 'listening');
    return server;
  }

  get origin(): string {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Lets a user sign in at the address that Sofa sent them to, and returns the one they come back to. */
  approve(address: string): URL {
    const url = new URL(address);
    if (url.origin !== this.origin || url.pathname !== AUTHORIZE_PATH) {
      throw new Error('Not the page to sign in to this server');
    }
    const params = Object.fromEntries(url.searchParams);
    const code = this.next('code');
    this.codes.set(code, params);
    const callback = new URL(params.redirect_uri ?? '');
    callback.search = new URLSearchParams({code, state: params.state ?? ''}).toString();
    return callback;
  }

  /** Signs a user in to one of its endpoints. */
  async signIn(userLogins: UserLogins, userId: string, metorialUrl: string): Promise<void> {
    const callback = this.approve(await userLogins.startSignIn(userId, metorialUrl));
    const key = callback.pathname.split('/').at(-1) ?? '';
    await userLogins.finishSignIn(userId, key, callback.searchParams);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private next(kind: string): string {
    this.count += 1;
    return `secret-${kind}-${this.count}`;
  }

  private answerOAuth(request: McpServerRequest, response: ServerResponse): void {
    const {url, body} = request;
    const sendJson = (status: number, fields: object, headers: OutgoingHttpHeaders = {}) => {
      response
        .writeHead(status, {'content-type': 'application/json', ...headers})
        .end(JSON.stringify(fields));
    };

    if (url.startsWith(RESOURCE_PREFIX)) {
      const resource = this.origin + url.slice(RESOURCE_PREFIX.length);
      sendJson(200, {resource, authorization_servers: [resource], ...this.metadata});
      return;
    }
    if (url.startsWith(ISSUER_PREFIX)) {
      sendJson(200, {
        issuer: this.origin + url.slice(ISSUER_PREFIX.length),
        authorization_endpoint: this.origin + AUTHORIZE_PATH,
        token_endpoint: this.origin + TOKEN_PATH,
        registration_endpoint: this.origin + REGISTER_PATH,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'none',
          'client_secret_post',
          'client_secret_basic',
        ],
        ...this.metadata,
      });
      return;
    }
    if (url === REGISTER_PATH) {
      const client: RegisteredClient = {
        ...JSON.parse(body),
        client_id: `client-${this.clients.length + 1}`,
        client_secret: this.next('client'),
        client_secret_expires_at: 0,
        ...this.clientFields,
      };
      this.clients.push(client);
      sendJson(201, client);
      return;
    }

    const fields = Object.fromEntries(new URLSearchParams(body));
    this.tokenRequests.push(fields);
    if (this.answerTokens) {
      this.answerTokens(response);
      return;
    }
    const client = this.authenticate(request, fields);
    if (!client) {
      sendJson(401, {error: 'invalid_client'}, {'www-authenticate': 'Basic realm="secret"'});
    } else if (url === REVOKE_PATH) {
      this.refreshTokens.delete(fields.token ?? '');
      response.writeHead(200).end();
    } else if (url === TOKEN_PATH && this.redeem(client, fields)) {
      const accessToken = this.next('access');
      const refreshToken = this.next('refresh');
      this.accessTokens.add(accessToken);
      this.refreshTokens.add(refreshToken);
      sendJson(200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: this.expiresInSec,
      });
    } else {
      sendJson(400, {error: 'invalid_grant', error_description: 'secret'});
    }
  }

  /** Returns the client that proves who it is, in the way it registered for. */
  private authenticate(
    {headers}: McpServerRequest,
    fields: Record<string, string>,
  ): RegisteredClient | undefined {
    const [id, secret] = Buffer.from(headers.authorization?.replace('Basic ', '') ?? '', 'base64')
      .toString()
      .split(':')
      .map(part => decodeURIComponent(part));
    return this.clients.find(client => {
      switch (client.token_endpoint_auth_method) {
        case 'client_secret_basic':
          return client.client_id === id && client.client_secret === secret;
        case 'client_secret_post':
          return (
            client.client_id === fields.client_id && client.client_secret === fields.client_secret
          );
        default:
          return client.client_id === fields.client_id && fields.client_secret === undefined;
      }
    });
  }

  /** Returns whether a code or a refresh token gives a right to new tokens, which it does once. */
  private redeem(client: RegisteredClient, fields: Record<string, string>): boolean {
    if (fields.grant_type === 'refresh_token') {
      return this.refreshTokens.delete(fields.refresh_token ?? '');
    }
    const signIn = this.codes.get(fields.code ?? '');
    this.codes.delete(fields.code ?? '');
    const challenge = createHash('sha256')
      .update(fields.code_verifier ?? '')
      .digest('base64url');
    return (
      signIn?.client_id === client.client_id &&
      signIn.code_challenge_method === 'S256' &&
      signIn.code_challenge === challenge &&
      signIn.redirect_uri === fields.redirect_uri &&
      signIn.resource === fields.resource
    );
  }
}
