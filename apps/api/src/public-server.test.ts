import {once} from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as sendRequest,
} from 'node:http';
import {type AddressInfo, connect, type Socket} from 'node:net';
import type {Duplex} from 'node:stream';
import {buffer, text} from 'node:stream/consumers';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {
  NO_LISTENERS,
  PREVIEW_TOKEN,
  PROJECT,
  projectConfig,
  RUNTIME,
  WORKSPACE,
} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import type {ClusterPod} from './k8s.ts';
import {createProject} from './project-store.ts';
import {createPublicServer, type PublicServer} from './public-server.ts';
import {buildPod} from './workspace-manifests.ts';
import {
  createWorkspace,
  fillSlots,
  findWorkspacePreviews,
  markWorkspaceFailed,
} from './workspace-store.ts';

const DOMAIN = 'preview.example';
/** The query of the requests, which must not be logged. */
const QUERY = 'code=secret-query';
const WEBSOCKET_HEADERS = [
  'Connection: keep-alive, Upgrade',
  'Upgrade: WebSocket',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version: 13',
];
const SWITCHING =
  'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: abc\r\n';

type PublicServerChanges = Partial<Parameters<typeof createPublicServer>[0]>;

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let publicServer: PublicServer;
let publicPort: number;
/** The dev server in the pod. */
let pod: Server;
let podPort: number;
/** Its WebSockets that the proxy has not ended. */
let podSockets: Set<Duplex>;
let onRequest: (request: IncomingMessage, response: ServerResponse) => void;
let onUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
let sockets: Socket[];
let logs: string;

let id: string;
let previewToken: string;
/** The host of the preview `web`. */
let host: string;

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  sockets = [];
  podSockets = new Set();
  onRequest = (_request, response) => {
    response.end('hello');
  };
  onUpgrade = (_request, socket) => {
    socket.write(`${SWITCHING}\r\n`);
    socket.pipe(socket);
  };
  pod = createServer((request, response) => {
    onRequest(request, response);
  });
  pod.on('upgrade', (request, socket, head) => {
    podSockets.add(socket);
    socket.on('error', () => undefined);
    for (const event of ['end', 'close']) {
      socket.on(event, () => {
        podSockets.delete(socket);
      });
    }
    onUpgrade(request, socket, head);
  });
  podPort = await listen(pod);

  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  await startServer();

  const previews = [
    {name: 'web', port: podPort},
    {name: 'admin-api', port: podPort === 5173 ? 5174 : 5173},
  ];
  await createProject(database, projectConfig({name: 'life', previews}));
  id = (await createWorkspace(database, {project: 'life', name: 'taxes'}))?.id ?? '';
  await fillSlots(database, async () => undefined);
  previewToken = (await findWorkspacePreviews(database, id))?.previewToken ?? '';
  host = `web-${previewToken}.${DOMAIN}`;
  await setState('running', 3);
  addPod();
});

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  await publicServer.close();
  pod.closeAllConnections();
  for (const socket of podSockets) {
    socket.destroy();
  }
  pod.close();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();

  // Whatever a test does
  expect(logs.toLowerCase()).not.toContain(previewToken);
  expect(logs.toLowerCase()).not.toContain(DOMAIN);
  expect(logs).not.toContain(QUERY);
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  return (server.address() as AddressInfo).port;
}

/** Starts the public server, instead of the one that runs if there is one. */
async function startServer(changes: PublicServerChanges = {}): Promise<void> {
  await publicServer?.close();
  const fallbackApp = createApp('public');
  fallbackApp.all('/webhook', c => c.text('webhook'));
  publicServer = createPublicServer({
    database,
    cluster,
    previewDomain: DOMAIN,
    fallbackApp,
    drainTimeoutMs: 300,
    ...changes,
  });
  publicPort = await listen(publicServer.server);
}

function addPod(changes: Partial<ClusterPod> = {}): void {
  const start = {
    version: 2,
    token: 'token',
    previewToken: PREVIEW_TOKEN,
    preparedRunId: null,
    settings: null,
  };
  cluster.addPod(buildPod({...WORKSPACE, id}, PROJECT, start, RUNTIME), {
    podIp: '127.0.0.1',
    ...changes,
  });
}

async function setState(state: string, version = 3): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2, version = $3 WHERE id = $1', [
    id,
    state,
    version,
  ]);
}

function podLookups(): number {
  return cluster.calls.filter(method => method === 'getPod').length;
}

/** Makes the cluster wait before it returns a pod, until the function it returns is called. */
function holdPodLookups(): () => void {
  const {promise, resolve} = Promise.withResolvers<void>();
  cluster.before = () => promise;
  return resolve;
}

interface RequestOptions {
  method?: string;
  path?: string;
  headers?: {[name: string]: string | string[]};
  body?: string | Buffer;
}

