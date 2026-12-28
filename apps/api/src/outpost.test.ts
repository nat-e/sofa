import {once} from 'node:events';
import {createServer, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {getRequestListener} from '@hono/node-server';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {
  createCredential,
  FakeMetorial,
  type MetorialRequest,
  type RpcMessage,
  sendJson,
} from '../test/fake-metorial.ts';
import {createOutpost, type Outpost, selectToolsUrl, ToolsRefusalError} from './outpost.ts';
import {type PrivateToolDefinition, PrivateToolRegistry} from './private-tools.ts';
import {hashToken} from './token.ts';
import type {AuthenticatedWorkspace} from './workspace-store.ts';

const READ = 'https://api.metorial.com/connect/magic/read';
const WRITE = 'https://api.metorial.com/connect/magic/write';
const DESK = 'https://api.metorial.com/connect/magic/desk';
const LIST: RpcMessage = {jsonrpc: '2.0', id: 1, method: 'tools/list'};
const CALL: RpcMessage = {
  jsonrpc: '2.0',
  id: 7,
  method: 'tools/call',
  params: {name: 'github_search', arguments: {q: 'x'}},
};
const PING = {jsonrpc: '2.0', method: 'notifications/progress', params: {progress: 1}};

let metorial: FakeMetorial;
let outpost: Outpost;
let workspace: AuthenticatedWorkspace;
let registry: PrivateToolRegistry;
let logs: string[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  metorial = await FakeMetorial.start();
  registry = new PrivateToolRegistry();
  outpost = create();
  workspace = createWorkspace('a');
});

afterEach(async () => {
  await outpost.close();
  metorial.close();
  vi.restoreAllMocks();
});

function create(env: NodeJS.ProcessEnv = {}): Outpost {
  const created = createOutpost({...metorial.env, ...env}, registry);
  if (!created) {
    throw new Error('There is no Outpost');
  }
  return created;
}

function createWorkspace(id: string, path = '/connect/magic/life'): AuthenticatedWorkspace {
  return {
    id,
    version: 1,
    kind: 'task',
    state: 'running',
    tokenHash: hashToken(`workspace-token-${id}`),
    workspaceName: 'fix',
    userId: null,
    projectId: 'p',
    projectName: 'life',
    readToolsUrl: null,
    writeToolsUrl: `${metorial.origin}${path}`,
    deskToolsUrl: null,
    repos: [],
  };
}

/** Starts the Outpost, and waits until it is registered. */
async function start(target = outpost): Promise<void> {
  target.start();
  await vi.waitFor(() => {
    expect(logs.join('')).toContain('Outpost registered');
  });
}

interface SendOptions {
  method?: string;
  from?: AuthenticatedWorkspace;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** Sends a message to the Outpost, as the pod of a workspace. */
function send(
  message: unknown,
  {method = 'POST', from = workspace, headers = {}, signal}: SendOptions = {},
): Promise<Response> {
  const request = new Request('http://sofa-api/internal/mcp', {
    method,
    headers: {
      'authorization': `Bearer workspace-token-${from.id}`,
      'accept': 'application/json, text/event-stream',
      ...headers,
    },
    ...(method === 'POST' ? {body: JSON.stringify(message)} : {}),
    signal,
  });
  return outpost.handleRequest(from, request);
}

/** Returns the code of the refusal of a request, or its status if it was not refused. */
async function refusalOf(answer: Promise<Response>): Promise<string | number> {
  try {
    return (await answer).status;
  } catch (error) {
    if (error instanceof ToolsRefusalError) {
      return error.code;
    }
    throw error;
  }
}

function startEvents(response: ServerResponse): void {
  response.writeHead(200, {'content-type': 'text/event-stream'});
  response.flushHeaders();
}

function event(message: unknown): string {
  return `data: ${JSON.stringify(message)}\n\n`;
}

/** Returns a reader of the text of a stream. */
function readText(response: Response): () => Promise<string | null> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  return async () => (await reader?.read())?.value ?? null;
}

