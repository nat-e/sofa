import {type User, type UserSettings, UserSettingsSchema} from '@sofa/contract';
import type {Database} from './database.ts';

/** The most dev tools to install in a prepared copy. */
const MAX_PREPARED_DEV_TOOLS = 200;

/** A user in the database. */
export interface StoredUser extends User {
  id: string;
}

/**
 * Returns the stored user with this login. Creates them if there is none, and changes their name if they
 * have another one.
 *
 * @throws {DatabaseUnavailableError}
 */
export function identifyUser(database: Database, {login, name}: User): Promise<StoredUser> {
  return database.run(async client => {
    const users = client.orm.public.User;
    const known = await users.where({tailscaleLogin: login}).select('id', 'name').first();
    if (known?.name === name) {
      return {id: known.id, login, name};
    }
    // In one statement, as two first requests can come at once
    const {id} = await users.select('id').upsert({
      create: {tailscaleLogin: login, name},
      update: {name},
      conflictOn: ['tailscaleLogin'],
    });
    return {id, login, name};
  });
}

/**
 * Returns the settings of the user with this ID, as they wrote them, or null if there is no such user.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findSettings(
  database: Database,
  userId: string,
): Promise<UserSettings | null> {
  const user = await database.run(client =>
    client.orm.public.User.where({id: userId}).select('settings').first(),
  );
  return user && UserSettingsSchema.parse(user.settings);
}

/**
 * Replaces the settings of the user with this ID.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function replaceSettings(
  database: Database,
  userId: string,
  settings: UserSettings,
): Promise<void> {
  await database.run(client =>
    client.orm.public.User.where({id: userId}).updateAndCount({settings}),
  );
}

/**
 * Returns the different dev tools of all users, 200 at most, those of the oldest users first.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listDevTools(database: Database): Promise<string[]> {
  const users = await database.run(async client =>
    client.orm.public.User.select('settings')
      .orderBy([user => user.createdAt.asc(), user => user.id.asc()])
      .all(),
  );
  const tools = users.flatMap(({settings}) => UserSettingsSchema.parse(settings).devTools ?? []);
  return [...new Set(tools)].slice(0, MAX_PREPARED_DEV_TOOLS);
}