/** Sends a request to the preview, or to the `host` in the headers, and returns the answer's start. */
async function open({
  method = 'GET',
  path = `/?${QUERY}`,
  headers = {},
  body,
}: RequestOptions = {}): Promise<IncomingMessage> {
  const request = sendRequest({
    host: '127.0.0.1',
    port: publicPort,
    method,
    path,
    headers: {host, ...headers},
    agent: false,
  });
  request.end(body);
  const [response]: IncomingMessage[] = await once(request, 'response');
  if (!response) {
    throw new Error('No response');
  }
  return response;
}

async function send(
  options: RequestOptions = {},
): Promise<{status?: number; headers: IncomingHttpHeaders; body: string}> {
  const response = await open(options);
  return {status: response.statusCode, headers: response.headers, body: await text(response)};
}

/** A connection of a browser that sends bytes as they are. */
interface RawConnection {
  socket: Socket;
  /** Everything that it received so far. */
  received: () => string;
}

function sendRaw(...lines: string[]): RawConnection {
  const socket = connect({host: '127.0.0.1', port: publicPort});
  sockets.push(socket);
  let received = '';
  socket.setEncoding('latin1').on('data', data => {
    received += data;
  });
  socket.on('error', () => undefined);
  socket.write(lines.join('\r\n'));
  return {socket, received: () => received};
}

function sendUpgrade({
  requestLine = `GET /hmr?${QUERY} HTTP/1.1`,
  hostHeader = host,
  headers = WEBSOCKET_HEADERS,
  head = '',
} = {}): RawConnection {
  return sendRaw(requestLine, `Host: ${hostHeader}`, ...headers, '', head);
}

/** Opens a WebSocket that answers with what it gets. */
async function openWebSocket(): Promise<RawConnection> {
  const connection = sendUpgrade();
  await expect.poll(connection.received).toMatch(/^HTTP\/1\.1 101 .*\r\n\r\n$/s);
  return connection;
}

/** Returns everything that a connection receives until the server closes it. */
async function readAll({socket, received}: RawConnection): Promise<string> {
  if (!socket.closed) {
    await once(socket, 'close');
  }
  return received();
}