describe('the settings', () => {
  it('have no Outpost without any', () => {
    expect(createOutpost({}, registry)).toBeNull();
    expect(createOutpost({METORIAL_MCP_TOKENS: '', METORIAL_MCP_TOKEN: ''}, registry)).toBeNull();
  });

  const credential = createCredential();
  it.each<[string, NodeJS.ProcessEnv]>([
    ['a credential alone', {METORIAL_OUTPOST_CREDENTIAL: credential}],
    ['a token alone', {METORIAL_MCP_TOKEN: 'secret-token'}],
    ['tokens alone', {METORIAL_MCP_TOKENS: '{"life":"secret-token"}'}],
    ...[
      'secret-token',
      '["secret-token"]',
      '"secret-token"',
      'null',
      '{}',
      '{"":"secret-token"}',
      '{" ":"secret-token"}',
      '{"life":""}',
      '{"life":1}',
      '{"life":"secret token"}',
      '{"life":"secret-token\\n"}',
    ].map((tokens): [string, NodeJS.ProcessEnv] => [
      `the tokens ${tokens}`,
      {METORIAL_OUTPOST_CREDENTIAL: credential, METORIAL_MCP_TOKENS: tokens},
    ]),
    [
      'a token with a space',
      {METORIAL_OUTPOST_CREDENTIAL: credential, METORIAL_MCP_TOKEN: 'secret token'},
    ],
    [
      'a credential with a line break',
      {METORIAL_OUTPOST_CREDENTIAL: `${credential}\n`, METORIAL_MCP_TOKEN: 'secret-token'},
    ],
    [
      'something else than a credential',
      {METORIAL_OUTPOST_CREDENTIAL: 'secret-token', METORIAL_MCP_TOKEN: 'secret-token'},
    ],
    [
      'a credential for a server without TLS',
      {
        METORIAL_OUTPOST_CREDENTIAL: createCredential('http://secret-token.example'),
        METORIAL_MCP_TOKEN: 'secret-token',
      },
    ],
    ...[
      'http://metorial.example/secret-token',
      'ftp://127.0.0.1/secret-token',
      'https://u:secret-token@x',
      'secret-token',
    ].map((url): [string, NodeJS.ProcessEnv] => [
      `the upstream ${url}`,
      {
        METORIAL_OUTPOST_CREDENTIAL: credential,
        METORIAL_MCP_TOKEN: 'secret-token',
        SOFA_METORIAL_UPSTREAM_URL: url,
      },
    ]),
  ])('refuse %s, without showing it', (_name, env) => {
    let message = '';
    try {
      createOutpost(env, registry);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/METORIAL_/);
    expect(message).not.toMatch(/secret[- ]token/);
    expect(message).not.toContain(credential);
  });

  it.each([
    'http://127.0.0.1:1',
    'http://localhost:1',
    'http://[::1]:1',
    'https://metorial.example',
  ])('accept the upstream %s', url => {
    expect(() => create({SOFA_METORIAL_UPSTREAM_URL: url})).not.toThrow();
  });
});

it.each([
  [null, null, null, [null, null, null, null]],
  [READ, null, null, [READ, READ, READ, READ]],
  [null, WRITE, null, [null, WRITE, WRITE, WRITE]],
  [READ, WRITE, null, [READ, WRITE, WRITE, WRITE]],
  [null, null, DESK, [null, null, null, DESK]],
  [READ, null, DESK, [READ, READ, READ, DESK]],
  [null, WRITE, DESK, [null, WRITE, WRITE, DESK]],
  [READ, WRITE, DESK, [READ, WRITE, WRITE, DESK]],
])('selects the endpoint of each kind from %s, %s and %s', (read, write, desk, expected) => {
  const urls = {readToolsUrl: read, writeToolsUrl: write, deskToolsUrl: desk};
  const kinds = ['triage', 'task', 'job', 'desk'] as const;
  expect(kinds.map(kind => selectToolsUrl(urls, kind))).toEqual(expected);
});

describe('the registration', () => {
  it('goes on until Metorial answers, and logs no secret', async () => {
    metorial.isDown = true;
    outpost.start();
    await vi.waitFor(() => {
      expect(logs.join('')).toContain('Outpost not registered');
    });
    expect(await refusalOf(send(LIST))).toBe('TOOLS_UNAVAILABLE');

    metorial.isDown = false;
    await vi.waitFor(() => {
      expect(logs.join('')).toContain('Outpost registered');
    }, 5_000);

    expect(await refusalOf(send(LIST))).toBe(200);
    expect(logs.join('')).not.toContain('secret-of-metorial');
    await vi.waitFor(() => {
      expect(metorial.protocolPaths).toContain('/outpost/manifest/otp_test');
    });
  });

  it('gives no tools when Metorial does not allow it', async () => {
    metorial.isGranted = false;
    outpost.start();
    await vi.waitFor(() => {
      expect(logs.join('')).toContain('does not allow this Outpost');
    });

    expect(await refusalOf(send(LIST))).toBe('TOOLS_UNAVAILABLE');
  });

  it('uses the server of the credential by default', async () => {
    const other = createOutpost(
      {
        METORIAL_OUTPOST_CREDENTIAL: createCredential(metorial.origin),
        METORIAL_MCP_TOKEN: 'metorial_sk_default',
      },
      registry,
    );
    other?.start();
    await vi.waitFor(() => {
      expect(metorial.protocolPaths).toContain('/outpost/register');
    });
    await other?.close();
  });
});

