import {randomUUID} from 'node:crypto';
import type {McpForward} from '@metorial-outpost/mcp';
import type {WorkspaceKind} from '@sofa/contract';
import {z} from 'zod';
import {BoundedMap} from './bounded-map.ts';
import {describeError, log} from './log.ts';

/** The time a list of tools is used before Metorial is asked again. */
const LIST_TTL_MS = 60_000;
/** The most lists of tools to keep. */
const MAX_LISTS = 500;
/** The most pages of a list to read before a call. */
const MAX_LIST_PAGES = 10;

/** The part of an answer to `tools/list` that decides which private tools a workspace has. */
const ToolListReplySchema = z.object({
  result: z.object({
    tools: z.array(z.object({name: z.string()})),
    nextCursor: z.string().optional(),
  }),
});

const ToolArgumentsSchema = z.record(z.string(), z.unknown());

/** A part of what a tool answers. */
export type ToolContentBlock =
  {type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string};

/** The answer of a tool, as MCP defines it. */
export interface CallToolResult {
  content: ToolContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/** The answer of a private tool, with what the log says about the call. */
export interface PrivateToolResult extends CallToolResult {
  /** IDs and codes to log, which the caller does not get. Never what the agent wrote or gets. */
  logFields?: {[field: string]: string};
}

/** The workspace that calls a tool. */
export interface PrivateToolContext {
  workspaceId: string;
  workspaceName: string;
  /** The ID of the workspace's user, or null if it has none. */
  userId: string | null;
  projectId: string;
  projectName: string;
  kind: WorkspaceKind;
  /** The signal that aborts once nobody waits for the answer: the workspace left, or time is up. */
  signal: AbortSignal;
}

/** A tool that Metorial lists, but whose calls `sofa-api` answers itself. */
export interface PrivateToolDefinition {
  /** The name in the custom provider, without a prefix, such as `workspace_list`. */
  name: string;
  /** The slug of the custom provider in Metorial, such as `sofa-workspaces`. */
  providerSlug: string;
  /** Answers a call. The arguments are an object, but otherwise as the agent wrote them. */
  execute: (
    args: Record<string, unknown>,
    context: PrivateToolContext,
  ) => Promise<PrivateToolResult>;
}

/** The workspace, endpoint and MCP session that a message to Metorial comes from. */
export interface ToolSession {
  /** The workspace, whose signal aborts when the request ends. */
  caller: PrivateToolContext;
  endpointUrl: string;
  /** The ID of the MCP session, or null before Metorial has given one. */
  sessionId: string | null;
}

type JsonRpcMessage = Parameters<McpForward>[0];

/** The way to Metorial for a message of a client. */
export interface MetorialLink {
  /** Sends the client's message on. The client also gets the events that come before the reply. */
  forward: McpForward;
  /** Sends a request of Sofa's own, whose events nobody gets, and ends it once `signal` aborts. */
  request(message: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage | null>;
}

/** The private tools that an endpoint lists, by their listed names. */
type ListedTools = Map<string, PrivateToolDefinition>;

/** The times that a call can take, to change in tests. */
interface PrivateToolTimeouts {
  /** The time Metorial has to list the tools before a call. */
  listMs?: number;
  /** The time a private tool has to answer. */
  executeMs?: number;
}

/**
 * The tools that `sofa-api` answers itself, so that their arguments and results never reach Metorial.
 * Metorial still decides who has them: a call is only answered if the workspace's endpoint lists the
 * tool.
 */
export class PrivateToolRegistry {
  private readonly listMs: number;
  private readonly executeMs: number;
  /** The tools by the name that Metorial gives them, with the slug of their provider. */
  private readonly byPrefixedName = new Map<string, PrivateToolDefinition>();
  /** The tools by their own name, or null if several share it. */
  private readonly byOwnName = new Map<string, PrivateToolDefinition | null>();
  /** The complete lists, by workspace and endpoint. */
  private readonly lists = new BoundedMap<string, {tools: ListedTools; expiresAt: number}>(
    MAX_LISTS,
  );
  /** The lists that a client has read only some pages of, by workspace, endpoint and session. */
  private readonly partialLists = new BoundedMap<string, ListedTools>(MAX_LISTS);

