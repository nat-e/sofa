import {Agent, type Dispatcher} from 'undici';
import {describeError, log} from './log.ts';
import {metorialLoginUrl} from './login-routes.ts';
import {LoginUnavailableError, type UserLogins} from './user-logins.ts';

/**
 * The headers that pass between a pod and an MCP server, besides those that start with `mcp-`. The others
 * can have the token of the workspace or the user, or only concern one connection.
 */
const FORWARDED_HEADERS = ['accept', 'cache-control', 'content-type', 'last-event-id'];

/** An error thrown when a workspace gets no answer from its project's Metorial. */
export class MetorialUnavailableError extends Error {
  override readonly name = 'MetorialUnavailableError';
}

/** The workspace that uses the Metorial of its project. */
interface MetorialCaller {
  /** The ID of its user. */
  userId: string;
  userName: string;
  projectName: string;
  /** The URL of its MCP server. */
  metorialUrl: string;
}

interface MetorialProxyOptions {
  userLogins: UserLogins;
  /** The origin of the pages where users sign in. */
  privateUrl: string;
}

/** The way of workspaces' MCP requests to the Metorial of their project, with the login of their user. */
export class MetorialProxy {
  private readonly userLogins: UserLogins;
  private readonly privateUrl: string;
  /** The connections to the servers. An answer or a stream can be silent for as long as it wants. */
  private readonly dispatcher = new Agent({headersTimeout: 0, bodyTimeout: 0});
  private readonly shutdown = new AbortController();

  constructor({userLogins, privateUrl}: MetorialProxyOptions) {
    this.userLogins = userLogins;
    this.privateUrl = privateUrl;
  }

  /**
   * Returns what Metorial answers to a request, as soon as its answer begins. The request ends when its
   * client leaves. If the server does not accept the user, returns a text that tells the agent what to do.
   *
   * @throws {MetorialUnavailableError}
   * @throws {DatabaseUnavailableError}
   */
  async forward(caller: MetorialCaller, request: Request): Promise<Response> {
    const token = await this.findToken(caller);
    if (token === null) {
      return this.askToSignIn(caller);
    }
    const answer = await this.send(caller, token, request);
    if (answer.status !== 401) {
      return new Response(answer.body, {
        status: answer.status,
        headers: pickHeaders(answer.headers),
      });
    }

    // Also fails if the connection has broken, which changes nothing
    await answer.body?.cancel().catch(() => undefined);
    log.warn('Metorial refused a token', {project: caller.projectName});
    if ((await this.findToken(caller, token)) === null) {
      return this.askToSignIn(caller);
    }
    // Not sent again here, as a tool can have run
    return refuse(`The access to Metorial for ${caller.projectName} was just renewed. Try again.`);
  }

  /** Ends all requests at once, streams included. */
  close(): void {
    this.shutdown.abort();
  }

  /** Returns a token of the user, another one than `refusedToken`, or null if they must sign in. */
  private async findToken(
    {userId, metorialUrl}: MetorialCaller,
    refusedToken?: string,
  ): Promise<string | null> {
    try {
      return await this.userLogins.getAccessToken(userId, metorialUrl, refusedToken);
    } catch (error) {
      throw error instanceof LoginUnavailableError
        ? new MetorialUnavailableError('The access to Metorial could not be renewed')
        : error;
    }
  }

  private async send(
    {projectName, metorialUrl}: MetorialCaller,
    token: string,
    request: Request,
  ): Promise<Response> {
    const headers = pickHeaders(request.headers);
    headers.set('authorization', `Bearer ${token}`);
    const signal = AbortSignal.any([request.signal, this.shutdown.signal]);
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
    try {
      return await fetch(metorialUrl, init);
    } catch (error) {
      if (!signal.aborted) {
        log.warn('No answer from Metorial', {project: projectName, ...describeError(error)});
      }
      throw new MetorialUnavailableError('Metorial did not answer');
    }
  }

  private askToSignIn({userName, projectName}: MetorialCaller): Response {
    const loginUrl = metorialLoginUrl(this.privateUrl, projectName);
    return refuse(
      `Not signed in to Metorial for ${projectName}. ${userName} must open ${loginUrl}, then run "/mcp reconnect sofa" here.`,
    );
  }
}

/**
 * Returns the answer with a text that Pi shows its agent as it is. Pi would start a sign-in of its own in
 * the pod after a 401, and repeat a request after a 5xx.
 */
function refuse(text: string): Response {
  return new Response(text, {status: 403});
}

function pickHeaders(headers: Headers): Headers {
  return new Headers(
    [...headers].filter(([name]) => name.startsWith('mcp-') || FORWARDED_HEADERS.includes(name)),
  );
}
