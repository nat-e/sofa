import {Agent, type Dispatcher} from 'undici';
import type {Database} from './database.ts';
import {describeError, log} from './log.ts';
import {toolsLoginUrl} from './login-routes.ts';
import {LoginUnavailableError, type UserLogins} from './user-logins.ts';
import {findWorkspaceUser} from './user-store.ts';

/**
 * The headers that pass between a pod and an MCP server, besides those that start with `mcp-`. The others
 * can have the token of the workspace or the user, or only concern one connection.
 */
const FORWARDED_HEADERS = ['accept', 'cache-control', 'content-type', 'last-event-id'];

/** An error thrown when a workspace gets no answer from its project's tools. */
export class ToolsUnavailableError extends Error {
  override readonly name = 'ToolsUnavailableError';
}

/** The workspace that uses the tools of its project. */
interface ToolsCaller {
  /** The ID of its user. */
  userId: string;
  projectName: string;
  /** The URL of the MCP server with the tools. */
  toolsUrl: string;
}

interface ToolsProxyOptions {
  database: Database;
  userLogins: UserLogins;
  /** The origin of the pages where users sign in. */
  privateUrl: string;
}

/** The way of workspaces' MCP requests to the tools of their project, with the login of their user. */
export class ToolsProxy {
  private readonly database: Database;
  private readonly userLogins: UserLogins;
  private readonly privateUrl: string;
  /** The connections to the servers. An answer or a stream can be silent for as long as it wants. */
  private readonly dispatcher = new Agent({headersTimeout: 0, bodyTimeout: 0});
  private readonly shutdown = new AbortController();

  constructor({database, userLogins, privateUrl}: ToolsProxyOptions) {
    this.database = database;
    this.userLogins = userLogins;
    this.privateUrl = privateUrl;
  }

  /**
   * Returns what the tools answer to a request, as soon as their answer begins. The request ends when its
   * client leaves. If the server does not accept the user, returns a text that tells the agent what to do.
   *
   * @throws {ToolsUnavailableError}
   * @throws {DatabaseUnavailableError}
   */
  async forward(caller: ToolsCaller, request: Request): Promise<Response> {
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

    await answer.body?.cancel();
    log.warn('Tools refused a token', {project: caller.projectName});
    if ((await this.findToken(caller, token)) === null) {
      return this.askToSignIn(caller);
    }
    // Not sent again here, as a tool can have run
    return refuse(`The access to the tools of ${caller.projectName} was just renewed. Try again.`);
  }

  /** Ends all requests at once, streams included. */
  close(): void {
    this.shutdown.abort();
  }

  /** Returns a token of the user, another one than `refusedToken`, or null if they must sign in. */
  private async findToken(
    {userId, toolsUrl}: ToolsCaller,
    refusedToken?: string,
  ): Promise<string | null> {
    try {
      return await this.userLogins.getAccessToken(userId, toolsUrl, refusedToken);
    } catch (error) {
      throw error instanceof LoginUnavailableError
        ? new ToolsUnavailableError('The access to the tools could not be renewed')
        : error;
    }
  }

  private async send(
    {projectName, toolsUrl}: ToolsCaller,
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
      return await fetch(toolsUrl, init);
    } catch (error) {
      if (!signal.aborted) {
        log.warn('No answer from tools', {project: projectName, ...describeError(error)});
      }
      throw new ToolsUnavailableError('The tools did not answer');
    }
  }

  private async askToSignIn({userId, projectName}: ToolsCaller): Promise<Response> {
    const {user} = await findWorkspaceUser(this.database, userId);
    const loginUrl = toolsLoginUrl(this.privateUrl, projectName);
    return refuse(
      `Not signed in to the tools of ${projectName}. ${user.name} must open ${loginUrl}, then run "/mcp reconnect sofa" here.`,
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
