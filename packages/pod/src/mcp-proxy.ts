import {once} from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
  request as sendHttp,
} from 'node:http';
import {request as sendHttps} from 'node:https';
import {pipeline} from 'node:stream/promises';

const MCP_PATH = '/mcp';
const METHODS = ['GET', 'POST', 'DELETE'];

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

/** The MCP server that Pi connects to. */
export interface McpProxy {
  /** The URL for Pi, which has no secret. */
  url: string;
  /** Ends all requests at once, streams included. */
  close(): Promise<void>;
}

/**
 * Starts a server that only this pod can reach, and that forwards MCP requests to the control plane with
 * the workspace's `token`. Pi and what it runs thus use the project's Metorial without knowing the token.
 */
export async function startMcpProxy(apiUrl: string, token: string): Promise<McpProxy> {
  const target = `${apiUrl}/internal/mcp`;
  // A stream can be silent for as long as it wants, but not a request before its headers
  const server = createServer({requestTimeout: 0, headersTimeout: 15_000}, (request, response) => {
    void forward(request, response, target, token);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The MCP server has no port');
  }

  return {
    url: `http://127.0.0.1:${address.port}${MCP_PATH}`,
    async close() {
      if (!server.listening) {
        return;
      }
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** Answers a request with what `target` answers. Never rejects. */
async function forward(
  request: IncomingMessage,
  response: ServerResponse,
  target: string,
  token: string,
): Promise<void> {
  const {method = '', url = ''} = request;
  if (url.split('?')[0] !== MCP_PATH) {
    refuse(request, response, 404);
    return;
  }
  if (!METHODS.includes(method)) {
    refuse(request, response, 405, {allow: METHODS.join(', ')});
    return;
  }

  const left = new AbortController();
  response.on('close', () => {
    left.abort();
  });
  // Without a listener, a write to a client that left would crash Node
  response.on('error', () => undefined);
  try {
    const answer = await send(request, target, token, left.signal);
    response.writeHead(answer.statusCode ?? 502, endToEndHeaders(answer.headers));
    // A stream can wait for long before its first event
    response.flushHeaders();
    // Destroys the response if the answer is cut off, so that Pi does not take it for a whole one
    await pipeline(answer, response);
  } catch (error) {
    if (left.signal.aborted) {
      return;
    }
    console.error('Could not forward an MCP request', error);
    if (response.headersSent) {
      response.destroy();
    } else {
      refuse(request, response, 502);
    }
  }
}

/** Sends a request on to the control plane, and returns the start of its answer. */
function send(
  request: IncomingMessage,
  target: string,
  token: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const {method} = request;
  const hasBody = method === 'POST';
  const {
    host: _host,
    authorization: _authorization,
    'content-length': length,
    // Node already answered it
    expect: _expect,
    ...headers
  } = endToEndHeaders(request.headers);

  return new Promise((resolve, reject) => {
    const sendRequest = target.startsWith('https:') ? sendHttps : sendHttp;
    const upstream = sendRequest(target, {
      method,
      headers: {
        ...headers,
        ...(hasBody && length !== undefined ? {'content-length': length} : {}),
        authorization: `Bearer ${token}`,
      },
      signal,
      timeout: 0,
      // A connection that is kept could end just as it is used again
      agent: false,
    });
    upstream.once('response', answer => {
      // Whoever reads it learns of errors too, but one can come before
      answer.on('error', () => undefined);
      resolve(answer);
    });
    // Can come more than once, and after the answer
    upstream.on('error', reject);
    upstream.once('close', () => {
      reject(new Error('The control plane closed the connection without an answer'));
      // It can answer before it has read everything. Pi still sends the rest
      request.unpipe(upstream);
      request.resume();
    });

    if (hasBody) {
      request.pipe(upstream);
    } else {
      request.resume();
      upstream.end();
    }
  });
}

function refuse(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders = {},
): void {
  request.resume();
  response.writeHead(status, headers).end();
}

/** Returns the headers that are not only for the connection they came from. */
function endToEndHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = (headers.connection ?? '').split(',').map(name => name.trim().toLowerCase());
  const dropped = new Set([...HOP_BY_HOP_HEADERS, ...named]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name)));
}
