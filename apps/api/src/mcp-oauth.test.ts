import type {ServerResponse} from 'node:http';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {
  LoginRefusedError,
  type LoginSecrets,
  LoginUnavailableError,
  type RenewableSecrets,
} from './user-logins.ts';

const REDIRECT_URI = 'https://sofa.example/login/callback/key';
const STATE = 'secret-state';

let server: FakeMcpServer;
let metorialUrl: string;
let service: McpOAuth;

beforeEach(async () => {
  server = await FakeMcpServer.start();
  metorialUrl = `${server.origin}/connect/life`;
  service = new McpOAuth(metorialUrl);
});

afterEach(() => {
  server.close();
  vi.restoreAllMocks();
});

async function signIn(): Promise<RenewableSecrets> {
  const {url, finish} = await service.startSignIn(REDIRECT_URI, STATE);
  const {secrets, account} = await finish(server.approve(url).searchParams);
  expect(account).toBeNull();
  return renewable(secrets);
}

function renewable({refreshToken, ...secrets}: LoginSecrets): RenewableSecrets {
  if (refreshToken === null) {
    throw new Error('There is no refresh token');
  }
  return {...secrets, refreshToken};
}

function answerJson(status: number, body: object): (response: ServerResponse) => void {
  return response => {
    response.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body));
  };
}

/** Returns the error of a request, which has nothing that only Sofa and the server may know. */
async function errorOf(request: Promise<unknown>): Promise<Error> {
  const error = await request.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof LoginRefusedError || error instanceof LoginUnavailableError)) {
    throw new Error('Not an error of a service', {cause: error});
  }
  expect(`${error.stack} ${JSON.stringify(error)}`).not.toMatch(/secret|127\.0\.0\.1:|connect/);
  expect(error.cause).toBeUndefined();
  return error;
}

it('has a key for each URL, which does not show it', () => {
  const keys = ['https://a.example/life', 'https://a.example/work'].map(
    url => new McpOAuth(url).key,
  );

  expect(keys).toEqual([
    expect.stringMatching(/^[0-9a-f]{32}$/),
    expect.stringMatching(/^[0-9a-f]{32}$/),
  ]);
  expect(keys[0]).not.toBe(keys[1]);
});