describe('the endpoint', () => {
  beforeEach(() => start());

  it.each([
    'https://user@HOST/connect/magic/life',
    'https://other.example/connect/magic/life',
    'http://127.0.0.1:1/connect/magic/life',
    'ORIGIN/connect/magic/life#x',
    'ORIGIN/connect/magic/life#',
    'ORIGIN/connect/magic/../magic/life',
    'ORIGIN/connect/magic/./life',
    'ORIGIN/connect/magic/life/..',
    'ORIGIN/connect/magic/%2e%2e/life',
    'ORIGIN/connect/magic/a%2Flife',
    'ORIGIN/connect/magic/a%5Clife',
    'ORIGIN/connect\\magic/life',
    ' ORIGIN/connect/magic/life',
    'ORIGIN/connect/ma\tgic/life',
    'ORIGIN/connect/magic/life\n',
    'ORIGIN/connect/magic//life',
    'ORIGIN/connect/magic',
    'ORIGIN/connect/magic/',
    'ORIGIN/connect/mcp',
    'ORIGIN/connect/other/life',
    'ORIGIN/oauth/token',
    'not a url',
  ])('is never %j', async url => {
    const writeToolsUrl = url
      .replace('ORIGIN', metorial.origin)
      .replace('HOST', new URL(metorial.origin).host);

    const answer = send(LIST, {from: {...workspace, writeToolsUrl}});

    expect(await refusalOf(answer)).toBe('INVALID_TOOLS_URL');
    expect(metorial.requests).toEqual([]);
  });

  it.each([
    '/connect/magic/life',
    '/connect/magic/life/sub?key=1',
    '/connect/mcp/x',
    '/connect/portal/x/y',
    '/connect/plugin/x',
  ])('can be %s', async path => {
    expect(await refusalOf(send(LIST, {from: createWorkspace('a', path)}))).toBe(200);
    expect(metorial.requests[0]?.url).toBe(path);
  });

  it('is missing without a URL', async () => {
    const from = {...workspace, writeToolsUrl: null};
    expect(await refusalOf(send(LIST, {from}))).toBe('TOOLS_NOT_CONFIGURED');
  });

  it('never gives a triage the tools that write', async () => {
    expect(await refusalOf(send(LIST, {from: {...workspace, kind: 'triage'}}))).toBe(
      'TOOLS_NOT_CONFIGURED',
    );
  });
});

it('sends each endpoint its own token, or else the default one', async () => {
  await outpost.close();
  outpost = create({METORIAL_MCP_TOKENS: '{"life":"metorial_mmcp_life"}'});
  await start();

  await send(LIST);
  await send(LIST, {from: createWorkspace('b', '/connect/magic/other')});
  await send(LIST, {from: createWorkspace('c', '/connect/mcp/life')});

  expect(metorial.requests.map(({headers}) => headers.authorization)).toEqual([
    'Bearer metorial_mmcp_life',
    'Bearer metorial_sk_default',
    'Bearer metorial_sk_default',
  ]);
});

it('sends nothing to an endpoint without a token', async () => {
  await outpost.close();
  outpost = create({METORIAL_MCP_TOKENS: '{"life":"metorial_mmcp_life"}', METORIAL_MCP_TOKEN: ''});
  await start();

  const other = createWorkspace('b', '/connect/magic/other');
  expect(await refusalOf(send(LIST, {from: other}))).toBe('METORIAL_NOT_CONFIGURED');
  expect(metorial.requests).toEqual([]);
});