  constructor({listMs = 10_000, executeMs = 30_000}: PrivateToolTimeouts = {}) {
    this.listMs = listMs;
    this.executeMs = executeMs;
  }

  /**
   * Adds a tool. To be called before the first request.
   *
   * @throws {Error} If Metorial would give it the same name as another one.
   */
  register(definition: PrivateToolDefinition): void {
    const {name, providerSlug} = definition;
    const prefixedName = `${normalizeProviderSlug(providerSlug)}_${name}`;
    if (this.byPrefixedName.has(prefixedName)) {
      throw new Error(`The private tool ${prefixedName} is registered twice`);
    }
    this.byPrefixedName.set(prefixedName, definition);
    this.byOwnName.set(name, this.byOwnName.has(name) ? null : definition);
  }

  /** Forgets which tools a workspace has. */
  forgetWorkspace(workspaceId: string): void {
    for (const lists of [this.lists, this.partialLists]) {
      for (const key of lists.keys()) {
        if (key.startsWith(`${workspaceId}:`)) {
          lists.delete(key);
        }
      }
    }
  }

  /**
   * Answers a message of a workspace if it calls a private tool that its endpoint lists, or else with
   * what Metorial replies. A call that cannot be checked is refused, never forwarded.
   */
  async handleMessage(
    message: JsonRpcMessage,
    link: MetorialLink,
    session: ToolSession,
  ): Promise<JsonRpcMessage | null> {
    const {forward} = link;
    if (!('method' in message)) {
      return forward(message);
    }
    if (message.method === 'tools/list') {
      const reply = await forward(message);
      this.observeList(message.params?.cursor, reply, session);
      return reply;
    }

    const listedName = message.method === 'tools/call' ? message.params?.name : undefined;
    if (typeof listedName !== 'string' || !this.findByListedName(listedName)) {
      return forward(message);
    }
    if (!('id' in message)) {
      // Nobody waits for an answer, and Metorial must not see the arguments
      return null;
    }
    let tools: ListedTools;
    try {
      tools = this.findList(session) ?? (await this.fetchList(link, session));
    } catch (error) {
      log.warn('Private tools not listed', {
        workspaceId: session.caller.workspaceId,
        ...describeError(error),
      });
      return toReply(message.id, toolError('Unable to verify tool permissions'));
    }
    const definition = tools.get(listedName);
    if (!definition) {
      return forward(message);
    }
    const result = await this.call(definition, listedName, message.params?.arguments, session);
    return toReply(message.id, result);
  }

  private findByListedName(listedName: string): PrivateToolDefinition | null {
    return this.byPrefixedName.get(listedName) ?? this.byOwnName.get(listedName) ?? null;
  }

  /** Returns the list of a workspace's endpoint, or undefined if there is none or it is too old. */
  private findList(session: ToolSession): ListedTools | undefined {
    const list = this.lists.get(listKey(session));
    return list && list.expiresAt > Date.now() ? list.tools : undefined;
  }

  /** Keeps a complete list, even an empty one, unless the workspace left meanwhile. */
  private storeList(session: ToolSession, tools: ListedTools): void {
    if (!session.caller.signal.aborted) {
      this.lists.set(listKey(session), {tools, expiresAt: Date.now() + LIST_TTL_MS});
    }
  }

  /**
   * Reads the whole list of an endpoint's tools.
   *
   * @throws {Error} If Metorial does not give it in time, or in too many pages.
   */
  private async fetchList(link: MetorialLink, session: ToolSession): Promise<ListedTools> {
    const signal = AbortSignal.any([session.caller.signal, AbortSignal.timeout(this.listMs)]);
    const tools: ListedTools = new Map();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const request: JsonRpcMessage = {
        jsonrpc: '2.0',
        id: `sofa-${randomUUID()}`,
        method: 'tools/list',
        params: cursor === undefined ? {} : {cursor},
      };
      const reply = await rejectOnAbort(link.request(request, signal), signal);
      const {result} = ToolListReplySchema.parse(reply);
      this.addListed(tools, result.tools);
      if (!result.nextCursor) {
        this.storeList(session, tools);
        return tools;
      }
      cursor = result.nextCursor;
    }
    throw new Error(`The endpoint lists its tools in more than ${MAX_LIST_PAGES} pages`);
  }