describe('a sign-in', () => {
  it('registers Sofa, and asks for a token that only works for the server', async () => {
    const {url} = await service.startSignIn(REDIRECT_URI, STATE);

    expect(server.clients).toMatchObject([
      {
        client_name: 'Sofa',
        application_type: 'web',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_basic',
      },
    ]);
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT_URI,
      state: STATE,
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
      resource: metorialUrl,
    });
  });

  it.each(['client_secret_basic', 'client_secret_post', 'none'])(
    'gives a login to a server that only supports %s',
    async method => {
      server.metadata = {token_endpoint_auth_methods_supported: [method]};

      const secrets = await signIn();

      expect(secrets).toMatchObject({
        accessToken: expect.stringContaining('secret-access'),
        refreshToken: expect.stringContaining('secret-refresh'),
      });
      const lifeMs = Date.parse(secrets.expiresAt ?? '') - Date.now();
      expect(lifeMs).toBeGreaterThan(3_590_000);
      expect(lifeMs).toBeLessThanOrEqual(3_600_000);
      expect(server.tokenRequests).toMatchObject([{resource: metorialUrl}]);
      expect((await service.refresh(secrets)).accessToken).not.toBe(secrets.accessToken);
    },
  );

  it('names the server as it names itself', async () => {
    const resource = `${server.origin.replace('http:', 'HTTP:')}/connect/life`;
    server.metadata = {resource, authorization_servers: [metorialUrl]};

    const {url} = await service.startSignIn(REDIRECT_URI, STATE);

    expect(new URL(url).searchParams.get('resource')).toBe(resource);
  });

  it('does not know when a token expires if the server does not say', async () => {
    server.expiresInSec = undefined;

    expect((await signIn()).expiresAt).toBeNull();
  });

  it.each([
    ['describes another server', {resource: 'https://secret.example/mcp'}],
    ['has no sign-in', {authorization_servers: []}],
    ['has another name', {issuer: 'https://secret.example'}],
    ['does not support PKCE with S256', {code_challenge_methods_supported: ['plain']}],
    ['does not say that it supports PKCE', {code_challenge_methods_supported: undefined}],
    ['does not let clients register', {registration_endpoint: undefined}],
    ['only takes signed requests', {token_endpoint_auth_methods_supported: ['private_key_jwt']}],
    ['has a page that is none', {authorization_endpoint: 'secret'}],
    ['has a script as its page', {authorization_endpoint: 'javascript:secret()'}],
  ])('does not start if the server %s', async (_problem, metadata) => {
    server.metadata = metadata;

    expect(await errorOf(service.startSignIn(REDIRECT_URI, STATE))).toBeInstanceOf(
      LoginUnavailableError,
    );
  });

  it.each(['client_secret_basic', 'client_secret_post'])(
    'does not start if a client for %s gets no secret',
    async method => {
      server.metadata = {token_endpoint_auth_methods_supported: [method]};
      server.clientFields = {client_secret: undefined};

      expect(await errorOf(service.startSignIn(REDIRECT_URI, STATE))).toBeInstanceOf(
        LoginUnavailableError,
      );
    },
  );

  it.each(['http://secret.example/authorize', 'http://localhost/authorize', 'javascript:secret()'])(
    'of an https server does not open %s',
    async page => {
      const fetched = vi.spyOn(globalThis, 'fetch');
      const secureUrl = 'https://tools.example/mcp';
      const metadata = {
        issuer: secureUrl,
        authorization_endpoint: page,
        registration_endpoint: 'https://tools.example/register',
        code_challenge_methods_supported: ['S256'],
      };
      fetched
        .mockResolvedValueOnce(
          Response.json({resource: secureUrl, authorization_servers: [secureUrl]}),
        )
        .mockResolvedValueOnce(Response.json(metadata))
        .mockResolvedValueOnce(
          Response.json(
            {client_id: 'client-1', client_secret: 'secret', client_secret_expires_at: 0},
            {status: 201},
          ),
        );

      const error = await errorOf(new McpOAuth(secureUrl).startSignIn(REDIRECT_URI, STATE));
      expect(error.message).toContain('does not use https');
    },
  );

  it('sends nothing without https to the other addresses of an https server', async () => {
    const secureUrl = 'https://localhost/mcp';
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({resource: secureUrl, authorization_servers: ['http://localhost']}),
      );

    expect(await errorOf(new McpOAuth(secureUrl).startSignIn(REDIRECT_URI, STATE))).toBeInstanceOf(
      LoginUnavailableError,
    );
    expect(fetched).toHaveBeenCalledOnce();
  });

  it('follows no redirect, and waits for no answer without an end', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');

    await signIn();

    expect(fetched).toHaveBeenCalledTimes(4);
    for (const [, init] of fetched.mock.calls) {
      expect(init).toMatchObject({redirect: 'error', signal: expect.any(AbortSignal)});
    }
  });

  it('is refused if the user refuses', async () => {
    const {finish} = await service.startSignIn(REDIRECT_URI, STATE);
    const answer = new URLSearchParams({
      error: 'access_denied',
      error_description: 'secret',
      state: STATE,
    });

    expect(await errorOf(finish(answer))).toBeInstanceOf(LoginRefusedError);
    expect(server.tokenRequests).toEqual([]);
  });

  it.each([
    ['another state', {state: 'secret-other'}],
    ['the name of another server', {iss: 'https://secret.example'}],
    ['no code', {code: ''}],
  ])('asks for no token after an answer with %s', async (_problem, changes) => {
    const {url, finish} = await service.startSignIn(REDIRECT_URI, STATE);
    const answer = new URLSearchParams({
      ...Object.fromEntries(server.approve(url).searchParams),
      ...changes,
    });

    expect(await errorOf(finish(answer))).toBeInstanceOf(LoginUnavailableError);
    expect(server.tokenRequests).toEqual([]);
  });

  it('must come from the server that always says who it is', async () => {
    server.metadata = {authorization_response_iss_parameter_supported: true};
    const {url, finish} = await service.startSignIn(REDIRECT_URI, STATE);

    expect(await errorOf(finish(server.approve(url).searchParams))).toBeInstanceOf(
      LoginUnavailableError,
    );
  });

  it('gives no token that could not be in a header', async () => {
    server.answerTokens = answerJson(200, {access_token: 'secret\n1', token_type: 'Bearer'});
    const {url, finish} = await service.startSignIn(REDIRECT_URI, STATE);

    expect(await errorOf(finish(server.approve(url).searchParams))).toBeInstanceOf(
      LoginUnavailableError,
    );
  });
});

