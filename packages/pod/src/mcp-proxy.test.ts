import {once} from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import {type AddressInfo, connect} from 'node:net';
import {text} from 'node:stream/consumers';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type McpProxy, startMcpProxy} from './mcp-proxy.ts';

interface Received {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let controlPlane: Server;
let proxy: McpProxy;
let requests: Received[];
let answer: (response: ServerResponse) => void;

beforeEach(async () => {
  requests = [];
  answer = response => {
    response.writeHead(200, {'mcp-session-id': 's'}).end('answer');
  };
  vi.spyOn(console, 'error').mockReturnValue();
  const listener: RequestListener = async (request, response) => {
    const {method, url, headers} = request;
    requests.push({method, url, headers, body: await text(request)});
    answer(response);
  };
  controlPlane = createServer(listener);
  controlPlane.listen(0, '127.0.0.1');
  await once(controlPlane, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = controlPlane.address() as AddressInfo;
  proxy = await startMcpProxy(`http://127.0.0.1:${port}`, 'workspace-token');
});

afterEach(async () => {
  await proxy.close();
  controlPlane.close();
  controlPlane.closeAllConnections();
  vi.restoreAllMocks();
});

it('is only for this machine, at a URL without a secret', () => {
  expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
});

it.each(['GET', 'POST', 'DELETE'])('forwards %s with the token of the workspace', async method => {
  const response = await fetch(proxy.url, {
    method,
    headers: {'authorization': 'Bearer other', 'mcp-session-id': 's', 'connection': 'x-hop'},
    ...(method === 'POST' ? {body: '{"id":1}'} : {}),
  });

  expect([response.status, await response.text()]).toEqual([200, 'answer']);
  expect(response.headers.get('mcp-session-id')).toBe('s');
  expect(requests).toEqual([
    {
      method,
      url: '/internal/mcp',
      headers: expect.objectContaining({
        'authorization': 'Bearer workspace-token',
        'mcp-session-id': 's',
      }),
      body: method === 'POST' ? '{"id":1}' : '',
    },
  ]);
});

it('passes on a refusal', async () => {
  answer = response => {
    response.writeHead(503).end('{"error":{}}');
  };
  const response = await fetch(proxy.url);
  expect([response.status, await response.text()]).toEqual([503, '{"error":{}}']);
});

it.each([
  ['GET', '/', 404],
  ['GET', '/mcp/other', 404],
  ['POST', '/internal/report', 404],
  ['PUT', '/mcp', 405],
  ['OPTIONS', '/mcp', 405],
])('refuses %s %s', async (method, path, status) => {
  const response = await fetch(new URL(path, proxy.url), {method});

  expect(response.status).toBe(status);
  expect(requests).toEqual([]);
});

it('says that the control plane does not answer', async () => {
  controlPlane.close();
  controlPlane.closeAllConnections();

  expect((await fetch(proxy.url)).status).toBe(502);
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('workspace-token');
});

describe('a stream', () => {
  let upstream: ServerResponse | undefined;

  beforeEach(() => {
    answer = response => {
      upstream = response;
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.flushHeaders();
    };
  });

  async function open(method: string) {
    const response = await fetch(proxy.url, {method});
    const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
    return {response, read: async () => (await reader?.read())?.value};
  }

  it.each(['GET', 'POST'])(
    'begins before its first event, and has each at once with %s',
    async method => {
      const {response, read} = await open(method);
      expect(response.headers.get('content-type')).toBe('text/event-stream');

      for (const event of ['data: 1\n\n', 'data: 2\n\n']) {
        upstream?.write(event);
        expect(await read()).toBe(event);
      }
    },
  );

  it('ends at the control plane when Pi leaves', async () => {
    const left = new AbortController();
    await fetch(proxy.url, {signal: left.signal});
    const closed = upstream && once(upstream, 'close');

    left.abort();

    await closed;
    expect(upstream?.destroyed).toBe(true);
  });

  it('is cut off when that of the control plane is', async () => {
    const {read} = await open('GET');
    upstream?.destroy();
    await expect(read()).rejects.toThrow();
  });

  it('ends when the proxy closes, which then refuses connections', async () => {
    const {read} = await open('GET');
    const closed = upstream && once(upstream, 'close');

    await proxy.close();

    await expect(read()).rejects.toThrow();
    await closed;
    const socket = connect(Number(new URL(proxy.url).port), '127.0.0.1');
    const [error] = await once(socket, 'error').catch((reason: unknown) => [reason]);
    expect(error).toMatchObject({code: 'ECONNREFUSED'});
  });
});