describe('a request', () => {
  beforeEach(() => start());

  it('reaches Metorial signed, without the token or the headers of Sofa', async () => {
    const answer = await send(CALL, {
      headers: {'x-sofa-secret': '1', 'cookie': 'a=b', 'mcp-protocol-version': '2025-06-18'},
    });

    expect(await answer.json()).toMatchObject({id: 7, result: {content: [{type: 'text'}]}});
    const [request] = metorial.requests;
    expect(request?.message).toEqual(CALL);
    expect(request?.headers).toMatchObject({
      'authorization': 'Bearer metorial_sk_default',
      'mcp-protocol-version': '2025-06-18',
      'metorial-outpost-id': 'otp_test',
      'metorial-outpost-instance-token': 'instance-token',
      'metorial-outpost-signature': expect.any(String),
    });
    const sent = JSON.stringify(metorial.requests);
    expect(sent).not.toContain('workspace-token');
    expect(sent).not.toContain('x-sofa');
    expect(sent).not.toContain('a=b');
  });

  it('never carries the token of a workspace, even if it is configured', async () => {
    await outpost.close();
    logs.length = 0;
    outpost = create({METORIAL_MCP_TOKEN: 'workspace-token-a'});
    await start();

    const reply = await (await send(LIST)).json();

    expect(reply).toMatchObject({id: 1, error: {data: {reason: 'unreachable'}}});
    expect(await refusalOf(send(null, {method: 'GET'}))).toBe('TOOLS_UPSTREAM_ERROR');
    expect(metorial.requests).toEqual([]);
    expect(logs.join('')).not.toContain('workspace-token-a');
  });

  it('does not follow Metorial to another server', async () => {
    const other = await FakeMetorial.start();
    onTestFinished(() => {
      other.close();
    });
    metorial.handler = (_request, response) => {
      response.writeHead(307, {location: `${other.origin}/connect/magic/life`}).end();
    };

    expect(await (await send(CALL)).json()).toMatchObject({error: expect.anything()});
    expect(await refusalOf(send(null, {method: 'GET'}))).toBe('TOOLS_UPSTREAM_ERROR');
    expect(await refusalOf(send(null, {method: 'DELETE'}))).toBe('TOOLS_UPSTREAM_ERROR');
    expect(other.requests).toEqual([]);
  });

  it.each([
    ['a batch', [CALL]],
    ['another version', {...CALL, jsonrpc: '1.0'}],
    ['no message', 'text'],
  ])('is refused with %s, which no private tool would see', async (_name, body) => {
    expect(await refusalOf(send(body))).toBe('VALIDATION_ERROR');
    expect(metorial.requests).toEqual([]);
  });

  it.each([
    [401, 'a notification', PING],
    [403, 'a notification', PING],
    [500, 'a notification', PING],
    [500, 'a reply', {jsonrpc: '2.0', id: 1, result: {}}],
  ])('is refused when Metorial answers HTTP %i to %s', async (status, _name, message) => {
    metorial.handler = (_request, response) => {
      response.writeHead(status).end('secret');
    };
    expect(await refusalOf(send(message))).toBe('TOOLS_UPSTREAM_ERROR');
  });

  it('gets HTTP 202 for a notification', async () => {
    expect(await refusalOf(send(PING))).toBe(202);
  });

  it('gets only the headers of MCP back', async () => {
    metorial.handler = ({message}, response) => {
      const headers = {'metorial-connection-token': 'secret', 'mcp-session-id': 's'};
      sendJson(response, {jsonrpc: '2.0', id: message?.id, result: {}}, headers);
    };

    const {headers} = await send(LIST);

    expect(Object.fromEntries(headers)).toEqual({
      'content-type': 'application/json',
      'mcp-session-id': 's',
    });
  });

  it.each([401, 403, 500])('hides that Metorial answered HTTP %i to a stream', async status => {
    metorial.handler = (_request, response) => {
      response.writeHead(status).end('secret');
    };
    expect(await refusalOf(send(null, {method: 'GET'}))).toBe('TOOLS_UPSTREAM_ERROR');
  });

  it('gets the status of an endpoint without a stream', async () => {
    metorial.handler = (_request, response) => {
      response.writeHead(405).end();
    };
    expect(await refusalOf(send(null, {method: 'GET'}))).toBe(405);
  });
});