describe('a refresh', () => {
  it('only needs the login, and replaces both tokens', async () => {
    const secrets = await signIn();
    const stored: RenewableSecrets = JSON.parse(JSON.stringify(secrets));
    server.metadata = {token_endpoint: 'https://secret.example'};

    const refreshed = await new McpOAuth(metorialUrl).refresh(stored);

    expect(refreshed.accessToken).not.toBe(secrets.accessToken);
    expect(refreshed.refreshToken).not.toBe(secrets.refreshToken);
    expect(refreshed.serviceData).toEqual(secrets.serviceData);
    expect(server.tokenRequests.at(-1)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: secrets.refreshToken,
      resource: metorialUrl,
    });
    await expect(service.refresh(renewable(refreshed))).resolves.toBeDefined();
  });

  it('keeps the refresh token if there is no new one', async () => {
    const secrets = await signIn();
    server.answerTokens = answerJson(200, {access_token: 'secret-new', token_type: 'bearer'});

    expect(await service.refresh(secrets)).toEqual({
      ...secrets,
      accessToken: 'secret-new',
      expiresAt: null,
    });
  });

  it.each(['access_denied', 'invalid_client', 'invalid_grant', 'unauthorized_client'])(
    'ends the login after %s',
    async code => {
      const secrets = await signIn();
      server.answerTokens = answerJson(400, {error: code, error_description: 'secret'});

      expect(await errorOf(service.refresh(secrets))).toBeInstanceOf(LoginRefusedError);
    },
  );

  it('ends the login if the server has forgotten the client', async () => {
    const secrets = await signIn();
    server.clients.length = 0;

    expect(await errorOf(service.refresh(secrets))).toBeInstanceOf(LoginRefusedError);
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ['HTTP 429', answerJson(429, {error: 'invalid_grant'})],
    ['HTTP 500', answerJson(500, {error: 'invalid_grant'})],
    [
      'HTTP 503 and a challenge',
      response => {
        response
          .writeHead(503, {'content-type': 'application/json', 'www-authenticate': 'Basic a="b"'})
          .end('{"error":"invalid_client"}');
      },
    ],
    ['another error', answerJson(400, {error: 'secret_error'})],
    [
      'a text',
      response => {
        response.writeHead(200).end('secret');
      },
    ],
    ['no token', answerJson(200, {token_type: 'Bearer'})],
    [
      'nothing',
      response => {
        response.destroy();
      },
    ],
    [
      'a redirect',
      response => {
        response.writeHead(307, {location: 'https://secret.example'}).end();
      },
    ],
  ])('only fails after %s', async (_answer, answer) => {
    const secrets = await signIn();
    server.answerTokens = answer;

    expect(await errorOf(service.refresh(secrets))).toBeInstanceOf(LoginUnavailableError);
  });
});

describe('the end of a login', () => {
  it('takes back its refresh token if the server can do that', async () => {
    server.metadata = {revocation_endpoint: `${server.origin}/oauth/revoke`};
    const secrets = await signIn();

    await service.end(secrets);

    expect(server.tokenRequests.at(-1)).toEqual({token: secrets.refreshToken});
    expect(await errorOf(service.refresh(secrets))).toBeInstanceOf(LoginRefusedError);
  });

  it('asks for nothing if it cannot', async () => {
    const secrets = await signIn();

    await service.end(secrets);

    expect(server.tokenRequests).toHaveLength(1);
  });
});
