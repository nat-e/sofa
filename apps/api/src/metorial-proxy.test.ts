import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {
  type ClientRequest,
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as sendRequest,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {getRequestListener} from '@hono/node-server';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {adaId, PRIVATE_URL} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {MetorialProxy, MetorialUnavailableError} from './metorial-proxy.ts';
import {UserLogins} from './user-logins.ts';

const MESSAGE = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';

let database: Database;
let userLogins: UserLogins;
let userId: string;
let server: FakeMcpServer;
let proxy: MetorialProxy;
let metorialUrl: string;
/** The API, which answers each request with what `proxy` does. */
let api: Server;
let apiUrl: string;
let logs: string[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  server = await FakeMcpServer.start();
  metorialUrl = `${server.origin}/connect/magic/life?key=secret-key`;
  database = new Database(databaseUrl());
  userId = await adaId(database);
  userLogins = new UserLogins({
    database,
    encryptionKey: randomBytes(32),
    callbackUrl: `${PRIVATE_URL}/login/callback`,
    serviceOf: url => new McpOAuth(url),
    onLoginNeeded: () => undefined,
    onSignedIn: () => undefined,
  });
  proxy = new MetorialProxy({userLogins, privateUrl: PRIVATE_URL});
  await server.signIn(userLogins, userId, metorialUrl);

  api = createServer(
    getRequestListener(async request => {
      try {
        return await proxy.forward(
          {userId, userName: 'Ada', projectName: 'life', metorialUrl},
          request,
        );
      } catch (error) {
        return new Response(
          error instanceof MetorialUnavailableError ? 'unavailable' : String(error),
          {
            status: 502,
          },
        );
      }
    }),
  );
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterEach(async () => {
  proxy.close();
  api.close();
  api.closeAllConnections();
  server.close();
  await userLogins.drain();
  await database.close();
  vi.restoreAllMocks();
  expect(logs.join('')).not.toMatch(/secret|tools\/list|connect/);
});

it.each(['GET', 'POST', 'DELETE'])('forwards a %s with the token of the user', async method => {
  const body = method === 'POST' ? MESSAGE : undefined;
  await fetch(apiUrl, {method, body});

  expect(server.requests).toMatchObject([
    {
      ...{method, body: body ?? '', url: '/connect/magic/life?key=secret-key'},
      headers: {authorization: `Bearer ${[...server.accessTokens][0]}`},
    },
  ]);
});

it('only passes on the headers of MCP', async () => {
  server.answer = response => {
    response.writeHead(200, {
      'content-type': 'application/json',
      'mcp-session-id': 'session-2',
      'set-cookie': 'a=secret',
      'x-other': 'secret',
    });
    response.end('{}');
  };

  const {headers} = await fetch(apiUrl, {
    method: 'POST',
    body: MESSAGE,
    headers: {
      'authorization': 'Bearer workspace-token',
      'accept': 'application/json, text/event-stream',
      'content-type': 'application/json',
      'last-event-id': '7',
      'mcp-session-id': 'session-1',
      'mcp-protocol-version': '2025-11-25',
      'cookie': 'a=workspace-token',
      'x-sofa-workspace': 'workspace-token',
      'proxy-authorization': 'workspace-token',
    },
  });

  const received = server.requests[0]?.headers;
  expect(received).toMatchObject({
    'accept': 'application/json, text/event-stream',
    'content-type': 'application/json',
    'last-event-id': '7',
    'mcp-session-id': 'session-1',
    'mcp-protocol-version': '2025-11-25',
  });
  expect(JSON.stringify(received)).not.toContain('workspace-token');
  expect(headers.get('mcp-session-id')).toBe('session-2');
  expect(JSON.stringify([...headers])).not.toContain('secret');
});

it.each([202, 400, 403, 404, 500])('passes on an answer with HTTP %i', async status => {
  server.answer = response => {
    response.writeHead(status, {'www-authenticate': 'Bearer'}).end('text');
  };

  const answer = await fetch(apiUrl, {method: 'POST', body: MESSAGE});

  expect([answer.status, await answer.text()]).toEqual([status, 'text']);
  // Pi would start a sign-in of its own
  expect(answer.headers.has('www-authenticate')).toBe(false);
});

describe('a stream', () => {
  /** Opens a stream, and returns the server's side of it with the answer to the pod. */
  async function openStream(signal?: AbortSignal): Promise<[ServerResponse, Response]> {
    const started = Promise.withResolvers<ServerResponse>();
    server.answer = response => {
      response.writeHead(200, {'content-type': 'text/event-stream'}).flushHeaders();
      started.resolve(response);
    };
    // Resolves before the first event
    const answer = await fetch(apiUrl, {signal});
    return [await started.promise, answer];
  }

  it('arrives event by event', async () => {
    const [stream, answer] = await openStream();
    const reader = answer.body?.pipeThrough(new TextDecoderStream()).getReader();

    for (const event of ['data: 1\n\n', 'data: 2\n\n']) {
      stream.write(event);
      expect(await reader?.read()).toEqual({done: false, value: event});
    }
    stream.end();
    expect((await reader?.read())?.done).toBe(true);
  });

  it('ends when the pod leaves', async () => {
    const pod = new AbortController();
    const [stream] = await openStream(pod.signal);

    pod.abort();

    await once(stream, 'close');
  });

  it('does not keep a tool call waiting', async () => {
    const [stream] = await openStream();
    server.answer = response => {
      response.writeHead(200).end('{}');
    };

    expect((await fetch(apiUrl, {method: 'POST', body: MESSAGE})).status).toBe(200);

    expect(stream.writableEnded).toBe(false);
  });

  it('ends when the API shuts down', async () => {
    const [stream, answer] = await openStream();
    const closed = once(stream, 'close');

    proxy.close();

    await expect(answer.text()).rejects.toThrow();
    await closed;
  });
});

it('ends a request without an answer when the pod leaves', async () => {
  const started = Promise.withResolvers<ServerResponse>();
  server.answer = response => {
    started.resolve(response);
  };
  const pod = new AbortController();
  const request = fetch(apiUrl, {method: 'POST', body: MESSAGE, signal: pod.signal});
  const response = await started.promise;

  pod.abort();

  await expect(request).rejects.toThrow('aborted');
  await once(response, 'close');
  expect(logs.join('')).not.toContain('No answer');
});

describe('a body that stalls', () => {
  /** Sends the start of a body, and returns the pod's side of the request with the server's. */
  async function startBody(): Promise<[ClientRequest, IncomingMessage]> {
    const started = Promise.withResolvers<IncomingMessage>();
    server.onStart = request => {
      started.resolve(request);
    };
    const pod = sendRequest(apiUrl, {method: 'POST'});
    // Its connection ends before the body does
    pod.on('error', () => undefined);
    pod.write('{');
    return [pod, await started.promise];
  }

  it('does not keep the API from shutting down', async () => {
    await startBody();
    const closed = once(api, 'close');

    api.close();
    proxy.close();

    await closed;
    expect(logs.join('')).not.toContain('No answer');
  });

  it('ends when the pod leaves', async () => {
    const [pod, received] = await startBody();
    const closed = new Promise<void>(resolve => {
      received.once('close', () => {
        resolve();
      });
    });

    pod.destroy();

    await closed;
    expect(logs.join('')).not.toContain('No answer');
  });
});

describe('a login', () => {
  /** Returns the text that sends the user to sign in. */
  function signInText(): string {
    return `Not signed in to Metorial for life. Ada must open ${PRIVATE_URL}/login/metorial/life, then run "/mcp reconnect sofa" here.`;
  }

  async function call() {
    const response = await fetch(apiUrl, {method: 'POST', body: MESSAGE});
    const {status, headers} = response;
    return {status, type: headers.get('content-type'), text: await response.text()};
  }

  it('is asked for in words if there is none', async () => {
    await userLogins.remove(userId, metorialUrl);

    expect(await call()).toEqual({
      status: 403,
      type: expect.stringMatching(/^text\/plain/),
      text: signInText(),
    });
    expect(server.requests).toEqual([]);
  });

  it('is renewed if the server takes back its token, without a second call', async () => {
    server.accessTokens.clear();

    expect(await call()).toEqual({
      status: 403,
      type: expect.stringMatching(/^text\/plain/),
      text: 'The access to Metorial for life was just renewed. Try again.',
    });

    expect(server.requests).toHaveLength(1);
    expect(logs.join('')).toContain('Metorial refused a token');
    expect(await call()).toMatchObject({status: 200, text: '{}'});
  });

  it('is also renewed if the answer breaks off', async () => {
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (input !== metorialUrl) {
        return realFetch(input, init);
      }
      const body = new ReadableStream({
        cancel() {
          throw new Error('secret');
        },
      });
      return new Response(body, {status: 401});
    });

    expect(await call()).toMatchObject({status: 403, text: expect.stringContaining('renewed')});
  });

  it('is asked for again if the server takes back all of it', async () => {
    server.accessTokens.clear();
    server.answerTokens = response => {
      response
        .writeHead(400, {'content-type': 'application/json'})
        .end('{"error":"invalid_grant"}');
    };

    expect(await call()).toMatchObject({status: 403, text: signInText()});
    expect(await call()).toMatchObject({status: 403, text: signInText()});

    expect(server.requests).toHaveLength(1);
    expect(await userLogins.list(userId)).toMatchObject([{needsLogin: true}]);
  });

  it('goes on if it cannot be renewed for now', async () => {
    server.accessTokens.clear();
    server.answerTokens = response => {
      response.writeHead(503).end('secret');
    };
    expect(await call()).toMatchObject({status: 502, text: 'unavailable'});

    server.answerTokens = null;
    expect(await call()).toMatchObject({status: 403, text: expect.stringContaining('renewed')});
    expect(await call()).toMatchObject({status: 200});
  });
});

describe('a server', () => {
  it('cannot send the token elsewhere', async () => {
    server.answer = response => {
      response.writeHead(307, {location: '/other'}).end();
    };

    expect((await fetch(apiUrl, {method: 'POST', body: MESSAGE})).status).toBe(502);
    expect(server.requests).toHaveLength(1);
  });

  it('that is down is only logged', async () => {
    server.close();

    expect((await fetch(apiUrl, {method: 'POST', body: MESSAGE})).status).toBe(502);
    expect(logs.join('')).toContain('ECONNREFUSED');
  });
});