describe('an MCP session', () => {
  const inSession = {'mcp-session-id': 'session-1'};

  beforeEach(async () => {
    await start();
    const answer = await send({jsonrpc: '2.0', id: 1, method: 'initialize'});
    expect(answer.headers.get('mcp-session-id')).toBe('session-1');
    metorial.requests.length = 0;
  });

  it.each(['GET', 'POST', 'DELETE'])('is refused to others with %s', async method => {
    const sameWorkspace = createWorkspace('a', '/connect/magic/other');
    for (const from of [createWorkspace('b'), sameWorkspace]) {
      const answer = send(LIST, {method, from, headers: inSession});
      expect(await refusalOf(answer)).toBe('FORBIDDEN');
    }
    expect(metorial.requests).toEqual([]);
    expect(await refusalOf(send(LIST, {headers: inSession}))).toBe(200);
  });

  it.each([
    ['its end', () => send(null, {method: 'DELETE', headers: inSession})],
    ['a revocation', () => outpost.revokeWorkspace('a')],
  ])('is forgotten after %s', async (_name, end) => {
    await end();
    const answer = send(LIST, {from: createWorkspace('b'), headers: inSession});
    expect(await refusalOf(answer)).toBe(200);
  });

  it('has ended once Metorial does not know it', async () => {
    metorial.handler = (_request, response) => {
      response.writeHead(404, {'content-type': 'application/json'}).end('{}');
    };
    expect(await refusalOf(send(LIST, {headers: inSession}))).toBe('NOT_FOUND');
  });
});

describe('a stream', () => {
  /** The answers of Metorial that are still open. */
  let open: ServerResponse[];
  let closed: number;

  beforeEach(async () => {
    open = [];
    closed = 0;
    metorial.handler = (_request, response) => {
      startEvents(response);
      open.push(response);
      response.on('close', () => {
        closed++;
      });
    };
    await start();
  });

  it('passes on each event of a GET as it comes', async () => {
    const answer = await send(null, {method: 'GET'});
    const read = readText(answer);

    for (const progress of [1, 2]) {
      const message = {...PING, params: {progress}};
      open[0]?.write(event(message));
      expect(await read()).toBe(event(message));
    }
    open[0]?.end();
    expect(await read()).toBeNull();
  });

  it('passes on the events of a POST before the reply', async () => {
    const pending = send(CALL);
    await vi.waitFor(() => {
      expect(open).toHaveLength(1);
    });
    open[0]?.write(event(PING));
    const answer = await pending;
    expect(answer.headers.get('content-type')).toBe('text/event-stream');
    const read = readText(answer);
    expect(await read()).toBe(event(PING));

    // A request of Metorial can have the same ID as that of the client
    const question = {jsonrpc: '2.0', id: 7, method: 'elicitation/create'};
    open[0]?.write(event(question));
    expect(await read()).toBe(event(question));

    const reply = {jsonrpc: '2.0', id: 7, result: {content: []}};
    open[0]?.write(event(reply));
    expect(await read()).toBe(event(reply));
    expect(await read()).toBeNull();
    await vi.waitFor(() => {
      expect(closed).toBe(1);
    });
  });

  it('is plain JSON for a POST with only a reply', async () => {
    const pending = send(CALL);
    await vi.waitFor(() => {
      expect(open).toHaveLength(1);
    });
    const reply = {jsonrpc: '2.0', id: 7, result: {content: []}};
    open[0]?.write(event(reply));

    const answer = await pending;
    expect(answer.headers.get('content-type')).toBe('application/json');
    expect(await answer.json()).toEqual(reply);
  });

  it('tells the client when no reply came', async () => {
    const pending = send(CALL);
    await vi.waitFor(() => {
      expect(open).toHaveLength(1);
    });
    open[0]?.end(event(PING));

    const answer = await (await pending).text();
    expect(answer).toContain(event(PING));
    expect(answer).toContain('no_terminal_reply');
  });

  describe.each<[string, () => unknown]>([
    ['the workspace is revoked', () => outpost.revokeWorkspace('a')],
    ['the Outpost closes', () => outpost.close()],
  ])('when %s', (_name, end) => {
    it.each(['GET', 'POST'])('ends at once for a %s, also at Metorial', async method => {
      const pending = send(CALL, {method});
      await vi.waitFor(() => {
        expect(open).toHaveLength(1);
      });
      open[0]?.write(event(PING));
      const read = readText(await pending);
      expect(await read()).toBe(event(PING));

      const ended = read();
      await end();

      expect(await ended).toBeNull();
      await vi.waitFor(() => {
        expect(closed).toBe(1);
      });
    });

    it('refuses a POST without an answer yet', async () => {
      const refusal = refusalOf(send(CALL));
      await vi.waitFor(() => {
        expect(open).toHaveLength(1);
      });

      await end();

      expect(await refusal).toBe('TOOLS_UNAVAILABLE');
    });
  });

  it('stays open for one workspace when another is revoked', async () => {
    const read = readText(await send(null, {method: 'GET'}));
    outpost.revokeWorkspace('b');
    open[0]?.write(event(PING));
    expect(await read()).toBe(event(PING));
  });

  it('ends at Metorial when the pod leaves, without an error in the log', async () => {
    const left = new AbortController();
    await send(null, {method: 'GET', signal: left.signal});

    left.abort();

    await vi.waitFor(() => {
      expect(closed).toBe(1);
    });
    expect(logs.join('')).not.toContain('"level":"error"');
  });

  it('reaches the pod over HTTP before its first event', async () => {
    const server = createServer(
      getRequestListener(request => outpost.handleRequest(workspace, request)),
    );
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const answer = await fetch(originOf(server));

    expect(answer.status).toBe(200);
    const read = readText(answer);
    open[0]?.write(event(PING));
    expect(await read()).toBe(event(PING));
  });
});

