import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer, type IncomingHttpHeaders, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';

interface JsonObject {
  [key: string]: unknown;
}

/** A request that the server got. */
interface Received {
  /** The JSON-RPC method, or `DELETE`. */
  method: string;
  params: JsonObject;
  headers: IncomingHttpHeaders;
}

/** Answers a JSON-RPC method with its result, or throws a `FakeRpcError`. */
type MethodHandler = (params: JsonObject) => unknown;

/** Makes the server answer with a JSON-RPC error. */
export class FakeRpcError extends Error {
  readonly code: number;

  constructor(code: number) {
    super('secret detail');
    this.code = code;
  }
}

/** A skill, as its files by their path. */
export interface FakeSkill {
  uri: string;
  files: Record<string, string>;
  /** The fields besides the name and the description. */
  frontmatter?: JsonObject;
  description?: string;
  isDynamic?: boolean;
}

/** An MCP server with skills, which answers as Metorial does through `sofa-agent`. */
export class FakeMcpServer {
  readonly requests: Received[] = [];
  readonly handlers = new Map<string, MethodHandler>();
  /** Takes over the answer to a request, if it returns true. */
  intercept: (request: Received, response: ServerResponse, id: unknown) => boolean = () => false;
  capabilities: JsonObject = {
    resources: {},
    extensions: {'io.modelcontextprotocol/skills': {}},
  };
  isStreaming = false;
  /** The session that the server knows. */
  sessionId = 'session-1';
  private skills: FakeSkill[] = [];
  private readonly server = createServer(async (request, response) => {
    const body = await text(request);
    const {id, method, params = {}} = body === '' ? {method: 'DELETE'} : JSON.parse(body);
    const received = {method, params, headers: request.headers};
    this.requests.push(received);
    if (this.intercept(received, response, id)) {
      return;
    }
    if (method === 'DELETE' || id === undefined) {
      response.writeHead(method === 'DELETE' ? 200 : 202).end();
      return;
    }
    if (method !== 'initialize' && request.headers['mcp-session-id'] !== this.sessionId) {
      response.writeHead(404).end();
      return;
    }
    this.reply(response, id, method, params);
  });

  constructor() {
    this.handlers.set('initialize', () => ({
      protocolVersion: '2025-11-25',
      capabilities: this.capabilities,
      serverInfo: {name: 'fake', version: '1'},
    }));
    this.handlers.set('skills/list', () => ({skills: this.skills.map(skill => skillEntry(skill))}));
    this.handlers.set('skills/get', ({uri}) => {
      const skill = this.skills.find(candidate => candidate.uri === uri);
      if (!skill) {
        throw new FakeRpcError(-32602);
      }
      return {skill: skillEntry(skill)};
    });
    this.handlers.set('resources/read', ({uri}) => {
      for (const skill of this.skills) {
        for (const [path, content] of Object.entries(skill.files)) {
          if (uri === `${rootOf(skill)}/${path}`) {
            return {contents: [{uri, mimeType: 'text/markdown', text: content}]};
          }
        }
      }
      throw new FakeRpcError(-32602);
    });
  }

  /** Listens on a port of its own, and returns the URL. */
  async listen(): Promise<string> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server on a port has an AddressInfo
    const {port} = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/mcp`;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  serve(...skills: FakeSkill[]): void {
    this.skills = skills;
  }

  /** Returns the methods of the requests so far, in order. */
  methods(): string[] {
    return this.requests.map(({method}) => method);
  }

  count(method: string): number {
    return this.methods().filter(name => name === method).length;
  }

  private reply(response: ServerResponse, id: unknown, method: string, params: JsonObject): void {
    let answer: JsonObject;
    try {
      const handler = this.handlers.get(method);
      if (!handler) {
        throw new FakeRpcError(-32601);
      }
      answer = {result: handler(params)};
    } catch (error) {
      if (!(error instanceof FakeRpcError)) {
        throw error;
      }
      answer = {error: {code: error.code, message: error.message}};
    }
    const json = JSON.stringify({jsonrpc: '2.0', id, ...answer});
    const headers = method === 'initialize' ? {'mcp-session-id': this.sessionId} : {};
    if (this.isStreaming) {
      response.writeHead(200, {...headers, 'content-type': 'text/event-stream'});
      response.end(`event: message\ndata: ${json}\n\n`);
    } else {
      response.writeHead(200, {...headers, 'content-type': 'application/json'}).end(json);
    }
  }
}

/** Returns a skill with this path, whose `SKILL.md` has valid frontmatter. */
export function fakeSkill(
  skillPath: string,
  files: Record<string, string> = {},
  description = `Use ${skillPath}`,
): FakeSkill {
  const name = skillPath.split('/').at(-1);
  const skillFile = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n`;
  return {
    uri: `skill://${skillPath}/SKILL.md`,
    description,
    files: {'SKILL.md': skillFile, ...files},
  };
}

/** Returns the entry of a skill in `skills/list`. */
export function skillEntry(skill: FakeSkill) {
  const {uri, files, description, frontmatter, isDynamic} = skill;
  return {
    uri,
    frontmatter: {name: rootOf(skill).split('/').at(-1), description, ...frontmatter},
    resources: isDynamic
      ? 'dynamic'
      : Object.entries(files).map(([path, content]) => ({
          uri: `${rootOf(skill)}/${path}`,
          digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
          size: Buffer.byteLength(content),
        })),
  };
}

function rootOf({uri}: FakeSkill): string {
  return uri.slice(0, -'/SKILL.md'.length);
}
