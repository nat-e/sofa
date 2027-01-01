import type {LoginListResponse, LoginStatus} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {html} from 'hono/html';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';
import {requestIdentity, requireUser, type UserEnv} from './identity.ts';
import {log} from './log.ts';
import {
  LoginRefusedError,
  LoginUnavailableError,
  UnknownSignInError,
  type UserLogins,
} from './user-logins.ts';

/** The path that services send browsers back to, before the key of the service. */
export const CALLBACK_PATH = '/login/callback';

const PAGE_HEADERS = {
  'Cache-Control': 'no-store',
  // The address of a callback has a code
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/**
 * Returns the origin in `SOFA_PRIVATE_URL`, where browsers reach the private listener.
 *
 * @throws {Error} If it is missing or has more than an origin. The message never contains it.
 */
export function parsePrivateUrl(value = ''): string {
  const url = URL.parse(value);
  // Without TLS, browsers do not say which website a request comes from
  const isSecure =
    url?.protocol === 'https:' || (url?.protocol === 'http:' && url.hostname === 'localhost');
  if (!isSecure || url.href !== `${url.origin}/`) {
    throw new Error(
      'Invalid SOFA_PRIVATE_URL: it must be the https address of the private listener, such as https://sofa.example, without a path',
    );
  }
  return url.origin;
}

interface LoginPagesOptions {
  database: Database;
  userLogins: UserLogins;
  /** Whether users can sign in to GitHub. */
  hasGitHub: boolean;
}

/** Returns the pages where users sign in to services in their browser. */
export function createLoginPages({
  database,
  userLogins,
  hasGitHub,
}: LoginPagesOptions): Hono<UserEnv> {
  const app = new Hono<UserEnv>();

  app.use(async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(PAGE_HEADERS)) {
      c.header(name, value);
    }
  });
  app.onError((error, c) => {
    log.error('Sign-in page failed', {path: c.req.path, error});
    return page(c, 500, 'Something went wrong in Sofa. Try again later.');
  });
  app.use(requestIdentity(database), async (c, next) => {
    // `requestIdentity` can have set it to null
    if (!c.get('user')) {
      const message = 'Tailscale did not say who you are. Open this page from your own device.';
      return page(c, 403, message);
    }
    return next();
  });

  app.get('/github', async c => {
    if (!hasGitHub) {
      return page(c, 503, 'Sofa has no GitHub App.');
    }
    return startSignIn(c, userLogins, GITHUB_SERVICE, 'GitHub');
  });

  app.get('/callback/:key', async c => {
    const {id: userId} = c.get('user');
    const answer = new URL(c.req.url).searchParams;
    try {
      await userLogins.finishSignIn(userId, c.req.param('key'), answer);
    } catch (error) {
      if (error instanceof UnknownSignInError) {
        return page(c, 400, 'This sign-in is not yours, or has ended. Start again.');
      }
      return failedPage(c, error);
    }
    return page(c, 200, 'You are signed in. You can close this page.');
  });

  return app;
}

/** Sends the browser to the page of a service, which has this name for users. */
async function startSignIn(
  c: Context<UserEnv>,
  userLogins: UserLogins,
  service: string,
  label: string,
): Promise<Response> {
  if (!isStartedByUser(c)) {
    return page(
      c,
      200,
      `Do you want to sign in to ${label}?`,
      html`<p><a href="${c.req.path}">Continue</a></p>`,
    );
  }
  try {
    return c.redirect(await userLogins.startSignIn(c.get('user').id, service));
  } catch (error) {
    return failedPage(c, error);
  }
}

/** Returns whether the user asked for a page, and not another website, or a browser that guesses. */
function isStartedByUser(c: Context): boolean {
  const isPrefetch = ['sec-purpose', 'purpose', 'x-moz'].some(name =>
    c.req.header(name)?.includes('prefetch'),
  );
  // Previews can be on the same site as Sofa, so that is another website too
  return !isPrefetch && ['none', 'same-origin'].includes(c.req.header('sec-fetch-site') ?? 'none');
}

/** Returns the page about a service that refused a sign-in or does not answer, or throws other errors. */
function failedPage(c: Context<UserEnv>, error: unknown): Promise<Response> {
  const isRefused = error instanceof LoginRefusedError;
  if (!isRefused && !(error instanceof LoginUnavailableError)) {
    throw error;
  }
  const {path} = c.req;
  log.warn('Sign-in failed', {path, userId: c.get('user').id, reason: error.message});
  return isRefused
    ? page(c, 400, 'The sign-in was refused or cancelled. Start again.')
    : page(c, 502, 'The service does not answer as it should. Start again later.');
}

/** Returns a page with a message, and more below it. */
async function page(
  c: Context,
  status: 200 | 400 | 403 | 500 | 502 | 503,
  message: string,
  more: ReturnType<typeof html> | '' = '',
): Promise<Response> {
  return c.html(
    html`<!doctype html>
      <html lang="en">
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width" />
        <title>Sofa</title>
        <p>${message}</p>
        ${more}
      </html>`,
    status,
  );
}

interface LoginRoutesOptions {
  userLogins: UserLogins;
  /** Whether users can sign in to GitHub. */
  hasGitHub: boolean;
  /** The origin of the pages of `createLoginPages`. */
  privateUrl: string;
}

/** Returns the routes that list and delete the logins of the user who asks. */
export function createLoginRoutes({
  userLogins,
  hasGitHub,
  privateUrl,
}: LoginRoutesOptions): Hono<UserEnv> {
  const app = new Hono<UserEnv>();
  app.use(requireUser);

  const findGitHubStatus = async (userId: string): Promise<LoginStatus> => {
    const login = (await userLogins.list(userId)).find(({service}) => service === GITHUB_SERVICE);
    const savedStatus = login?.needsLogin ? 'needs_login' : 'ready';
    return {
      service: 'github',
      project: null,
      account: login?.accountName ?? null,
      status: login ? savedStatus : 'not_configured',
      loginUrl: `${privateUrl}/login/github`,
    };
  };

  app.get('/', async c => {
    const logins = hasGitHub ? [await findGitHubStatus(c.get('user').id)] : [];
    return c.json({logins} satisfies LoginListResponse);
  });

  app.delete('/github', async c => {
    if (!hasGitHub) {
      return c.json(errorEnvelope('GITHUB_NOT_CONFIGURED', 'Sofa has no GitHub App'), 503);
    }
    const userId = c.get('user').id;
    await userLogins.remove(userId, GITHUB_SERVICE);
    return c.json((await findGitHubStatus(userId)) satisfies LoginStatus);
  });

  return app;
}
