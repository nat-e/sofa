import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import {type ProviderId, ProviderIdSchema} from '@sofa/contract';
import {TOKEN_URLS} from '@sofa/contract/oauth';
import {vi} from 'vitest';

/** A request for tokens that reached a provider. */
export interface TokenRequest {
  provider: ProviderId;
  contentType: string | undefined;
  body: string;
}

/** An answer of a provider: its status and body, which is sent as JSON unless it is a text. */
export type TokenAnswer = [status: number, body: unknown, headers?: Record<string, string>];

/** The providers' token endpoints on a local port, which `fetch` reaches at their real URLs. */
export class FakeOAuth {
  /** The requests so far. */
  readonly requests: TokenRequest[] = [];
  /** Answers a request for tokens. By default, each answer has new tokens. */
  answer: (request: TokenRequest) => TokenAnswer | Promise<TokenAnswer> = ({provider}) =>
    this.tokens(provider);
  private readonly server: Server;

  private constructor() {
    this.server = createServer(async (message, response) => {
      const provider = ProviderIdSchema.parse(message.url?.slice(1));
      const contentType = message.headers['content-type'];
      const request = {provider, contentType, body: await text(message)};
      this.requests.push(request);
      const [status, body, headers] = await this.answer(request);
      response.writeHead(status, headers);
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  }

  /** Starts the endpoints, and sends the requests of `fetch` there until `close`. */
  static async start(): Promise<FakeOAuth> {
    const oauth = new FakeOAuth();
    oauth.server.listen(0, '127.0.0.1');
    await once(oauth.server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    const {port} = oauth.server.address() as AddressInfo;
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const provider = ProviderIdSchema.options.find(id => TOKEN_URLS[id] === url);
      if (!provider) {
        throw new Error(`Unexpected request to ${url}`);
      }
      return realFetch(`http://127.0.0.1:${port}/${provider}`, init);
    });
    return oauth;
  }

  /** Returns an answer with tokens, numbered by the requests so far, and these fields. */
  tokens(provider: ProviderId, fields: object = {}): TokenAnswer {
    const count = this.requests.length;
    const body = {
      access_token: `new-access-${count}`,
      refresh_token: `new-refresh-${count}`,
      expires_in: 28_800,
      ...(provider === 'openai' ? {scope: 'openid chatgpt.tokens.use.direct'} : {}),
      ...fields,
    };
    return [200, body];
  }

  close(): void {
    vi.mocked(globalThis.fetch).mockRestore();
    this.server.close();
    this.server.closeAllConnections();
  }
}