describe('HTTP', () => {
  it('forwards a request, and says where it came from', async () => {
    const requests: IncomingMessage[] = [];
    onRequest = (request, response) => {
      requests.push(request);
      response.writeHead(201, {'set-cookie': ['a=1; Secure', 'b=2'], 'x-custom': 'yes'});
      response.end('created');
    };

    const {status, headers, body} = await send({
      path: `/a%20b/?${QUERY}`,
      headers: {
        'cookie': 'session=1',
        'x-forwarded-for': '203.0.113.7',
        'x-forwarded-proto': 'http',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-port': '80',
        'forwarded': 'for=1.2.3.4;proto=http',
      },
    });

    expect({status, body}).toEqual({status: 201, body: 'created'});
    expect(headers).toMatchObject({
      'set-cookie': ['a=1; Secure', 'b=2'],
      'x-custom': 'yes',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
    });
    expect(requests[0]?.url).toBe(`/a%20b/?${QUERY}`);
    expect(requests[0]?.headers).toEqual({
      'host': host,
      'connection': 'close',
      'cookie': 'session=1',
      'x-forwarded-for': '203.0.113.7, 127.0.0.1',
      'x-forwarded-host': host,
      'x-forwarded-port': '443',
      'x-forwarded-proto': 'https',
    });
  });

  it('logs a request without its host, token and query', async () => {
    await send({path: `/a/${previewToken.toUpperCase()}?${QUERY}`});

    await expect.poll(() => logs).toContain('"message":"Request"');
    expect(JSON.parse(logs)).toEqual({
      time: expect.any(String),
      level: 'info',
      message: 'Request',
      listener: 'public',
      kind: 'preview',
      preview: 'web',
      workspaceId: id,
      method: 'GET',
      path: '/a/****',
      status: 200,
      durationMs: expect.any(Number),
    });
  });

  it.each([
    (canonical: string) => canonical.toUpperCase(),
    (canonical: string) => `${canonical}.`,
    (canonical: string) => `${canonical}:443`,
    (canonical: string) => `${canonical}.:443`,
  ])('accepts another way to write the host, %#', async write => {
    let podHost: string | undefined;
    onRequest = (request, response) => {
      podHost = request.headers.host;
      response.end();
    };

    expect((await send({headers: {host: write(host)}})).status).toBe(200);
    expect(podHost).toBe(host);
  });

  it('finds a preview with a hyphen in its name', async () => {
    await sql.query(`UPDATE "Preview" SET port = 65000 WHERE name = 'web'`);
    await sql.query(`UPDATE "Preview" SET port = $1 WHERE name = 'admin-api'`, [podPort]);

    const {body} = await send({headers: {host: `admin-api-${previewToken}.${DOMAIN}`}});

    expect(body).toBe('hello');
  });

  it('drops the headers of each connection, and never its own', async () => {
    let podHeaders: IncomingHttpHeaders = {};
    onRequest = (request, response) => {
      podHeaders = request.headers;
      response.writeHead(200, {
        'connection': 'close, X-Pod, Referrer-Policy, X-Robots-Tag',
        'keep-alive': 'timeout=1000',
        'proxy-authenticate': 'Basic',
        'x-pod': '1',
        'referrer-policy': 'unsafe-url',
        'x-robots-tag': 'all',
      });
      response.end('ok');
    };

    const {headers, body} = await send({
      headers: {
        'connection': 'close, X-Forwarded-Proto, x-forwarded-for, Host, X-Hop',
        'keep-alive': '1',
        'proxy-authorization': 'Basic abc',
        'te': 'trailers',
        'x-hop': '1',
        'x-forwarded-for': '1.2.3.4',
      },
    });

    expect(podHeaders).toEqual({
      'host': host,
      'connection': 'close',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': host,
      'x-forwarded-port': '443',
      'x-forwarded-proto': 'https',
    });
    expect(body).toBe('ok');
    expect(headers).toMatchObject({
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
    });
    for (const name of ['x-pod', 'proxy-authenticate']) {
      expect(headers).not.toHaveProperty(name);
    }
    expect(headers['keep-alive']).not.toBe('timeout=1000');
  });

  it('streams large bodies both ways', async () => {
    onRequest = (request, response) => {
      request.pipe(response);
    };
    const body = Buffer.alloc(8 * 1024 * 1024, 'sofa');

    const response = await open({method: 'POST', body});

    expect(body.equals(await buffer(response))).toBe(true);
  });

  it.each<{[name: string]: string}>([
    {'transfer-encoding': 'chunked'},
    {'transfer-encoding': 'chunked', 'connection': 'transfer-encoding'},
    {'content-length': '37', 'connection': 'content-length'},
  ])('never lets a body become another request, with %j', async headers => {
    const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: pod\r\n\r\n';
    const seen: Array<[string | undefined, string]> = [];
    onRequest = async (request, response) => {
      const {url} = request;
      seen.push([url, await text(request)]);
      response.end();
    };

    const {status} = await send({method: 'DELETE', path: '/', headers, body: smuggled});

    expect(status).toBe(200);
    expect(seen).toEqual([['/', smuggled]]);
  });

  it('answers a HEAD request without a body', async () => {
    onRequest = (_request, response) => {
      response.writeHead(200, {'content-length': 5}).end();
    };

    const {status, headers, body} = await send({method: 'HEAD'});

    expect({status, body}).toEqual({status: 200, body: ''});
    expect(headers['content-length']).toBe('5');
  });

  it('passes on events as they come, and tells the pod when the browser leaves', async () => {
    const podClosed = Promise.withResolvers<void>();
    let stream: ServerResponse | undefined;
    onRequest = (_request, response) => {
      stream = response;
      response.on('close', () => {
        podClosed.resolve();
      });
      response.writeHead(200, {'content-type': 'text/event-stream'}).flushHeaders();
    };

    // Resolves although no event came yet
    const response = await open();
    for (const event of ['data: 1\n\n', 'data: 2\n\n']) {
      stream?.write(event);
      const [chunk]: unknown[] = await once(response, 'data');
      expect(`${chunk}`).toBe(event);
    }
    response.destroy();

    await podClosed.promise;
  });

  it('does not reach the pod for a browser that left', async () => {
    const release = holdPodLookups();
    const onPodRequest = vi.fn<() => void>();
    onRequest = onPodRequest;
    const {socket} = sendRaw('GET / HTTP/1.1', `Host: ${host}`, '', '');
    await expect.poll(podLookups).toBe(1);

    socket.destroy();
    await expect.poll(() => logs).toContain('"kind":"preview"');
    release();
    cluster.before = () => undefined;
    onRequest = (_request, response) => {
      response.end();
    };
    await send();

    expect(onPodRequest).not.toHaveBeenCalled();
  });

  it.each([{'content-length': '100'}, {'transfer-encoding': 'chunked'}])(
    'cuts off an answer that the pod cuts off, with %j',
    async headers => {
      onRequest = (_request, response) => {
        response.writeHead(200, headers);
        response.write('half', () => {
          response.destroy();
        });
      };

      const response = await open();

      expect(response.statusCode).toBe(200);
      await expect(text(response)).rejects.toThrow('aborted');
    },
  );

  it.each<[string, (socket: Duplex) => void]>([
    [
      'closes the connection',
      socket => {
        socket.destroy();
      },
    ],
    [
      'sends garbage',
      socket => {
        socket.end('garbage');
      },
    ],
    [
      'answers with an invalid status',
      socket => {
        socket.end('HTTP/1.1 000 A\r\n\r\n');
      },
    ],
    [
      'answers with an invalid header',
      socket => {
        socket.end('HTTP/1.1 200 A\r\na: \x01\r\n\r\n');
      },
    ],
    [
      'switches protocols',
      socket => {
        socket.write(`${SWITCHING}\r\n`);
      },
    ],
  ])('answers with 502 when the pod %s', async (_name, answer) => {
    onRequest = request => {
      answer(request.socket);
    };

    const {status, headers} = await send({method: 'POST', body: 'a'});

    expect(status).toBe(502);
    expect(headers).toMatchObject({'connection': 'close', 'referrer-policy': 'no-referrer'});
  });

  it('asks for the address again once nothing listens at it', async () => {
    const closed = once(pod, 'close');
    pod.close();
    await closed;

    expect((await send()).status).toBe(502);
    expect((await send()).status).toBe(502);

    expect(podLookups()).toBe(2);
  });

  it('gives up on a pod that does not accept the connection', async () => {
    await startServer({previewLimits: {connectTimeoutMs: 100}});
    // Reserved for documentation, so nothing answers
    cluster.changePod(`ws-${id}`, {podIp: '192.0.2.1'});

    expect((await send()).status).toBe(502);
    expect((await send()).status).toBe(502);

    expect(podLookups()).toBe(2);
  });

  it('refuses a URL that names a host', async () => {
    const onPodRequest = vi.fn<() => void>();
    onRequest = onPodRequest;

    for (const path of [`http://${host}/`, `https://169.254.169.254/?${QUERY}`, '*']) {
      const {status, headers} = await send({path});

      expect(status).toBe(400);
      expect(headers.connection).toBe('close');
    }
    expect(onPodRequest).not.toHaveBeenCalled();
  });

  it('forwards OPTIONS *', async () => {
    let url: string | undefined;
    onRequest = (request, response) => {
      ({url} = request);
      response.end();
    };

    expect((await send({method: 'OPTIONS', path: '*'})).status).toBe(200);
    expect(url).toBe('*');
  });
});

