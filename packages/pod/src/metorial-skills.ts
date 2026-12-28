/**
 * @fileoverview The skills that Metorial serves on the project's MCP endpoint, with their agents, which
 * Pi does not read itself: https://github.com/modelcontextprotocol/ext-skills. What the endpoint sends is
 * not trusted. Never log a session's ID, a tool's arguments or the content of a skill.
 */

import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {
  type AgentToolResult,
  parseFrontmatter,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {parseJson} from './protocol.ts';

/** The name of the tool that reads a skill. */
export const READ_METORIAL_SKILL_TOOL = 'read_metorial_skill';
/** The line about that tool in Pi's prompt. */
export const READ_METORIAL_SKILL_SNIPPET =
  'Read a Metorial skill SKILL.md or one of its supporting files';

const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/** The time a run waits for the skills, which can take longer to arrive. */
const DISCOVERY_WAIT_MS = 5_000;
/** The time after which a failed discovery can be tried again. */
const RETRY_COOLDOWN_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 15_000;
const SHUTDOWN_DELETE_TIMEOUT_MS = 1_000;

const KIB = 1024;
const MIB = 1024 * KIB;
const MAX_RESPONSE_BYTES = MIB;
const MAX_LIST_RESPONSE_BYTES = 2 * MIB;
const MAX_LIST_PAGES = 10;
const MAX_SKILLS = 100;
const MAX_SKILL_RESOURCES = 512;
const MAX_SKILL_TOTAL_BYTES = 16 * MIB;
const MAX_SKILL_FILE_BYTES = 256 * KIB;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1_024;
const MAX_MIME_TYPE_CHARS = 100;
const MAX_PROMPT_SECTION_CHARS = 16_384;
const MAX_TOOL_OUTPUT_BYTES = 50 * KIB;
const MAX_TOOL_OUTPUT_LINES = 1_000;
const MAX_FOOTER_FILES = 50;

const METHOD_NOT_FOUND = -32601;
/** The errors for a skill that the endpoint does not have: that of the extension, and MCP's older one. */
const UNKNOWN_SKILL_CODES = [-32602, -32002];

const SKILL_SCHEME = 'skill://';
const SKILL_FILE = 'SKILL.md';
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The path of an agent in its skill. Its name becomes that of a file, and the type of the subagent. */
const AGENT_PATH_PATTERN = /^agents\/([A-Za-z0-9_-]{1,64})\.md$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
/** The characters and escapes that could lead a path elsewhere, or show it as another one. */
const UNSAFE_PATH_PATTERN = /[\\?#\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]|%2e|%2f|%5c/iu;

const INTEGRITY_ERROR = 'Skill content failed integrity verification';

const READ_METORIAL_SKILL_PARAMETERS = {
  type: 'object',
  properties: {
    skill: {
      type: 'string',
      description: 'Metorial skill id, unique name, or skill:// URI listed in <metorial_skills>.',
    },
    path: {
      type: 'string',
      description:
        'Optional file or directory path relative to the skill root (defaults to "SKILL.md"), e.g. "references/api.md" or "references/" (use "" or "." to list the skill root).',
    },
    offset: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-indexed line number to start reading from.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of lines to return.',
    },
  },
  required: ['skill'],
  additionalProperties: false,
} as const;

interface JsonObject {
  [key: string]: unknown;
}

/** A file of a skill. */
interface MetorialSkillFile {
  /** The path within the skill, such as `references/api.md`. */
  relativePath: string;
  uri: string;
  /** The hash of the content, as `sha256:<hex>`, or null if the endpoint gave none. */
  digest: string | null;
  /** The length of the content in bytes, or null if the endpoint gave none. */
  size: number | null;
}

/** A skill that the model can read. */
interface MetorialSkill {
  /** The URI of its `SKILL.md`, which identifies it. */
  uri: string;
  /** That URI without `/SKILL.md`. */
  rootUri: string;
  /** The root without its scheme, such as `acme/billing/refunds`. */
  skillPath: string;
  /** The last part of that path, which other skills can have too. */
  name: string;
  /** The description that its `SKILL.md` must have, with `\n` as its only line ending. */
  rawDescription: string;
  /** The description for the prompt: short, on one line and without control characters. */
  description: string;
  /** Whether its content can be checked. It cannot when it comes from `resources/list`. */
  integrity: 'verified' | 'none';
  /** All its files by their path, or `dynamic` if the endpoint does not tell them. */
  files: ReadonlyMap<string, MetorialSkillFile> | 'dynamic';
}

/** A failure whose message can be logged and shown to the model, as it quotes nothing. */
class SkillError extends Error {}

/** An answer with a JSON-RPC error, of which only the code is kept. */
class RpcError extends SkillError {
  readonly code: number;

  constructor(method: string, code: number) {
    super(`${method} failed (error ${code})`);
    this.code = code;
  }
}

/** The error status of an answer. */
class HttpError extends SkillError {
  readonly status: number;

  constructor(status: number) {
    super(`The endpoint answered with the HTTP status ${status}`);
    this.status = status;
  }
}

interface RequestLimits {
  timeoutMs: number;
  maxBytes: number;
  /** The signal of the caller, besides that of the client. */
  signal?: AbortSignal;
}

const DISCOVERY_LIMITS: RequestLimits = {
  timeoutMs: DISCOVERY_TIMEOUT_MS,
  maxBytes: MAX_RESPONSE_BYTES,
};
const LIST_LIMITS: RequestLimits = {
  timeoutMs: DISCOVERY_TIMEOUT_MS,
  maxBytes: MAX_LIST_RESPONSE_BYTES,
};

/** An MCP session that is ready for requests. */
interface McpSession {
  /** The headers that its requests need. */
  headers: Record<string, string>;
  capabilities: JsonObject;
}

/**
 * A client of the MCP server at a URL of this machine. It opens its session when needed, and again, once
 * for all requests, if the server has lost it. `signal` ends all that it does, except `close`.
 */
class McpClient {
  private readonly url: URL;
  private readonly signal: AbortSignal;
  private lastId = 0;
  /** The session or its handshake, which all requests share. */
  private session: Promise<McpSession> | undefined;

  constructor(url: URL, signal: AbortSignal) {
    this.url = url;
    this.signal = signal;
  }

  async capabilities(): Promise<JsonObject> {
    return (await this.open()).capabilities;
  }

  /**
   * Returns the result of a method.
   *
   * @throws {RpcError} If the server answers with an error.
   */
  async request(method: string, params: JsonObject, limits: RequestLimits): Promise<JsonObject> {
    const opening = this.open();
    const {headers} = await opening;
    try {
      return (await this.call(method, params, headers, limits)).result;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) {
        throw error;
      }
    }

    // The server no longer knows the session. Another request may already have opened the next one
    if (this.session === opening) {
      this.session = undefined;
    }
    const renewed = await this.open();
    return (await this.call(method, params, renewed.headers, limits)).result;
  }

  /** Ends the session, if there is one, also after `signal` was aborted. Never rejects. */
  async close(): Promise<void> {
    const opening = this.session;
    this.session = undefined;
    const session = await opening?.catch(() => undefined);
    if (session) {
      await this.end(session.headers);
    }
  }

  private open(): Promise<McpSession> {
    if (!this.session) {
      const opening = this.handshake();
      this.session = opening;
      opening.catch(() => {
        if (this.session === opening) {
          this.session = undefined;
        }
      });
    }
    return this.session;
  }

  private async handshake(): Promise<McpSession> {
    const params = {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {extensions: {[SKILLS_EXTENSION]: {}}},
      clientInfo: {name: 'sofa-pi-bridge', version: '0.1.0'},
    };
    const {result, sessionId} = await this.call('initialize', params, {}, DISCOVERY_LIMITS);
    const {protocolVersion, capabilities} = result;
    const headers: Record<string, string> = {
      'mcp-protocol-version':
        typeof protocolVersion === 'string' ? protocolVersion : DEFAULT_PROTOCOL_VERSION,
      ...(sessionId === null ? {} : {'mcp-session-id': sessionId}),
    };

    try {
      const notification = {jsonrpc: '2.0', method: 'notifications/initialized'};
      const signal = this.limit(DISCOVERY_LIMITS);
      const response = await this.post(notification, headers, signal);
      // Has no content
      await response.body?.cancel();
    } catch (error) {
      await this.end(headers);
      throw error;
    }
    return {headers, capabilities: isObject(capabilities) ? capabilities : {}};
  }

  /** Sends a request, and returns its result with the session that the answer names. */
  private async call(
    method: string,
    params: JsonObject,
    headers: Record<string, string>,
    limits: RequestLimits,
  ): Promise<{result: JsonObject; sessionId: string | null}> {
    const id = ++this.lastId;
    const signal = this.limit(limits);
    const response = await this.post({jsonrpc: '2.0', id, method, params}, headers, signal);
    const reply = await readReply(response, id, limits.maxBytes);
    signal.throwIfAborted();

    if (isObject(reply.error)) {
      const {code} = reply.error;
      if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
        throw new SkillError(`${method} has an invalid answer`);
      }
      throw new RpcError(method, code);
    }
    if (!isObject(reply.result)) {
      throw new SkillError(`${method} has an invalid answer`);
    }
    return {result: reply.result, sessionId: response.headers.get('mcp-session-id')};
  }

  private async post(
    message: JsonObject,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        ...headers,
        'accept': 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(message),
      // Another machine must never get a request
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status);
    }
    return response;
  }

  private async end(headers: Record<string, string>): Promise<void> {
    if (!headers['mcp-session-id']) {
      return;
    }
    try {
      const response = await fetch(this.url, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(SHUTDOWN_DELETE_TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch {
      // The server ends it by itself later
    }
  }

  private limit({timeoutMs, signal}: RequestLimits): AbortSignal {
    return anySignal(this.signal, signal, AbortSignal.timeout(timeoutMs));
  }
}

interface SkillStoreOptions {
  /** The file with the URL of the MCP server, which only exists when the project has one. */
  mcpUrlPath: string;
  /** The folder that Pi reads agents from, or undefined to leave those of the skills alone. */
  agentsPath: string | undefined;
  /** Called when the first skills are there. */
  onSkills: () => void;
  /** Called with a message for the user when skills are missing. */
  onWarning: (message: string) => void;
}

/** The Metorial skills of a Pi session. Without an endpoint, or if it has none, there are none. */
export class SkillStore {
  private readonly options: SkillStoreOptions;
  /** Aborted by `close`, which ends all that the store does. */
  private readonly abort = new AbortController();
  private client: McpClient | undefined;
  /** The skills by their URI, in the order of the prompt. */
  private skills = new Map<string, MetorialSkill>();
  /** The descriptions of the agents in `agentsPath`, if they have one, by their name. */
  private readonly agents = new Map<string, string | undefined>();
  private canReadDirectories = false;
  /** The discovery that runs or that succeeded. */
  private discovery: Promise<void> | undefined;
  /** The time from which a discovery can follow one that failed. */
  private retryTime = 0;

  constructor(options: SkillStoreOptions) {
    this.options = options;
  }

  /**
   * Looks for the skills, and then loads their agents, unless this was done or has just failed. Never
   * rejects.
   */
  discover(): Promise<void> {
    if (!this.discovery && Date.now() >= this.retryTime) {
      this.discovery = this.loadSkills().catch((error: unknown) => {
        this.discovery = undefined;
        this.retryTime = Date.now() + RETRY_COOLDOWN_MS;
        if (!this.abort.signal.aborted) {
          this.options.onWarning(`Metorial skills are not available: ${describeError(error)}`);
        }
      });
    }
    return this.discovery ?? Promise.resolve();
  }

  /** Does the same, but only waits for a short time, or until `signal` is aborted. */
  async waitForDiscovery(signal?: AbortSignal): Promise<void> {
    const stopped = anySignal(this.abort.signal, signal);
    if (stopped.aborted) {
      return;
    }
    const {promise: end, resolve: stopWaiting} = Promise.withResolvers<void>();
    const timer = setTimeout(stopWaiting, DISCOVERY_WAIT_MS).unref();
    const onAbort = () => {
      stopWaiting();
    };
    stopped.addEventListener('abort', onAbort);
    try {
      await Promise.race([this.discover(), end]);
    } finally {
      clearTimeout(timer);
      stopped.removeEventListener('abort', onAbort);
    }
  }

  /** Returns the section of the prompt that lists the skills, or undefined if there are none. */
  renderPromptSection(): string | undefined {
    return this.skills.size > 0 ? renderSkills([...this.skills.values()]) : undefined;
  }

  /** Returns the section of the prompt that lists the agents of the skills, or undefined without any. */
  renderAgentsSection(): string | undefined {
    return this.agents.size > 0 ? renderAgents(this.agents) : undefined;
  }

  /** Returns the tool that reads the skills. It never throws. */
  createReadTool(): ToolDefinition {
    return {
      name: READ_METORIAL_SKILL_TOOL,
      label: 'Read Metorial Skill',
      description:
        'Read a skill of the Metorial endpoint, listed in <metorial_skills>: its SKILL.md, one of its supporting files, or the list of the files in one of its directories.',
      promptSnippet: READ_METORIAL_SKILL_SNIPPET,
      parameters: READ_METORIAL_SKILL_PARAMETERS,
      annotations: {readOnlyHint: true},
      exposure: 'direct',
      execute: async (_id, params, signal) => {
        try {
          return textResult(await this.read(parseReadRequest(params), signal));
        } catch (error) {
          const isStopped = signal?.aborted || this.abort.signal.aborted;
          const reason = isStopped ? 'the read was cancelled' : describeError(error);
          return {...textResult(`Could not read the skill: ${reason}`), isError: true};
        }
      },
    };
  }

  /**
   * Ends all that the store does, and its MCP session. No callback is called from then on. Never rejects,
   * and takes a second at most.
   */
  async close(): Promise<void> {
    this.abort.abort();
    await this.client?.close();
  }

  private async loadSkills(): Promise<void> {
    const {mcpUrlPath, agentsPath, onSkills, onWarning} = this.options;
    const {signal} = this.abort;
    signal.throwIfAborted();
    const address = readOptionalFile(mcpUrlPath);
    if (address === undefined) {
      return;
    }
    const url = parseLoopbackUrl(address);
    if (!url) {
      onWarning('Metorial skills are not available: the URL of the MCP server is invalid');
      return;
    }
    this.client ??= new McpClient(url, signal);

    const {extensions, resources} = await this.client.capabilities();
    const extension = isObject(extensions) ? extensions[SKILLS_EXTENSION] : undefined;
    this.canReadDirectories = isObject(extension) && extension.directoryRead === true;
    const hasResources = resources !== undefined;
    const {skills, skippedCount} =
      extension !== undefined || hasResources
        ? await this.fetchSkills(this.client, hasResources)
        : {skills: [], skippedCount: 0};
    signal.throwIfAborted();

    if (skippedCount > 0) {
      onWarning(`Skipped ${skippedCount} invalid, duplicate or surplus Metorial skills`);
    }
    if (skills.length === 0) {
      await this.client.close();
      return;
    }
    skills.sort((a, b) => (a.uri < b.uri ? -1 : 1));
    this.skills = new Map(skills.map(skill => [skill.uri, skill]));
    onSkills();
    if (agentsPath !== undefined) {
      await this.loadAgents(agentsPath);
    }
  }

  /** Writes the agents of all skills to a folder, each name once. Never rejects. */
  private async loadAgents(agentsPath: string): Promise<void> {
    const loads: Array<Promise<void>> = [];
    // In lower case, as `pi-subagents` ignores the case of a name
    const seenNames = new Set<string>();
    for (const skill of this.skills.values()) {
      const paths = skill.files === 'dynamic' ? [] : skill.files.keys();
      for (const relativePath of paths) {
        const [, name] = AGENT_PATH_PATTERN.exec(relativePath) ?? [];
        if (name === undefined) {
          continue;
        }
        if (seenNames.has(name.toLowerCase())) {
          this.options.onWarning(
            `Skipped the agent ${name} of the Metorial skill ${skill.skillPath}, as there is another one with this name`,
          );
          continue;
        }
        seenNames.add(name.toLowerCase());
        loads.push(this.loadAgent(skill, relativePath, name, agentsPath));
      }
    }
    await Promise.all(loads);
  }

  /** Writes an agent as it is, or leaves it out with a warning. Never rejects. */
  private async loadAgent(
    skill: MetorialSkill,
    relativePath: string,
    name: string,
    agentsPath: string,
  ): Promise<void> {
    const {signal} = this.abort;
    try {
      const {text} = await this.readFile(skill, relativePath, signal);
      const frontmatter = readFrontmatter(text);
      if (!frontmatter) {
        // It would make each call of the tool `subagent` fail
        throw new SkillError('its frontmatter is invalid');
      }
      signal.throwIfAborted();

      mkdirSync(agentsPath, {recursive: true});
      const path = join(agentsPath, `${name}.md`);
      // Other Pis read this folder, and may write the same file
      const temporaryPath = `${path}.${process.pid}`;
      writeFileSync(temporaryPath, text);
      renameSync(temporaryPath, path);
      this.agents.set(name, parseDescription(frontmatter.description)?.description);
    } catch (error) {
      if (!signal.aborted) {
        this.options.onWarning(
          `The agent ${name} of the Metorial skill ${skill.skillPath} is not available: ${describeError(error)}`,
        );
      }
    }
  }

  private async fetchSkills(client: McpClient, hasResources: boolean): Promise<Catalog> {
    try {
      return parseCatalog(await fetchList(client, 'skills/list', 'skills', {}, LIST_LIMITS));
    } catch (error) {
      if (!(error instanceof RpcError && error.code === METHOD_NOT_FOUND)) {
        throw error;
      }
    }
    if (!hasResources) {
      return {skills: [], skippedCount: 0};
    }
    return findSkills(await fetchList(client, 'resources/list', 'resources', {}, LIST_LIMITS));
  }

  /** Returns the text of a tool's answer. */
  private async read(request: ReadRequest, signal?: AbortSignal): Promise<string> {
    const {relativePath, offset} = request;
    const skill = this.findSkill(request.skill);
    const isDirectory = request.isDirectory || isDirectoryOf(skill, relativePath);
    if (isDirectory) {
      return formatPage(await this.listDirectory(skill, relativePath, signal), request);
    }

    const {text, current} = await this.readFile(skill, relativePath, signal);
    const page = formatPage(text, request);
    const isStart = relativePath === SKILL_FILE && offset === 1;
    return isStart ? `${page}${formatSupportingFiles(current)}` : page;
  }

  /** Returns the skill with this URI, path or name. */
  private findSkill(reference: string): MetorialSkill {
    const skills = [...this.skills.values()];
    const exact =
      this.skills.get(reference) ?? skills.find(({skillPath}) => skillPath === reference);
    if (exact) {
      return exact;
    }
    const [first, ...others] = skills.filter(({name}) => name === reference);
    if (!first) {
      throw new SkillError('there is no such skill in <metorial_skills>');
    }
    if (others.length > 0) {
      const ids = [first, ...others].map(({skillPath}) => skillPath).join(', ');
      throw new SkillError(`several skills have this name. Pass one of these ids: ${ids}`);
    }
    return first;
  }

  /**
   * Returns a file of a skill, and the skill as it is now: if the file is not the one that the skill
   * describes, the skill may have changed since, so this fetches both again, once.
   */
  private async readFile(
    skill: MetorialSkill,
    relativePath: string,
    signal: AbortSignal | undefined,
  ): Promise<{text: string; current: MetorialSkill}> {
    const text = await this.fetchFile(skill, relativePath, signal);
    if (isExpectedContent(skill, relativePath, text)) {
      return {text, current: skill};
    }
    if (skill.integrity === 'none') {
      this.skills.delete(skill.uri);
      throw new SkillError('the skill is disabled');
    }

    const current = await this.refreshSkill(skill, signal);
    if (isExpectedContent(current, relativePath, text)) {
      return {text, current};
    }
    const currentText = await this.fetchFile(current, relativePath, signal);
    if (!isExpectedContent(current, relativePath, currentText)) {
      throw new SkillError(INTEGRITY_ERROR);
    }
    return {text: currentText, current};
  }

  /** Returns a text that may not be the one that the skill describes. */
  private async fetchFile(
    skill: MetorialSkill,
    relativePath: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (skill.files !== 'dynamic') {
      const file = skill.files.get(relativePath);
      if (!file) {
        throw new SkillError('the skill has no such file. Pass "." as the path to list its files');
      }
      checkFileSize(file.size ?? 0);
    }

    const uri = `${skill.rootUri}/${relativePath}`;
    const {contents} = await this.request(
      'resources/read',
      {uri},
      {
        timeoutMs: READ_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        signal,
      },
    );
    const content: unknown =
      Array.isArray(contents) && contents.length === 1 ? contents[0] : undefined;
    if (!isObject(content) || content.uri !== uri) {
      throw new SkillError('the endpoint did not answer with this file');
    }
    const {text, blob, mimeType} = content;
    if (typeof blob === 'string') {
      const type =
        typeof mimeType === 'string' ? cleanLine(mimeType, MAX_MIME_TYPE_CHARS) : 'unknown type';
      const size = Buffer.byteLength(blob, 'base64');
      throw new SkillError(`Binary skill file (${type}, ${size} bytes) cannot be read as text`);
    }
    if (typeof text !== 'string') {
      throw new SkillError('the endpoint did not answer with a text');
    }
    checkFileSize(Buffer.byteLength(text));
    return text;
  }

  /** Fetches the current state of a skill, and forgets the skill if it is gone or disabled. */
  private async refreshSkill(
    {uri}: MetorialSkill,
    signal: AbortSignal | undefined,
  ): Promise<MetorialSkill> {
    let entry: unknown;
    try {
      entry = (await this.request('skills/get', {uri}, {...DISCOVERY_LIMITS, signal})).skill;
    } catch (error) {
      if (!(error instanceof RpcError && UNKNOWN_SKILL_CODES.includes(error.code))) {
        throw new SkillError(INTEGRITY_ERROR, {cause: error});
      }
    }
    const skill = parseSkill(entry);
    if (skill?.uri !== uri || isDisabled(entry)) {
      this.skills.delete(uri);
    }
    // Another read may have found out first
    if (!skill || !this.skills.has(uri)) {
      throw new SkillError('the skill has changed, and is no longer available');
    }
    this.skills.set(uri, skill);
    return skill;
  }

  /** Returns a line for each file and directory in a directory of a skill. */
  private async listDirectory(
    skill: MetorialSkill,
    directory: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const prefix = directory === '' ? '' : `${directory}/`;
    if (skill.files !== 'dynamic') {
      const files = [...skill.files.values()].filter(file => file.relativePath.startsWith(prefix));
      if (files.length === 0) {
        throw new SkillError('the skill has no such directory');
      }
      return formatDirectory(prefix, files);
    }

    if (!this.canReadDirectories) {
      throw new SkillError('this endpoint cannot list the directories of this skill');
    }
    // The extension writes the URI of a directory without a `/` at its end
    const uri = directory === '' ? skill.rootUri : `${skill.rootUri}/${directory}`;
    const children = await fetchList(
      this.connectedClient(),
      'resources/directory/read',
      'resources',
      {uri},
      {timeoutMs: READ_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal},
    );
    const files = children.flatMap(child => parseDirectoryChild(child, skill.rootUri));
    return formatDirectory(prefix, files);
  }

  private request(method: string, params: JsonObject, limits: RequestLimits): Promise<JsonObject> {
    return this.connectedClient().request(method, params, limits);
  }

  private connectedClient(): McpClient {
    if (!this.client) {
      throw new SkillError('there is no MCP server');
    }
    return this.client;
  }
}

/** Returns a signal that is aborted when one of these is. */
function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter(signal => signal !== undefined));
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Returns the URL if it is one of this machine, without credentials. */
function parseLoopbackUrl(text: string): URL | undefined {
  const url = URL.parse(text.trim());
  const isSafe =
    url?.protocol === 'http:' &&
    LOOPBACK_HOSTS.includes(url.hostname) &&
    url.username === '' &&
    url.password === '';
  return isSafe ? url : undefined;
}

/** Returns the reason of a failure. Quotes no other error, as those can have content of a skill. */
function describeError(error: unknown): string {
  if (error instanceof SkillError) {
    return error.message;
  }
  const isTimeout = error instanceof DOMException && error.name === 'TimeoutError';
  return isTimeout ? 'the endpoint took too long to answer' : 'the request to the endpoint failed';
}

/** Returns the answer to the request with this ID, and stops reading as soon as it has it. */
async function readReply(response: Response, id: number, maxBytes: number): Promise<JsonObject> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new SkillError('the answer is empty');
  }
  const isStream = response.headers.get('content-type')?.toLowerCase().includes('event-stream');
  const events = new EventParser();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let byteCount = 0;

  try {
    while (true) {
      const {done, value} = await reader.read();
      byteCount += value?.byteLength ?? 0;
      if (byteCount > maxBytes) {
        throw new SkillError(`the answer is larger than ${maxBytes} bytes`);
      }
      const chunk = decoder.decode(value, {stream: !done});
      let messages: string[] = [];
      if (isStream) {
        messages = events.push(chunk);
      } else {
        chunks.push(chunk);
        if (done) {
          messages = [chunks.join('')];
        }
      }
      for (const message of messages) {
        const reply = parseReply(message, id);
        if (reply) {
          return reply;
        }
      }
      if (done) {
        throw new SkillError('the endpoint did not answer the request');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Returns a message if it is the answer to the request with this ID, rather than one of the server. */
function parseReply(text: string, id: number): JsonObject | undefined {
  const message = parseJson(text);
  const isReply = isObject(message) && message.id === id && message.method === undefined;
  return isReply ? message : undefined;
}

/** A parser of server-sent events that come in chunks. */
class EventParser {
  private line = '';
  private data: string[] = [];
  private endsWithReturn = false;

  /** Returns the data of the events that end in this chunk. */
  push(chunk: string): string[] {
    if (chunk === '') {
      return [];
    }
    // The rest of a line ending that was cut in two
    const text = this.endsWithReturn && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    this.endsWithReturn = chunk.endsWith('\r');

    const events: string[] = [];
    const [first = '', ...others] = text.split(/\r\n|\r|\n/);
    this.line += first;
    for (const next of others) {
      if (this.line.startsWith('data:')) {
        this.data.push(this.line.slice('data:'.length).replace(/^ /, ''));
      } else if (this.line === '' && this.data.length > 0) {
        events.push(this.data.join('\n'));
        this.data = [];
      }
      this.line = next;
    }
    return events;
  }
}

/** Returns the items of all pages of a list, up to `MAX_LIST_PAGES`. */
async function fetchList(
  client: McpClient,
  method: string,
  key: string,
  params: JsonObject,
  limits: RequestLimits,
): Promise<unknown[]> {
  const items: unknown[] = [];
  const seenCursors = new Set<string>();
  let page = params;
  for (let count = 0; count < MAX_LIST_PAGES; count++) {
    const {[key]: pageItems, nextCursor} = await client.request(method, page, limits);
    if (!Array.isArray(pageItems)) {
      throw new SkillError(`${method} has an invalid answer`);
    }
    items.push(...pageItems);
    if (typeof nextCursor !== 'string' || nextCursor === '' || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    page = {...params, cursor: nextCursor};
  }
  return items;
}

interface Catalog {
  /** The skills that the model can read, each once. */
  skills: MetorialSkill[];
  /** The number of those left out as they are invalid, come twice or are too many. */
  skippedCount: number;
}

/** Returns the skills of `skills/list`. */
function parseCatalog(entries: unknown[]): Catalog {
  const skills: MetorialSkill[] = [];
  const seenUris = new Set<string>();
  let skippedCount = 0;
  for (const entry of entries) {
    const skill = parseSkill(entry);
    if (!skill || seenUris.has(skill.uri)) {
      skippedCount++;
      continue;
    }
    seenUris.add(skill.uri);
    if (isDisabled(entry)) {
      continue;
    }
    if (skills.length < MAX_SKILLS) {
      skills.push(skill);
    } else {
      skippedCount++;
    }
  }
  return {skills, skippedCount};
}

/** Returns the skills among the resources of an endpoint without `skills/list`. */
function findSkills(resources: unknown[]): Catalog {
  const found = new Map<string, {skill: MetorialSkill; files: Map<string, MetorialSkillFile>}>();
  let skippedCount = 0;
  for (const resource of resources) {
    if (!isObject(resource) || !isSkillFileUri(resource.uri)) {
      continue;
    }
    const location = parseSkillUri(resource.uri);
    const descriptions = parseDescription(resource.description);
    if (!location || !descriptions || found.has(location.uri) || found.size >= MAX_SKILLS) {
      skippedCount++;
      continue;
    }
    const {uri} = location;
    const files = new Map([
      [SKILL_FILE, {relativePath: SKILL_FILE, uri, digest: null, size: parseSize(resource.size)}],
    ]);
    const skill: MetorialSkill = {...location, ...descriptions, integrity: 'none', files};
    found.set(uri, {skill, files});
  }

  // Only now, as a file can come before its SKILL.md
  for (const resource of resources) {
    if (!isObject(resource)) {
      continue;
    }
    for (const {skill, files} of found.values()) {
      const relativePath = relativePathIn(skill.rootUri, resource.uri);
      if (
        relativePath !== undefined &&
        !files.has(relativePath) &&
        files.size < MAX_SKILL_RESOURCES
      ) {
        const uri = `${skill.rootUri}/${relativePath}`;
        files.set(relativePath, {relativePath, uri, digest: null, size: parseSize(resource.size)});
      }
    }
  }
  return {skills: [...found.values()].map(({skill}) => skill), skippedCount};
}

/** Returns the skill of an entry of `skills/list` or `skills/get`, or undefined if it is invalid. */
function parseSkill(entry: unknown): MetorialSkill | undefined {
  if (!isObject(entry) || !isObject(entry.frontmatter)) {
    return undefined;
  }
  const {frontmatter, resources} = entry;
  const location = parseSkillUri(entry.uri);
  const descriptions = parseDescription(frontmatter.description);
  if (!location || !descriptions || frontmatter.name !== location.name) {
    return undefined;
  }
  const files = resources === 'dynamic' ? resources : parseManifest(location.rootUri, resources);
  return files && {...location, ...descriptions, integrity: 'verified', files};
}

/** Returns the files of a skill by their path, or undefined if one of them is invalid. */
function parseManifest(
  rootUri: string,
  resources: unknown,
): Map<string, MetorialSkillFile> | undefined {
  if (!Array.isArray(resources) || resources.length > MAX_SKILL_RESOURCES) {
    return undefined;
  }
  const files = new Map<string, MetorialSkillFile>();
  let totalSize = 0;
  for (const resource of resources) {
    if (!isObject(resource)) {
      return undefined;
    }
    const {uri, digest} = resource;
    const relativePath = relativePathIn(rootUri, uri);
    const size = parseSize(resource.size);
    if (
      typeof uri !== 'string' ||
      relativePath === undefined ||
      files.has(relativePath) ||
      typeof digest !== 'string' ||
      !DIGEST_PATTERN.test(digest) ||
      size === null
    ) {
      return undefined;
    }
    files.set(relativePath, {relativePath, uri, digest, size});
    totalSize += size;
  }
  return files.has(SKILL_FILE) && totalSize <= MAX_SKILL_TOTAL_BYTES ? files : undefined;
}

/** Returns a child of a directory of a skill, or nothing if it is not in that skill. */
function parseDirectoryChild(child: unknown, rootUri: string): DirectoryEntry[] {
  if (!isObject(child) || typeof child.uri !== 'string') {
    return [];
  }
  const relativePath = relativePathIn(rootUri, child.uri.replace(/\/$/, ''));
  if (relativePath === undefined) {
    return [];
  }
  const isDirectory = child.mimeType === 'inode/directory' || child.uri.endsWith('/');
  return isDirectory
    ? [{relativePath: `${relativePath}/`, size: null}]
    : [{relativePath, size: parseSize(child.size)}];
}

/** Returns whether the author of a skill keeps models from using it. */
function isDisabled(entry: unknown): boolean {
  return (
    isObject(entry) &&
    isObject(entry.frontmatter) &&
    entry.frontmatter['disable-model-invocation'] === true
  );
}

function isSkillFileUri(uri: unknown): uri is string {
  return typeof uri === 'string' && uri.startsWith(SKILL_SCHEME) && uri.endsWith(`/${SKILL_FILE}`);
}

interface SkillLocation {
  uri: string;
  rootUri: string;
  skillPath: string;
  name: string;
}

/** Returns the parts of the URI of a `SKILL.md`, or undefined if it is invalid. */
function parseSkillUri(uri: unknown): SkillLocation | undefined {
  if (!isSkillFileUri(uri)) {
    return undefined;
  }
  const rootUri = uri.slice(0, -`/${SKILL_FILE}`.length);
  const skillPath = rootUri.slice(SKILL_SCHEME.length);
  const name = skillPath.split('/').at(-1) ?? '';
  const isValid = isSafePath(skillPath) && name.length <= MAX_NAME_CHARS && NAME_PATTERN.test(name);
  return isValid ? {uri, rootUri, skillPath, name} : undefined;
}

/** Returns the path of a file in a skill, or undefined if it is not in there or could be elsewhere. */
function relativePathIn(rootUri: string, uri: unknown): string | undefined {
  if (typeof uri !== 'string' || !uri.startsWith(`${rootUri}/`)) {
    return undefined;
  }
  const relativePath = uri.slice(rootUri.length + 1);
  return isSafePath(relativePath) ? relativePath : undefined;
}

/** Returns whether a path only leads down, however it is read, and has no `/` at its start or end. */
function isSafePath(path: string): boolean {
  return (
    !UNSAFE_PATH_PATTERN.test(path) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
  );
}

function parseSize(size: unknown): number | null {
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

/** Returns both forms of a description, or undefined if there is nothing to read in it. */
function parseDescription(
  text: unknown,
): {rawDescription: string; description: string} | undefined {
  if (typeof text !== 'string') {
    return undefined;
  }
  const description = cleanLine(text, MAX_DESCRIPTION_CHARS);
  return description === '' ? undefined : {rawDescription: normalizeNewlines(text), description};
}

/** Returns a text as one line of at most `maxLength`, without what could hide or reorder a part. */
function cleanLine(text: string, maxLength: number): string {
  return (
    text
      .toWellFormed()
      .replaceAll(/\p{Bidi_Control}/gu, '')
      .replaceAll(/[\p{Cc}\s]+/gu, ' ')
      .trim()
      .slice(0, maxLength)
      // The first half of a character that was cut in two
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd()
  );
}

/** Returns a text with the line endings that Pi's `parseFrontmatter` leaves. */
function normalizeNewlines(text: string): string {
  return text.replaceAll(/\r\n?/g, '\n');
}

/** Returns whether a text is the file that a skill describes, as far as the skill tells. */
function isExpectedContent(skill: MetorialSkill, relativePath: string, text: string): boolean {
  const isVerified = skill.integrity === 'verified';
  if (isVerified && skill.files !== 'dynamic') {
    const file = skill.files.get(relativePath);
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    if (file?.size !== Buffer.byteLength(text) || file.digest !== digest) {
      return false;
    }
  }
  if (relativePath !== SKILL_FILE) {
    return true;
  }

  const frontmatter = readFrontmatter(text);
  if (frontmatter?.['disable-model-invocation'] === true) {
    return false;
  }
  if (!isVerified) {
    return true;
  }
  return (
    frontmatter?.name === skill.name &&
    typeof frontmatter.description === 'string' &&
    normalizeNewlines(frontmatter.description) === skill.rawDescription
  );
}

function readFrontmatter(text: string): JsonObject | undefined {
  try {
    // Can be any YAML value, whatever its type says
    const frontmatter: unknown = parseFrontmatter(text).frontmatter;
    return isObject(frontmatter) ? frontmatter : undefined;
  } catch {
    return undefined;
  }
}

function checkFileSize(size: number): void {
  if (size > MAX_SKILL_FILE_BYTES) {
    throw new SkillError(
      `the file has ${size} bytes, more than the limit of ${MAX_SKILL_FILE_BYTES}`,
    );
  }
}

/** Returns whether the skill is known to have files in this directory. */
function isDirectoryOf({files}: MetorialSkill, path: string): boolean {
  if (files === 'dynamic' || files.has(path)) {
    return false;
  }
  return [...files.keys()].some(relativePath => relativePath.startsWith(`${path}/`));
}

/** The valid arguments of the tool. */
interface ReadRequest {
  /** The URI, path or name of a skill. */
  skill: string;
  /** The path of a file or a directory without a `/` at its end, which is empty for the root. */
  relativePath: string;
  /** Whether the path can only be that of a directory. */
  isDirectory: boolean;
  /** The first line to return, from 1. */
  offset: number;
  /** The most lines to return. */
  limit: number;
}

function parseReadRequest(params: unknown): ReadRequest {
  const {
    skill,
    path = SKILL_FILE,
    offset = 1,
    limit = MAX_TOOL_OUTPUT_LINES,
  } = isObject(params) ? params : {};
  if (typeof skill !== 'string' || skill === '') {
    throw new SkillError('skill must be a text');
  }
  if (!isPositiveInteger(offset) || !isPositiveInteger(limit)) {
    throw new SkillError('offset and limit must be positive integers');
  }
  if (path === '' || path === '.') {
    return {skill, relativePath: '', isDirectory: true, offset, limit};
  }
  const relativePath = typeof path === 'string' ? path.replace(/\/$/, '') : '';
  if (relativePath.trim() === '' || !isSafePath(relativePath)) {
    throw new SkillError('path must be relative to the skill root, without "..", escapes or "\\"');
  }
  return {skill, relativePath, isDirectory: path !== relativePath, offset, limit};
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function textResult(text: string): AgentToolResult<object> {
  return {content: [{type: 'text', text}], details: {}};
}

/** Returns the lines of a text that a request is for, as far as the limits allow, and what is left. */
function formatPage(text: string, {offset, limit}: ReadRequest): string {
  const lines = text === '' ? [] : text.split('\n');
  if (offset > Math.max(lines.length, 1)) {
    throw new SkillError(`Offset ${offset} is beyond end of file (${lines.length} lines)`);
  }
  const start = offset - 1;
  const wanted = lines.slice(start, start + Math.min(limit, MAX_TOOL_OUTPUT_LINES));
  let byteCount = 0;
  const fitting: string[] = [];
  for (const line of wanted) {
    byteCount += Buffer.byteLength(line) + 1;
    // The last line needs no line ending
    if (byteCount - 1 > MAX_TOOL_OUTPUT_BYTES) {
      break;
    }
    fitting.push(line);
  }

  const notes: string[] = [];
  const [firstLine] = wanted;
  if (firstLine !== undefined && fitting.length === 0) {
    const bytes = Buffer.from(firstLine).subarray(0, MAX_TOOL_OUTPUT_BYTES);
    // As a stream, the decoder leaves out a character that was cut
    fitting.push(new TextDecoder().decode(bytes, {stream: true}).toWellFormed());
    notes.push(`[Line ${offset} is cut after ${MAX_TOOL_OUTPUT_BYTES} bytes.]`);
  }
  const end = start + fitting.length;
  if (end < lines.length) {
    notes.push(
      `[Showing lines ${offset}-${end} of ${lines.length}. Call ${READ_METORIAL_SKILL_TOOL} with offset=${end + 1} to read more.]`,
    );
  }
  const page = fitting.join('\n');
  return notes.length > 0 ? `${page}\n\n${notes.join('\n')}` : page;
}

/** Returns the end of the answer with a `SKILL.md`, which lists the other files if there are some. */
function formatSupportingFiles({files}: MetorialSkill): string {
  if (files === 'dynamic' || files.size <= 1) {
    return '';
  }
  const paths = [...files.keys()].filter(path => path !== SKILL_FILE).sort();
  const lines = paths.slice(0, MAX_FOOTER_FILES).map(path => `- ${path}`);
  if (paths.length > MAX_FOOTER_FILES) {
    lines.push(`… ${paths.length - MAX_FOOTER_FILES} more`);
  }
  return `\n\n[Supporting files of this skill, to pass as path:]\n${lines.join('\n')}`;
}

interface DirectoryEntry {
  /** The path within the skill, which ends with `/` for a directory. */
  relativePath: string;
  size: number | null;
}

/** Returns a line for each direct child of the directory with this prefix. */
function formatDirectory(prefix: string, entries: DirectoryEntry[]): string {
  const lines = new Set<string>();
  for (const {relativePath, size} of entries) {
    if (!relativePath.startsWith(prefix)) {
      continue;
    }
    const [name = '', ...rest] = relativePath.slice(prefix.length).split('/');
    if (name === '') {
      continue;
    }
    const path = `${prefix}${name}`;
    if (rest.length > 0) {
      lines.add(`${path}/`);
    } else {
      lines.add(size === null ? path : `${path} (${size} bytes)`);
    }
  }
  return lines.size > 0 ? [...lines].sort().join('\n') : '(empty directory)';
}

/** Returns the list of the skills for the prompt. */
function renderSkills(skills: MetorialSkill[]): string {
  const introduction = [
    "The following skills are served by this workspace's Metorial endpoint.",
    `Use the ${READ_METORIAL_SKILL_TOOL} tool to load a skill when the task matches its description.`,
    "Pass the skill's id (or name when unique) and an optional relative path to read supporting files.",
  ].join('\n');
  const items = skills.map(({skillPath, name, description}) =>
    [
      '  <skill>',
      `    <id>${escapeXml(skillPath)}</id>`,
      `    <name>${escapeXml(name)}</name>`,
      `    <description>${escapeXml(description)}</description>`,
      '  </skill>',
    ].join('\n'),
  );
  return renderList(introduction, 'skills', items);
}

/** Returns the list of the agents for the prompt, from their descriptions by their name. */
function renderAgents(agents: ReadonlyMap<string, string | undefined>): string {
  const introduction = [
    "The following agents come with the skills of this workspace's Metorial endpoint.",
    'Pass the name of one as subagent_type to the subagent tool to start it.',
  ].join('\n');
  // They load in any order
  const items = [...agents.keys()].sort().map(name => {
    const description = agents.get(name);
    return description === undefined ? `- ${name}` : `- ${name}: ${escapeXml(description)}`;
  });
  return renderList(introduction, 'agents', items);
}

/** Returns a section of the prompt with these items, without the last ones if it would be too long. */
function renderList(introduction: string, kind: 'skills' | 'agents', items: string[]): string {
  const end = `\n</available_metorial_${kind}>`;
  const omission = (count: number) =>
    `\nOmitted ${count} additional Metorial ${kind} due to prompt size limit.`;
  const maxLength = MAX_PROMPT_SECTION_CHARS - end.length - omission(items.length).length;

  let text = `${introduction}\n\n<available_metorial_${kind}>`;
  let count = 0;
  for (const item of items) {
    const longer = `${text}\n${item}`;
    if (longer.length > maxLength) {
      break;
    }
    text = longer;
    count++;
  }
  const omittedCount = items.length - count;
  return `${text}${end}${omittedCount > 0 ? omission(omittedCount) : ''}`;
}

/** Escapes a text as Pi does for its own skills. */
function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
