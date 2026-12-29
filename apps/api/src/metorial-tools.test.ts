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
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {FakeMetorial} from '../test/fake-metorial.ts';
import {createMetorialTools, type MetorialTools, ToolsError} from './metorial-tools.ts';

const MESSAGE = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';

let metorial: FakeMetorial;
let tools: MetorialTools;
let toolsUrl: string;
/** The API, which answers each request with what `tools` does. */
let api: Server;
let apiUrl: string;
let logs: string[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  metorial = await FakeMetorial.start();
  toolsUrl = `${metorial.origin}/connect/magic/life?key=secret-key`;
  const created = createMetorialTools(metorial.env);
  if (!created) {
    throw new Error('Metorial is not configured');
  }
  tools = created;

  api = createServer(
    getRequestListener(async request => {
      try {
        return await tools.forward(toolsUrl, request);
      } catch (error) {
        return new Response(error instanceof ToolsError ? error.code : String(error), {
          status: 502,
        });
      }
    }),
  );
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterEach(() => {
  tools.close();
  api.close();
  api.closeAllConnections();
  metorial.close();
  vi.restoreAllMocks();
});

describe('the settings', () => {
  it('give no tools when there are none', () => {
    expect(createMetorialTools({})).toBeNull();
    expect(createMetorialTools({METORIAL_URL: '', METORIAL_MCP_TOKEN: ''})).toBeNull();
  });

  const url = 'https://metorial.example';
  it.each([
    {METORIAL_URL: url},
    {METORIAL_MCP_TOKEN: 'secret'},
    {METORIAL_URL: url, METORIAL_MCP_TOKEN: 'secret\n'},
    {METORIAL_URL: 'http://secret.example', METORIAL_MCP_TOKEN: 'secret'},
    {METORIAL_URL: 'secret', METORIAL_MCP_TOKEN: 'secret'},
  ])('are refused when they are %j, without showing them', env => {
    expect(() => createMetorialTools(env)).toThrow(/^(?!.*secret).*METORIAL_/);
  });
});

it.each(['GET', 'POST', 'DELETE'])('forwards a %s with the token of Metorial', async method => {
  const body = method === 'POST' ? MESSAGE : undefined;
  await fetch(apiUrl, {method, body});

  expect(metorial.requests).toMatchObject([
    {
      ...{method, body: body ?? '', url: '/connect/magic/life?key=secret-key'},
      headers: {authorization: `Bearer ${FakeMetorial.TOKEN}`},
    },
  ]);
});

it('only passes on the headers of MCP', async () => {
  metorial.answer = response => {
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

  const received = metorial.requests[0]?.headers;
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

it.each([202, 400, 404, 500])('passes on an answer with HTTP %i', async status => {
  metorial.answer = response => {
    response.writeHead(status).end('text');
  };

  const answer = await fetch(apiUrl, {method: 'POST', body: MESSAGE});

  expect([answer.status, await answer.text()]).toEqual([status, 'text']);
});

describe('a stream', () => {
  /** Opens a stream, and returns Metorial's side of it with the answer to the pod. */
  async function openStream(signal?: AbortSignal): Promise<[ServerResponse, Response]> {
    const started = Promise.withResolvers<ServerResponse>();
    metorial.answer = response => {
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

  it('ends when the API shuts down', async () => {
    const [stream, answer] = await openStream();
    const closed = once(stream, 'close');

    tools.close();

    await expect(answer.text()).rejects.toThrow();
    await closed;
  });
});

it('ends a request without an answer when the pod leaves', async () => {
  const started = Promise.withResolvers<ServerResponse>();
  metorial.answer = response => {
    started.resolve(response);
  };
  const pod = new AbortController();
  const request = fetch(apiUrl, {method: 'POST', body: MESSAGE, signal: pod.signal});
  const response = await started.promise;

  pod.abort();

  await expect(request).rejects.toThrow('aborted');
  await once(response, 'close');
  expect(logs).toEqual([]);
});

describe('a body that stalls', () => {
  /** Sends the start of a body, and returns the pod's side of the request with Metorial's. */
  async function startBody(): Promise<[ClientRequest, IncomingMessage]> {
    const started = Promise.withResolvers<IncomingMessage>();
    metorial.onStart = request => {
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
    tools.close();

    await closed;
    expect(logs).toEqual([]);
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
    expect(logs).toEqual([]);
  });
});

describe('a refusal', () => {
  async function refusal(): Promise<string> {
    return (await fetch(apiUrl, {method: 'POST', body: MESSAGE})).text();
  }

  it('keeps the token from another origin', async () => {
    const other = await FakeMetorial.start();
    onTestFinished(() => {
      other.close();
    });
    toolsUrl = `${other.origin}/connect/magic/life`;

    expect(await refusal()).toBe('INVALID_TOOLS_URL');
    expect(other.requests).toEqual([]);
  });

  it('does not follow a redirect', async () => {
    metorial.answer = response => {
      response.writeHead(307, {location: '/other'}).end();
    };

    expect(await refusal()).toBe('TOOLS_UPSTREAM_ERROR');
    expect(metorial.requests).toHaveLength(1);
  });

  it.each([401, 403])('hides HTTP %i, which is about the token of Sofa', async status => {
    metorial.answer = response => {
      response.writeHead(status, {'www-authenticate': 'Bearer'}).end('secret');
    };

    expect(await refusal()).toBe('TOOLS_UPSTREAM_ERROR');
    expect(logs.join('')).toContain(`"status":${status}`);
    expect(logs.join('')).not.toContain('secret');
  });

  it('says that Metorial is down, and logs no secret', async () => {
    metorial.close();

    expect(await refusal()).toBe('TOOLS_UPSTREAM_ERROR');
    expect(logs.join('')).toContain('ECONNREFUSED');
    expect(logs.join('')).not.toMatch(/secret|tools\/list|connect\/magic/);
  });
});
