import {type User, type UserSettings, UserSettingsSchema} from '@sofa/contract';
import type {Database} from './database.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';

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
 * Returns the settings of the user with this ID, as they wrote them.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findSettings(database: Database, userId: string): Promise<UserSettings> {
  const user = await database.run(client =>
    client.orm.public.User.where({id: userId}).select('settings').first(),
  );
  return UserSettingsSchema.parse(user?.settings ?? {});
}

/**
 * Returns the user with this ID, and the settings for their workspaces. Their commits are by default from
 * their account on GitHub, so that it shows them as theirs, or else from their login on Tailscale.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspaceUser(
  database: Database,
  userId: string,
): Promise<{user: User; settings: UserSettings}> {
  const row = await database.run(client =>
    client.orm.public.User.where({id: userId})
      .select('tailscaleLogin', 'name', 'settings')
      .include('logins', logins =>
        logins.where({service: GITHUB_SERVICE}).select('accountId', 'accountName'),
      )
      .first(),
  );
  if (!row) {
    throw new Error(`User ${userId} is missing`);
  }
  const {tailscaleLogin: login, name, logins} = row;
  const settings = UserSettingsSchema.parse(row.settings);
  const [gitHubLogin] = logins;
  const email = gitHubLogin
    ? `${gitHubLogin.accountId}+${gitHubLogin.accountName}@users.noreply.github.com`
    : login;
  return {user: {login, name}, settings: {...settings, git: {name, email, ...settings.git}}};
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
 * Returns the different dev tools of all users, those of the oldest users first.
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
  return [...new Set(tools)];
}
