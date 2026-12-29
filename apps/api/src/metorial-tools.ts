import {Agent, type Dispatcher} from 'undici';
import {describeError, log} from './log.ts';

/**
 * The headers that pass between a pod and Metorial, besides those that start with `mcp-`. The others can
 * have the token of the workspace or of Metorial, or only concern one connection.
 */
const FORWARDED_HEADERS = ['accept', 'cache-control', 'content-type', 'last-event-id'];

/** An error thrown when a workspace gets no answer from its project's endpoint. */
export class ToolsError extends Error {
  override readonly name = 'ToolsError';
  readonly code: 'INVALID_TOOLS_URL' | 'TOOLS_UPSTREAM_ERROR';

  constructor(code: ToolsError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Returns the way to Metorial that `METORIAL_URL` and `METORIAL_MCP_TOKEN` describe, or null without
 * them.
 *
 * @throws {Error} If only one is set, or one is not valid. The message never contains their values.
 */
export function createMetorialTools(env: NodeJS.ProcessEnv): MetorialTools | null {
  const {METORIAL_URL: url, METORIAL_MCP_TOKEN: token} = env;
  if (!url && !token) {
    return null;
  }
  if (!url || !token) {
    throw new Error('METORIAL_URL and METORIAL_MCP_TOKEN need each other');
  }
  // An error of `fetch` would show it
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('Invalid METORIAL_MCP_TOKEN: it must be printable ASCII without spaces');
  }
  return new MetorialTools(parseOrigin(url), token);
}

function parseOrigin(text: string): string {
  const url = URL.parse(text);
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url?.hostname ?? '');
  if (url?.protocol !== 'https:' && !(url?.protocol === 'http:' && isLoopback)) {
    throw new Error('Invalid METORIAL_URL: it must use https');
  }
  return url.origin;
}

/** The way of workspaces' MCP requests to Metorial, with the token that all its endpoints take. */
export class MetorialTools {
  private readonly origin: string;
  private readonly token: string;
  /** The connections to Metorial. An answer or a stream can be silent for as long as it wants. */
  private readonly dispatcher = new Agent({headersTimeout: 0, bodyTimeout: 0});
  private readonly shutdown = new AbortController();

  constructor(origin: string, token: string) {
    this.origin = origin;
    this.token = token;
  }

  /**
   * Returns what the endpoint `toolsUrl` answers to a request, as soon as its answer begins. The request
   * ends when its client leaves.
   *
   * @throws {ToolsError}
   */
  async forward(toolsUrl: string, request: Request): Promise<Response> {
    if (URL.parse(toolsUrl)?.origin !== this.origin) {
      throw new ToolsError('INVALID_TOOLS_URL', "The project's tools URL is not one of Metorial");
    }
    const headers = pickHeaders(request.headers);
    headers.set('authorization', `Bearer ${this.token}`);

    const signal = AbortSignal.any([request.signal, this.shutdown.signal]);
    let answer: Response;
    try {
      const init: RequestInit & {duplex: 'half'; dispatcher: Dispatcher} = {
        method: request.method,
        headers,
        body: request.body,
        // Needed for a body that is a stream
        duplex: 'half',
        // Another server must not get the token
        redirect: 'error',
        signal,
        dispatcher: this.dispatcher,
      };
      answer = await fetch(toolsUrl, init);
    } catch (error) {
      if (!signal.aborted) {
        log.warn('No answer from Metorial', {...describeError(error)});
      }
      throw new ToolsError('TOOLS_UPSTREAM_ERROR', 'Metorial did not answer');
    }
    // Pi would take these for a login that it needs, but it is Sofa's token that Metorial refuses
    if (answer.status === 401 || answer.status === 403) {
      await answer.body?.cancel();
      log.warn('Metorial refused the token', {status: answer.status});
      throw new ToolsError('TOOLS_UPSTREAM_ERROR', "Metorial refused Sofa's token");
    }
    return new Response(answer.body, {
      status: answer.status,
      headers: pickHeaders(answer.headers),
    });
  }

  /** Ends all requests at once, streams included. */
  close(): void {
    this.shutdown.abort();
  }
}

function pickHeaders(headers: Headers): Headers {
  return new Headers(
    [...headers].filter(([name]) => name.startsWith('mcp-') || FORWARDED_HEADERS.includes(name)),
  );
}