  /** Learns the private tools from a page of the list that a client asked for. */
  private observeList(cursor: unknown, reply: unknown, session: ToolSession): void {
    const page = ToolListReplySchema.safeParse(reply).data?.result;
    if (!page) {
      return;
    }
    const partialKey = `${listKey(session)}:${session.sessionId}`;
    const tools: ListedTools | undefined = cursor ? this.partialLists.get(partialKey) : new Map();
    this.partialLists.delete(partialKey);
    if (!tools) {
      // The first pages are missing
      return;
    }
    this.addListed(tools, page.tools);
    if (!page.nextCursor) {
      this.storeList(session, tools);
    } else if (session.sessionId !== null && !session.caller.signal.aborted) {
      // Without a session, pages of different clients could mix
      this.partialLists.set(partialKey, tools);
    }
  }

  /** Adds the private tools of a page to a list. */
  private addListed(tools: ListedTools, page: ReadonlyArray<{name: string}>): void {
    for (const {name} of page) {
      const definition = this.findByListedName(name);
      if (definition) {
        tools.set(name, definition);
      }
    }
  }

  /** Runs a private tool, and logs that it was called. Never logs its arguments or its result. */
  private async call(
    definition: PrivateToolDefinition,
    listedName: string,
    args: unknown,
    {caller}: ToolSession,
  ): Promise<CallToolResult> {
    const startedAt = performance.now();
    const {logFields, ...result} = await this.execute(definition, args, caller);
    const {workspaceId, projectId, kind} = caller;
    log.info('Private tool call', {
      ...logFields,
      workspaceId,
      projectId,
      kind,
      tool: definition.name,
      listedName,
      durationMs: Math.round(performance.now() - startedAt),
      ok: !result.isError,
    });
    return result;
  }

  private async execute(
    definition: PrivateToolDefinition,
    args: unknown,
    caller: PrivateToolContext,
  ): Promise<PrivateToolResult> {
    const parsedArgs = ToolArgumentsSchema.safeParse(args === undefined ? {} : args);
    if (!parsedArgs.success) {
      return toolError('Invalid tool arguments: expected an object');
    }
    // Metorial adds it to the input of every tool
    const {operationInfo: _operationInfo, ...toolArgs} = parsedArgs.data;
    // The workspace can have been revoked while its tools were listed
    if (caller.signal.aborted) {
      return toolError('The workspace no longer waits for this call');
    }

    const timeout = AbortSignal.timeout(this.executeMs);
    const signal = AbortSignal.any([caller.signal, timeout]);
    try {
      return await rejectOnAbort(definition.execute(toolArgs, {...caller, signal}), signal);
    } catch (error) {
      if (timeout.aborted) {
        return toolError('Tool execution timed out');
      }
      log.error('Private tool failed', {tool: definition.name, ...describeError(error)});
      return toolError('Tool execution failed');
    }
  }
}

/** Returns the slug as Metorial writes it at the start of the names of a provider's tools. */
function normalizeProviderSlug(slug: string): string {
  return slug.replaceAll(/[^a-zA-Z0-9_]/g, '_');
}

function listKey({caller, endpointUrl}: ToolSession): string {
  return `${caller.workspaceId}:${endpointUrl}`;
}

function toolError(text: string): CallToolResult {
  return {content: [{type: 'text', text}], isError: true};
}

function toReply(id: string | number, result: CallToolResult): JsonRpcMessage {
  return {jsonrpc: '2.0', id, result: {...result}};
}

/** Returns what `work` does, or rejects as soon as `signal` aborts. */
async function rejectOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => {
    aborted.reject(new Error('Aborted', {cause: signal.reason}));
  };
  signal.addEventListener('abort', onAbort, {once: true});
  if (signal.aborted) {
    onAbort();
  }
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