describe('finding the pod', () => {
  it('gives the same answer for every address without a preview', async () => {
    const answers: unknown[] = [];
    const collect = async (hostHeader: string) => {
      const {status, headers, body} = await send({
        path: '/webhook',
        headers: {host: hostHeader},
      });
      answers.push({status, body, headers: {...headers, date: undefined}});
    };
    await collect(DOMAIN);
    await collect(`${DOMAIN.toUpperCase()}.:443`);
    await collect(`web.${DOMAIN}`);
    await collect(`a.${host}`);
    await collect(`web-${'0'.repeat(32)}.${DOMAIN}`);
    await collect(`other-${previewToken}.${DOMAIN}`);
    for (const port of [80, 1023, 2222]) {
      await sql.query(`UPDATE "Preview" SET port = $1 WHERE name = 'web'`, [port]);
      await collect(host);
    }
    await sql.query(`UPDATE "Preview" SET port = 3000 WHERE name = 'web'`);
    await setState('archived');
    await collect(host);

    expect(answers).toEqual(answers.map(() => answers[0]));
    expect(answers[0]).toMatchObject({
      status: 404,
      body: 'Not found\n',
      headers: {
        'cache-control': 'no-store',
        'connection': 'close',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      },
    });
    expect(podLookups()).toBe(0);
  });

  it.each(['queued', 'proposed', 'starting', 'sleeping', 'asleep', 'failed'])(
    'answers with 503 while the workspace is %s',
    async state => {
      await setState(state);

      const {status, headers, body} = await send();

      expect({status, body}).toEqual({status: 503, body: 'This workspace is not running\n'});
      expect(headers).toMatchObject({
        'cache-control': 'no-store',
        'connection': 'close',
        'content-type': 'text/plain; charset=utf-8',
        'referrer-policy': 'no-referrer',
      });
      expect(podLookups()).toBe(0);
    },
  );

  it('answers a browser with a page', async () => {
    await setState('asleep');

    const {status, headers, body} = await send({headers: {accept: 'text/html,*/*;q=0.8'}});

    expect(status).toBe(503);
    expect(headers['content-type']).toBe('text/html; charset=utf-8');
    expect(body).toContain('<p>This workspace is not running</p>');
  });

  it.each<[string, Partial<ClusterPod>]>([
    ['is pending', {phase: 'Pending'}],
    ['is stopping', {deletionTimestamp: new Date()}],
    ['has no address', {podIp: null}],
    ['is of an earlier start', {startVersion: 1}],
    ['is of another workspace', {workspaceId: WORKSPACE.id}],
  ])('answers with 503 when the pod %s, and looks again', async (_name, changes) => {
    addPod(changes);
    expect((await send()).status).toBe(503);

    addPod();
    expect((await send()).status).toBe(200);
  });

  it('answers with 503 when there is no pod, or Kubernetes does not answer', async () => {
    cluster.losePod(`ws-${id}`);
    expect((await send()).status).toBe(503);

    cluster.before = () => {
      throw new Error('No answer');
    };
    expect((await send()).status).toBe(503);
    expect((await readAll(sendUpgrade())).split('\r\n')[0]).toBe(
      'HTTP/1.1 503 Service Unavailable',
    );
  });

  it('answers with 503 when Postgres is unreachable', async () => {
    const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');
    await startServer({database: unreachable});

    const {status, headers} = await send();

    expect(status).toBe(503);
    expect(headers).toMatchObject({'connection': 'close', 'referrer-policy': 'no-referrer'});
    expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 503 /);
    await unreachable.close();
  });

  it('asks Kubernetes once for many requests, until the workspace is revoked or restarts', async () => {
    const release = holdPodLookups();
    const answers = Array.from({length: 5}, () => send());
    await expect.poll(podLookups).toBe(1);
    release();
    expect((await Promise.all(answers)).map(({status}) => status)).toEqual(answers.map(() => 200));
    await send();
    expect(podLookups()).toBe(1);

    publicServer.revokeWorkspace(id);
    await send();
    expect(podLookups()).toBe(2);

    await setState('running', 6);
    addPod({startVersion: 5});
    expect((await send()).status).toBe(200);
    expect(podLookups()).toBe(3);
  });

  it('does not use what it read before the workspace was revoked', async () => {
    const releaseRequest = holdPodLookups();
    const answer = send();
    await expect.poll(podLookups).toBe(1);
    publicServer.revokeWorkspace(id);
    releaseRequest();
    expect((await answer).status).toBe(503);

    const releaseWebSocket = holdPodLookups();
    const webSocket = sendUpgrade();
    await expect.poll(podLookups).toBe(2);
    publicServer.revokeWorkspace(id);
    releaseWebSocket();
    expect(await readAll(webSocket)).toMatch(/^HTTP\/1\.1 503 /);
  });
});

