import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {json} from 'node:stream/consumers';
import {
  type BuildLogPart,
  BuildLogPartSchema,
  type BuildResult,
  BuildResultSchema,
  type KeptOnMac,
  type MacBuild,
} from '@sofa/contract';

/** The API as `sofa-mac` sees it, which gives it the builds in `line`. */
export class FakeApi {
  readonly url: string;
  readonly line: Array<{build: MacBuild; source: Buffer}> = [];
  /** The builds that must stop, or whose files the API no longer has. */
  readonly cancelled = new Set<string>();
  readonly logParts = new Map<string, BuildLogPart[]>();
  readonly results = new Map<string, BuildResult>();
  kept: KeptOnMac = {workspaces: [], builds: []};
  /** Whether all requests fail. */
  isDown = false;
  /** Whether it refuses all parts of logs. */
  refusesLogs = false;
  private readonly server: Server;

  private constructor(server: Server) {
    this.server = server;
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    this.url = `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  static async start(): Promise<FakeApi> {
    const server = createServer(async (request, response) => {
      const body = request.method === 'POST' ? await json(request) : undefined;
      const [status, answer] = await api.answer(request.url ?? '', body);
      response.writeHead(status);
      response.end(answer instanceof Buffer ? answer : answer && JSON.stringify(answer));
    });
    server.listen(0, 'localhost');
    await once(server, 'listening');
    const api = new FakeApi(server);
    return api;
  }

  /** Returns the log of a build, without what was sent twice. */
  logOf(id: string): string {
    let text = '';
    for (const part of this.logParts.get(id) ?? []) {
      text += part.text.slice(Math.max(0, text.length - part.offset));
    }
    return text;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private async answer(url: string, body: unknown): Promise<[number, (object | Buffer)?]> {
    const [, route = '', id = '', action] = /^\/mac\/(\w+)\/?([\w-]*)\/?(\w*)/.exec(url) ?? [];
    if (this.isDown) {
      return [503];
    }
    if (route === 'keep') {
      return [200, this.kept];
    }
    if (route === 'next') {
      const [next] = this.line;
      if (next) {
        return [200, next.build];
      }
      await new Promise(resolve => {
        setTimeout(resolve, 10);
      });
      return [204];
    }
    if (action === 'source') {
      const {source} = this.line.shift() ?? {};
      return this.cancelled.has(id) || !source ? [404] : [200, source];
    }
    if (action === 'log') {
      if (this.refusesLogs) {
        return [400];
      }
      const parts = this.logParts.get(id) ?? [];
      this.logParts.set(id, [...parts, BuildLogPartSchema.parse(body)]);
      return [200, {cancelled: this.cancelled.has(id)}];
    }
    this.results.set(id, BuildResultSchema.parse(body));
    return [200, {ok: true}];
  }
}
