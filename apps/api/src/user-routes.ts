import {ReplaceUserSettingsRequestSchema, type UserSettingsResponse} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import type {IdentityEnv} from './identity.ts';
import {invalidBody, readBody} from './request-body.ts';
import {findSettings, replaceSettings} from './user-store.ts';

/** Returns the routes that read and replace the settings of the user who asks. */
export function createSettingsRoutes(database: Database): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();

  app.get('/', async c => {
    const user = c.get('user');
    if (!user) {
      return userRequired(c);
    }
    const {id, login, name} = user;
    const settings = (await findSettings(database, id)) ?? {};
    return c.json({user: {login, name}, settings} satisfies UserSettingsResponse);
  });

  app.put('/', async c => {
    const user = c.get('user');
    if (!user) {
      return userRequired(c);
    }
    const body = await readBody(c, ReplaceUserSettingsRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid settings', body.errors);
    }
    const {id, login, name} = user;
    await replaceSettings(database, id, body.value);
    return c.json({user: {login, name}, settings: body.value} satisfies UserSettingsResponse);
  });

  return app;
}

function userRequired(c: Context) {
  const message = 'Tailscale did not say who you are. Settings belong to a user';
  return c.json(errorEnvelope('USER_REQUIRED', message), 403);
}