describe('WebSockets', () => {
  it('connects the browser to the pod, with what both sent early', async () => {
    let podHeaders: IncomingHttpHeaders = {};
    let podUrl: string | undefined;
    onUpgrade = (request, socket, head) => {
      podHeaders = request.headers;
      podUrl = request.url;
      socket.write(
        `${SWITCHING}referrer-POLICY: unsafe-url\r\nX-Robots-Tag: all\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\nearly pod;`,
      );
      socket.write(head);
      socket.pipe(socket);
    };

    const {socket, received} = sendUpgrade({
      headers: [
        ...WEBSOCKET_HEADERS,
        'Sec-WebSocket-Protocol: vite-hmr',
        'Origin: https://a.example',
        'Cookie: session=1',
        'Authorization: Bearer abc',
        'X-Forwarded-Proto: http',
        'Proxy-Authorization: Basic abc',
      ],
      head: 'early browser;',
    });
    await expect.poll(received).toContain('early browser;');
    socket.write('later;');
    await expect.poll(received).toContain('later;');

    const [start = '', data] = received().split('\r\n\r\n');
    expect(data).toBe('early pod;early browser;later;');
    const [statusLine, ...lines] = start.split('\r\n');
    expect(statusLine).toBe('HTTP/1.1 101 Switching Protocols');
    expect(lines.toSorted()).toEqual([
      'connection: Upgrade',
      'referrer-policy: no-referrer',
      'sec-websocket-accept: abc',
      'set-cookie: a=1',
      'set-cookie: b=2',
      'upgrade: websocket',
      'x-robots-tag: noindex, nofollow',
    ]);
    expect(podUrl).toBe(`/hmr?${QUERY}`);
    expect(podHeaders).toEqual({
      'host': host,
      'connection': 'Upgrade',
      'upgrade': 'websocket',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
      'sec-websocket-protocol': 'vite-hmr',
      'origin': 'https://a.example',
      'cookie': 'session=1',
      'authorization': 'Bearer abc',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': host,
      'x-forwarded-port': '443',
      'x-forwarded-proto': 'https',
    });
    expect(JSON.parse(logs)).toMatchObject({
      kind: 'preview_ws',
      preview: 'web',
      workspaceId: id,
      path: '/hmr',
      status: 101,
    });
  });

  const [connection = '', upgrade = '', key = '', version = ''] = WEBSOCKET_HEADERS;

  it.each([
    ['another method', {requestLine: 'POST / HTTP/1.1'}],
    ['a URL that names a host', {requestLine: 'GET http://a.example/ HTTP/1.1'}],
    ['HTTP/2', {headers: [connection, 'Upgrade: h2c', key, version]}],
    ['several protocols', {headers: [connection, 'Upgrade: websocket, h2c', key, version]}],
    ['no key', {headers: [connection, upgrade, version]}],
    ['an empty key', {headers: [connection, upgrade, 'Sec-WebSocket-Key:', version]}],
    ['a body', {headers: [...WEBSOCKET_HEADERS, 'Content-Length: 4'], head: 'body'}],
  ])('refuses %s', async (_name, options) => {
    const onPodUpgrade = vi.fn<() => void>();
    onUpgrade = onPodUpgrade;

    const answer = await readAll(sendUpgrade(options));

    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(answer).toContain('\r\nconnection: close\r\n');
    expect(answer).toContain('\r\nreferrer-policy: no-referrer\r\n');
    expect(onPodUpgrade).not.toHaveBeenCalled();
  });

  it.each([
    () => DOMAIN,
    () => 'sofa.example',
    () => `other-${previewToken}.${DOMAIN}`,
    () => `web-${'0'.repeat(32)}.${DOMAIN}`,
  ])('answers with 404 for another host, %#', async hostHeader => {
    expect(await readAll(sendUpgrade({hostHeader: hostHeader()}))).toMatch(
      /^HTTP\/1\.1 404 Not Found\r\n/,
    );
  });

  it('answers with 503 while the workspace does not run', async () => {
    await setState('asleep');

    expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 503 .*is not running\n$/s);
  });

  it('refuses a pod that switches to another protocol', async () => {
    onUpgrade = (_request, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n',
      );
      socket.resume();
    };

    expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 502 /);
    await expect.poll(() => podSockets.size).toBe(0);
  });

  it('passes on why the pod refuses, with the length of its answer', async () => {
    onUpgrade = (_request, socket) => {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\nX-Pod: 1\r\nReferrer-Policy: unsafe-url\r\n\r\n',
      );
      socket.write('5\r\nwrong\r\n7\r\n origin\r\n0\r\n\r\n');
    };

    const [start = '', body] = (await readAll(sendUpgrade())).split('\r\n\r\n');

    expect(body).toBe('wrong origin');
    expect(start.split('\r\n').toSorted()).toEqual([
      'HTTP/1.1 403 Forbidden',
      'connection: close',
      'content-length: 12',
      'referrer-policy: no-referrer',
      'x-pod: 1',
      'x-robots-tag: noindex, nofollow',
    ]);
  });

  it.each([
    ['204 No Content', undefined],
    ['304 Not Modified', undefined],
    ['304 Not Modified', '1234'],
  ])('adds no length to %s, which had %s', async (status, length) => {
    onUpgrade = (_request, socket) => {
      const header = length === undefined ? '' : `Content-Length: ${length}\r\n`;
      socket.end(`HTTP/1.1 ${status}\r\nX-Pod: 1\r\n${header}\r\n`);
    };

    const [start = '', body] = (await readAll(sendUpgrade())).split('\r\n\r\n');

    expect(body).toBe('');
    expect(start.split('\r\n').toSorted()).toEqual([
      `HTTP/1.1 ${status}`,
      'connection: close',
      ...(length === undefined ? [] : [`content-length: ${length}`]),
      'referrer-policy: no-referrer',
      'x-pod: 1',
      'x-robots-tag: noindex, nofollow',
    ]);
  });

  it.each(['204 No Content', '101 Switching Protocols'])(
    'drops the length that the pod gives to %s',
    async status => {
      onUpgrade = (_request, socket) => {
        const upgrade = status.startsWith('101')
          ? 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
          : '';
        socket.end(`HTTP/1.1 ${status}\r\n${upgrade}Content-Length: 0\r\n\r\n`);
      };

      const answer = await readAll(sendUpgrade());

      expect(answer).toContain(`HTTP/1.1 ${status}\r\n`);
      expect(answer).not.toContain('content-length');
    },
  );

  it.each([
    [
      'of the pod',
      'HTTP/1.1 403 Forbidden\r\n\r\nwrong origin',
      /^HTTP\/1\.1 403 .*wrong origin$/s,
    ],
    ['of its own', '', /^HTTP\/1\.1 502 .*this preview\n$/s],
  ])(
    'sends a whole refusal %s to a browser that ended its side',
    async (_name, answer, expected) => {
      publicServer.server.once('connection', (socket: Socket) => {
        // Like a slow network, which has not sent the refusal yet when the browser ends its side
        const write = socket._write.bind(socket);
        vi.spyOn(socket, '_write').mockImplementation((...args) => {
          setTimeout(() => {
            write(...args);
          }, 100);
        });
      });
      const connection = sendUpgrade();
      onUpgrade = (_request, socket) => {
        // The proxy reads the end only after the data, once it refuses
        connection.socket.end('early');
        socket.end(answer);
      };

      expect(await readAll(connection)).toMatch(expected);
    },
  );

  it('cuts a long refusal at 64 KiB', async () => {
    onUpgrade = (_request, socket) => {
      socket.end(`HTTP/1.1 400 Bad Request\r\n\r\n${'a'.repeat(100_000)}`);
    };

    const [start, body] = (await readAll(sendUpgrade())).split('\r\n\r\n');

    expect(start).toContain('\r\ncontent-length: 65536');
    expect(body).toHaveLength(65_536);
  });

  it.each([
    ['cuts off its refusal', 'HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\nhalf'],
    ['answers with an unknown status', 'HTTP/1.1 799 A\r\n\r\n'],
    ['closes the connection', ''],
  ])('answers with 502 when the pod %s', async (_name, answer) => {
    onUpgrade = (_request, socket) => {
      socket.end(answer);
    };

    expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
  });

  it.each([{maxWebSocketsPerWorkspace: 2}, {maxWebSockets: 2}])(
    'limits how many are open, with %j',
    async previewLimits => {
      await startServer({previewLimits});
      const first = await openWebSocket();
      await openWebSocket();

      expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 503 /);

      first.socket.destroy();
      await expect.poll(() => podSockets.size).toBe(1);
      await openWebSocket();
    },
  );

  it('gives up on a handshake that takes too long', async () => {
    await startServer({previewLimits: {handshakeTimeoutMs: 200}});
    onUpgrade = (_request, socket) => {
      socket.resume();
    };

    expect(await readAll(sendUpgrade())).toMatch(/^HTTP\/1\.1 502 /);
    await expect.poll(() => podSockets.size).toBe(0);
  });

  it.each<[string, (socket: Socket) => void]>([
    [
      'disconnects',
      socket => {
        socket.resetAndDestroy();
      },
    ],
    [
      'says that it ends',
      socket => {
        socket.end();
      },
    ],
  ])('ends the handshake when the browser %s', async (_name, leave) => {
    onUpgrade = (_request, socket) => {
      socket.resume();
    };
    const {socket} = sendUpgrade();
    await expect.poll(() => podSockets.size).toBe(1);

    leave(socket);

    await expect.poll(() => podSockets.size).toBe(0);
  });

  it('passes on what the pod says last', async () => {
    const last = 'z'.repeat(1_000_000);
    onUpgrade = (_request, socket) => {
      socket.write(`${SWITCHING}\r\n`);
      socket.end(last);
    };

    expect((await readAll(sendUpgrade())).split('\r\n\r\n')[1]).toHaveLength(last.length);
  });

  it('does not wait for long for the other side to end', async () => {
    await startServer({previewLimits: {halfCloseTimeoutMs: 100}});
    onUpgrade = (_request, socket) => {
      // Reads, but never ends its own side
      socket.write(`${SWITCHING}\r\n`);
      socket.resume();
    };
    const connection = await openWebSocket();

    connection.socket.end();

    await readAll(connection);
  });

  it('closes those of a workspace that fails, sleeps or is removed', async () => {
    const manager = createTestManager(database, cluster, {
      onWorkspaceRevoked: workspaceId => {
        publicServer.revokeWorkspace(workspaceId);
      },
    });
    const failing = await openWebSocket();
    await markWorkspaceFailed(database, {id, version: 3, state: 'running'}, 'Out of memory', {
      ...NO_LISTENERS,
      onWorkspaceFailed({workspaceId}) {
        publicServer.revokeWorkspace(workspaceId);
      },
    });
    await readAll(failing);
    await expect.poll(() => podSockets.size).toBe(0);
    expect((await send()).status).toBe(503);

    await setState('running');
    const sleeping = await openWebSocket();
    await manager.sleep('taxes');
    await readAll(sleeping);
    await expect.poll(() => podSockets.size).toBe(0);
    expect((await send()).status).toBe(503);

    addPod();
    await setState('running');
    const removed = await openWebSocket();
    await manager.remove('taxes');
    await readAll(removed);
    await expect.poll(() => podSockets.size).toBe(0);
    expect((await send()).status).toBe(404);
    await manager.stop();
  });

  it('keeps those of other workspaces', async () => {
    const {socket, received} = await openWebSocket();

    publicServer.revokeWorkspace(WORKSPACE.id);
    socket.write('still here');

    await expect.poll(received).toContain('still here');
  });
});