it('refuses requests once it closed', async () => {
  await start();
  await outpost.close();

  expect(outpost.isClosed).toBe(true);
  expect(await refusalOf(send(LIST))).toBe('TOOLS_UNAVAILABLE');
});

describe('a call of a private tool that was not listed yet', () => {
  const listed = 'sofa_workspaces_workspace_list';
  const call = {...CALL, params: {name: listed}};
  const execute = vi.fn<PrivateToolDefinition['execute']>();
  let isListClosed: boolean;

  /** Makes Metorial begin a stream for `tools/list`, which it never ends itself. */
  function streamList(write: (request: MetorialRequest, response: ServerResponse) => void): void {
    metorial.handler = (request, response) => {
      response.on('close', () => {
        isListClosed = true;
      });
      startEvents(response);
      write(request, response);
    };
  }

  beforeEach(async () => {
    isListClosed = false;
    execute.mockReset().mockResolvedValue({content: []});
    registry = new PrivateToolRegistry({listMs: 200});
    registry.register({name: 'workspace_list', providerSlug: 'sofa-workspaces', execute});
    await outpost.close();
    logs.length = 0;
    outpost = create();
    await start();
  });

  it('gets no events of the list, whose stream ends before the tool runs', async () => {
    streamList(({message}, response) => {
      response.write(event(PING));
      const result = {tools: [{name: listed}]};
      response.write(event({jsonrpc: '2.0', id: message?.id, result}));
    });
    execute.mockImplementation(async () => {
      await vi.waitFor(() => {
        expect(isListClosed).toBe(true);
      });
      return {content: []};
    });

    const answer = await send(call);

    expect(answer.headers.get('content-type')).toBe('application/json');
    expect(await answer.json()).toEqual({jsonrpc: '2.0', id: 7, result: {content: []}});
  });

  it('ends the request for the list when it takes too long', async () => {
    streamList((_request, response) => {
      response.write(event(PING));
    });

    // Its body is not read yet, which would end all requests of the call
    const answer = await send(call);
    await vi.waitFor(() => {
      expect(isListClosed).toBe(true);
    });

    expect(await answer.json()).toMatchObject({id: 7, result: {isError: true}});
    expect(metorial.requestsOf('tools/call')).toEqual([]);
  });

  it('tells the client that its session has ended', async () => {
    metorial.handler = (_request, response) => {
      response.writeHead(404).end();
    };

    const answer = send(call, {headers: {'mcp-session-id': 'session-1'}});

    expect(await refusalOf(answer)).toBe('NOT_FOUND');
    expect(metorial.requestsOf('tools/list')).toHaveLength(1);
    expect(metorial.requestsOf('tools/call')).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

it('lets a private tool answer its call, and knows who called', async () => {
  const execute = vi.fn(async () => ({content: [{type: 'text' as const, text: 'one'}]}));
  registry.register({name: 'workspace_list', providerSlug: 'sofa-workspaces', execute});
  metorial.toolPages = [['github_search', 'sofa_workspaces_workspace_list']];
  await start();

  const call = {...CALL, params: {name: 'sofa_workspaces_workspace_list', arguments: {a: 1}}};
  const reply = await (await send(call)).json();

  expect(reply).toEqual({
    jsonrpc: '2.0',
    id: 7,
    result: {content: [{type: 'text', text: 'one'}]},
  });
  expect(execute).toHaveBeenCalledWith(
    {a: 1},
    expect.objectContaining({
      workspaceId: 'a',
      workspaceName: 'fix',
      userId: null,
      projectId: 'p',
      projectName: 'life',
      kind: 'task',
    }),
  );
  expect(metorial.requestsOf('tools/list')).toHaveLength(1);
  expect(metorial.requestsOf('tools/call')).toEqual([]);
});

function originOf(server: Server): string {
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
