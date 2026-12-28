import {type GitHubLoginResponse, SaveGitHubLoginRequestSchema} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import {GitHubApiError} from './github.ts';
import type {GitHubLogins} from './github-logins.ts';
import {requireUser, type UserEnv} from './identity.ts';
import {invalidBody, readBody} from './request-body.ts';

/** Returns the routes that read, store and delete the login to GitHub of the user who asks. */
export function createGitHubLoginRoutes(logins: GitHubLogins | null): Hono<UserEnv> {
  const app = new Hono<UserEnv>();
  if (!logins) {
    app.all('*', c => {
      const message = 'Sofa has no GitHub App, or no key for logins (SOFA_TOKEN_ENCRYPTION_KEY)';
      return c.json(errorEnvelope('GITHUB_NOT_CONFIGURED', message), 503);
    });
    return app;
  }

  const answer = (c: Context, login: GitHubLoginResponse['login']) =>
    c.json({clientId: logins.clientId, login} satisfies GitHubLoginResponse);

  app.use(requireUser);

  app.get('/', async c => answer(c, await logins.find(c.get('user').id)));

  app.put('/', async c => {
    const body = await readBody(c, SaveGitHubLoginRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid login', body.errors);
    }
    try {
      return answer(c, await logins.save(c.get('user').id, body.value));
    } catch (error) {
      if (error instanceof GitHubApiError) {
        return c.json(errorEnvelope('GITHUB_API_ERROR', error.message), 502);
      }
      throw error;
    }
  });

  app.delete('/', async c => {
    await logins.remove(c.get('user').id);
    return answer(c, null);
  });

  return app;
}
