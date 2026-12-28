import {ReplaceUserSettingsRequestSchema, type UserSettingsResponse} from '@sofa/contract';
import {Hono} from 'hono';
import type {Database} from './database.ts';
import {requireUser, type UserEnv} from './identity.ts';
import {invalidBody, readBody} from './request-body.ts';
import {findSettings, replaceSettings} from './user-store.ts';

/** Returns the routes that read and replace the settings of the user who asks. */
export function createSettingsRoutes(database: Database): Hono<UserEnv> {
  const app = new Hono<UserEnv>();
  app.use(requireUser);

  app.get('/', async c => {
    const {id, login, name} = c.get('user');
    const settings = await findSettings(database, id);
    return c.json({user: {login, name}, settings} satisfies UserSettingsResponse);
  });

  app.put('/', async c => {
    const body = await readBody(c, ReplaceUserSettingsRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid settings', body.errors);
    }
    const {id, login, name} = c.get('user');
    await replaceSettings(database, id, body.value);
    return c.json({user: {login, name}, settings: body.value} satisfies UserSettingsResponse);
  });

  return app;
}