describe('other hosts', () => {
  it('go to the app', async () => {
    for (const hostHeader of ['sofa.example', `${DOMAIN}.evil.example`, `not${DOMAIN}`]) {
      const {body} = await send({path: '/webhook', headers: {host: hostHeader}});

      expect(body).toBe('webhook');
    }
  });

  it('are all hosts without a preview domain', async () => {
    await startServer({previewDomain: undefined});

    for (const hostHeader of [host, DOMAIN, 'sofa.example']) {
      const {body} = await send({path: '/webhook', headers: {host: hostHeader}});
      expect(body).toBe('webhook');
      expect(await readAll(sendUpgrade({hostHeader}))).toMatch(/^HTTP\/1\.1 404 /);
    }
    expect(await readAll(sendUpgrade({headers: ['Connection: Upgrade', 'Upgrade: h2c']}))).toMatch(
      /^HTTP\/1\.1 404 /,
    );
  });
});

describe('with a host for webhooks under the domain of previews', () => {
  const webhookHost = `sofa.${DOMAIN}`;

  beforeEach(() => startServer({webhookHost}));

  it('gives its requests to the app, whatever the case, port and dot of the host', async () => {
    for (const hostHeader of [webhookHost, webhookHost.toUpperCase(), `${webhookHost}.:443`]) {
      const {body} = await send({method: 'POST', path: '/webhook', headers: {host: hostHeader}});
      expect(body).toBe('webhook');
    }
  });

  it('still shows previews', async () => {
    expect((await send()).body).toBe('hello');
    await openWebSocket();
  });

  it('refuses all other hosts like a preview that is missing', async () => {
    for (const hostHeader of [
      DOMAIN,
      `web.${DOMAIN}`,
      `a.${webhookHost}`,
      `web-${'0'.repeat(32)}.${DOMAIN}`,
      'sofa.example',
      'localhost',
    ]) {
      logs = '';
      const {status, headers, body} = await send({path: '/webhook', headers: {host: hostHeader}});

      expect({status, body}).toEqual({status: 404, body: 'Not found\n'});
      expect(headers).toMatchObject({
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      });
      await expect.poll(() => logs).toContain('"kind":"preview"');
      expect(JSON.parse(logs)).toMatchObject({message: 'Request', path: '/webhook', status: 404});
    }
  });

  it('refuses a WebSocket on its host', async () => {
    const answer = await readAll(sendUpgrade({hostHeader: webhookHost}));

    expect(answer).toMatch(/^HTTP\/1\.1 404 .*\r\nreferrer-policy: no-referrer\r\n/s);
    expect(answer.toLowerCase()).toContain('\r\nconnection: close\r\n');
    expect(logs).toContain('"kind":"preview_ws"');
  });
});

