import type {User} from '@sofa/contract';
import type {MiddlewareHandler} from 'hono';
import {defineMiddleware} from 'hono/handler';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {identifyUser, type StoredUser} from './user-store.ts';

/** The most characters of a login or a name. */
const MAX_LENGTH = 256;

/** The variables of the requests that `requestIdentity` has seen. */
export interface IdentityEnv {
  Variables: {
    /** The user who sent the request, or null if nobody did, such as for the gateway. */
    user: StoredUser | null;
  };
}

/** The variables of the requests that `requireUser` has let through. */
export interface UserEnv {
  Variables: {
    /** The user who sent the request. */
    user: StoredUser;
  };
}

/**
 * Returns the middleware that finds out who sends a request, and stores them if they are new. Trusts the
 * headers of Tailscale Serve, which replaces those of its clients: nothing else but the gateway may reach
 * the listener.
 */
export function requestIdentity(database: Database): MiddlewareHandler<IdentityEnv> {
  return defineMiddleware<IdentityEnv>(async (c, next) => {
    const user = readUser(
      c.req.header('tailscale-user-login'),
      c.req.header('tailscale-user-name'),
    );
    c.set('user', user && (await identifyUser(database, user)));
    return next();
  });
}

/** Rejects the requests of nobody, for what belongs to a user. */
export const requireUser = defineMiddleware<UserEnv>(async (c, next) => {
  // `requestIdentity` can have set it to null
  if (!c.get('user')) {
    const message = 'Tailscale did not say who you are, and this belongs to a user';
    return c.json(errorEnvelope('USER_REQUIRED', message), 403);
  }
  return next();
});

/** Returns the user that Tailscale's headers describe, or null without a valid login. */
function readUser(loginHeader?: string, nameHeader?: string): User | null {
  const login = readText(loginHeader)?.toLowerCase();
  return login === undefined ? null : {login, name: readText(nameHeader) ?? login};
}

/** Returns the text of a header, or undefined if it is missing or not a short line. */
function readText(header = ''): string | undefined {
  const text = decodeWords(header).trim();
  return text !== '' && text.length <= MAX_LENGTH && !/\p{Cc}/u.test(text) ? text : undefined;
}

/** Decodes the words of RFC 2047 in a header, in the form in which Tailscale writes text beyond ASCII. */
function decodeWords(header: string): string {
  return (
    header
      // A long text has several words, and the space between them is not part of it
      .replaceAll(/\?=\s+=\?utf-8\?q\?/gi, '')
      .replaceAll(/=\?utf-8\?q\?([^?]*)\?=/gi, (_word, text: string) => {
        const bytes = text
          .replaceAll('_', ' ')
          .replaceAll(/=([0-9a-f]{2})/gi, (_byte, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
          );
        return Buffer.from(bytes, 'latin1').toString('utf8');
      })
  );
}
