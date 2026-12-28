import {type GitHubLoginResponse, SaveGitHubLoginRequestSchema} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import {GitHubApiError} from './github.ts';
import type {GitHubLogins} from './github-logins.ts';
import {type IdentityEnv, userRequired} from './identity.ts';
import {invalidBody, readBody} from './request-body.ts';

/** Returns the routes that read, store and delete the login to GitHub of the user who asks. */
export function createGitHubLoginRoutes(logins: GitHubLogins | null): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();
  if (!logins) {
    app.all('*', c => {
      const message = 'Sofa has no GitHub App, or no key for logins (SOFA_TOKEN_ENCRYPTION_KEY)';
      return c.json(errorEnvelope('GITHUB_NOT_CONFIGURED', message), 503);
    });
    return app;
  }

  const answer = (c: Context, login: GitHubLoginResponse['login']) =>
    c.json({clientId: logins.clientId, login} satisfies GitHubLoginResponse);

  app.get('/', async c => {
    const user = c.get('user');
    return user ? answer(c, await logins.find(user.id)) : userRequired(c);
  });

  app.put('/', async c => {
    const user = c.get('user');
    if (!user) {
      return userRequired(c);
    }
    const body = await readBody(c, SaveGitHubLoginRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid login', body.errors);
    }
    try {
      return answer(c, await logins.save(user.id, body.value));
    } catch (error) {
      if (error instanceof GitHubApiError) {
        return c.json(errorEnvelope('GITHUB_API_ERROR', error.message), 502);
      }
      throw error;
    }
  });

  app.delete('/', async c => {
    const user = c.get('user');
    if (!user) {
      return userRequired(c);
    }
    await logins.remove(user.id);
    return answer(c, null);
  });

  return app;
}