describe('close', () => {
  it('ends WebSockets at once, lets requests finish, then ends streams', async () => {
    await startServer({drainTimeoutMs: 500});
    const events: string[] = [];
    const webSocket = await openWebSocket();
    webSocket.socket.on('close', () => {
      events.push('websocket');
    });
    onRequest = ({url}, response) => {
      response.write('start;');
      if (url === '/quick') {
        setTimeout(() => {
          response.end('end');
        }, 100);
      }
    };
    const quick = await open({path: '/quick'});
    const stream = await open({path: '/stream'});
    const quickText = text(quick).then(body => {
      events.push('quick');
      return body;
    });
    const streamEnd = text(stream).catch((error: Error) => {
      events.push('stream');
      return error.message;
    });

    await publicServer.close();

    expect(await quickText).toBe('start;end');
    expect(await streamEnd).toBe('aborted');
    expect(events).toEqual(['websocket', 'quick', 'stream']);
  });

  it('ends a handshake', async () => {
    await startServer({drainTimeoutMs: 60_000});
    onUpgrade = (_request, socket) => {
      socket.resume();
    };
    const connection = sendUpgrade();
    await expect.poll(() => podSockets.size).toBe(1);

    await publicServer.close();

    expect(await readAll(connection)).toBe('');
    await expect.poll(() => podSockets.size).toBe(0);
  });

  it('refuses a WebSocket that a connection asks for meanwhile', async () => {
    await startServer({drainTimeoutMs: 60_000});
    const connected = once(publicServer.server, 'connection');
    const connection = sendRaw('GET / HTTP/1.1', `Host: ${host}`, '');
    const [serverSocket]: Socket[] = await connected;
    await expect.poll(() => serverSocket?.bytesRead).toBeGreaterThan(0);

    const closed = publicServer.close();
    connection.socket.write([...WEBSOCKET_HEADERS, '', ''].join('\r\n'));

    expect(await readAll(connection)).toMatch(/^HTTP\/1\.1 503 /);
    await closed;
  });
});
