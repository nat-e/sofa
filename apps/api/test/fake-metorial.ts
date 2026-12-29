import {once} from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';

/** A request that reached Metorial. */
export interface MetorialRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Metorial on a local port. */
export class FakeMetorial {
  /** The token that its endpoints take. */
  static readonly TOKEN = 'metorial-secret';

  /** The requests so far whose body has arrived. */
  readonly requests: MetorialRequest[] = [];
  /** Answers a request, by default with an empty JSON object. */
  answer: (response: ServerResponse) => void = response => {
    response.writeHead(200, {'content-type': 'application/json'}).end('{}');
  };
  /** Sees a request before its body has arrived. Does nothing by default. */
  onStart: (request: IncomingMessage) => void = () => undefined;
  private readonly server: Server;

  private constructor() {
    this.server = createServer(async (request, response) => {
      const {method = '', url = '', headers} = request;
      this.onStart(request);
      const body = await text(request).catch(() => null);
      if (body === null) {
        // The API has left
        return;
      }
      this.requests.push({method, url, headers, body});
      this.answer(response);
    });
  }

  static async start(): Promise<FakeMetorial> {
    const metorial = new FakeMetorial();
    metorial.server.listen(0, '127.0.0.1');
    await once(metorial.server, 'listening');
    return metorial;
  }

  get origin(): string {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** The variables that make the API use it. */
  get env(): NodeJS.ProcessEnv {
    return {METORIAL_URL: this.origin, METORIAL_MCP_TOKEN: FakeMetorial.TOKEN};
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}
