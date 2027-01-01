import type {User} from '@sofa/contract';
import type {Hono} from 'hono';
import {expect, vi} from 'vitest';
import type {GitHubClient} from '../src/github-request.ts';

/** The OAuth client of Sofa in the tests. */
export const CLIENT: GitHubClient = {id: 'client-id', secret: 'secret-client'};

/** The requests to GitHub, with their method and address. */
export const TOKENS = 'POST https://github.com/login/oauth/access_token';
export const NARROW = 'POST https://api.github.com/applications/client-id/token/scoped';
export const END = 'DELETE https://api.github.com/applications/client-id/grant';
export const ACCOUNT = 'GET https://api.github.com/user';
export const APP_TOKEN = 'POST https://api.github.com/app/installations/2/access_tokens';

/** A request that reached GitHub. */
interface Sent {
  request: string;
  init: RequestInit;
  /** The fields of its JSON or form. */
  body: Record<string, unknown>;
}

type Answer = () => Response | Promise<Response>;

/** GitHub in place of `fetch`, until the test ends its stubs. */
export class FakeGitHub {
  /** The requests so far, which a test can empty. */
  sent: Sent[] = [];
  /** The answers, by request. By default, all work, and tokens are numbered by their requests. */
  readonly answers: Record<string, Answer> = {
    [ACCOUNT]: () => Response.json({id: 42, login: 'ada-l'}),
    [TOKENS]: () => tokensAnswer(this.requestsOf(TOKENS).length),
    [NARROW]: () => credentialAnswer(`secret-user-${this.requestsOf(NARROW).length}`, 200),
    [APP_TOKEN]: () => credentialAnswer('secret-app', 201),
    [END]: () => new Response(null, {status: 204}),
  };

  constructor() {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      // Another server must not get a secret, and no request can hang
      expect(init).toMatchObject({redirect: 'error', signal: expect.any(AbortSignal)});
      const request = `${init.method} ${url}`;
      const {body} = init;
      const fields = body instanceof URLSearchParams ? Object.fromEntries(body) : null;
      this.sent.push({request, init, body: fields ?? JSON.parse(String(body ?? '{}'))});
      const answer = this.answers[request];
      if (!answer) {
        throw new Error(`Unexpected request: ${request}`);
      }
      return answer();
    });
  }

  requestsOf(request: string): Sent[] {
    return this.sent.filter(({request: other}) => other === request);
  }

  /** Answers a request only once the result is called. */
  hold(request: string): () => void {
    const {promise, resolve} = Promise.withResolvers<void>();
    const answer = this.answers[request];
    this.answers[request] = async () => {
      await promise;
      return answer?.() ?? Response.error();
    };
    return resolve;
  }

  /**
   * Signs a user in through the pages of `app`, with the tokens `secret-access-0` and `secret-refresh-0`.
   * The access token lasts this many minutes, and has expired if that is 0. Leaves no trace here.
   */
  async signIn(app: Hono, user: User, minutes = 480): Promise<void> {
    const {sent} = this;
    const answer = this.answers[TOKENS];
    // Sofa takes a minute off
    this.answers[TOKENS] = () => tokensAnswer(0, minutes * 60 + (minutes > 0 ? 60 : 1));
    this.sent = [];
    const response = await finishSignIn(app, user, await startSignIn(app, user));
    expect(response.status).toBe(200);
    this.answers[TOKENS] = answer ?? (() => Response.error());
    this.sent = sent;
  }
}

/** Starts a sign-in to GitHub, and returns the parameters that it gets. */
export async function startSignIn(app: Hono, user: User): Promise<URLSearchParams> {
  const response = await app.request('/login/github', {headers: headersOf(user)});
  expect(response.status).toBe(302);
  return new URL(response.headers.get('location') ?? '').searchParams;
}

/** Comes back from GitHub with a code, to the address that the sign-in gave it. */
export async function finishSignIn(
  app: Hono,
  user: User | null,
  signIn: URLSearchParams,
): Promise<Response> {
  const url = new URL(signIn.get('redirect_uri') ?? '');
  url.search = new URLSearchParams({
    code: 'secret-code',
    state: signIn.get('state') ?? '',
  }).toString();
  return app.request(url.href, {headers: headersOf(user)});
}

/** Returns the headers that Tailscale adds to the requests of a user, or to those of nobody. */
export function headersOf(user: User | null): Record<string, string> {
  return user ? {'tailscale-user-login': user.login, 'tailscale-user-name': user.name} : {};
}

function tokensAnswer(count: number, expiresInSec = 28_800): Response {
  return Response.json({
    access_token: `secret-access-${count}`,
    refresh_token: `secret-refresh-${count}`,
    expires_in: expiresInSec,
  });
}

/** Returns the answer with a token for some repos, which lasts 8 hours. */
function credentialAnswer(token: string, status: number): Response {
  const expiresAt = new Date(Date.now() + 8 * 60 * 60_000).toISOString();
  return Response.json({token, expires_at: expiresAt}, {status});
}
