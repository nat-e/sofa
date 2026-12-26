import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import type {Settings, UpdateSettingsRequest} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';

/**
 * Returns the settings, created with their defaults on first use.
 *
 * @throws {DatabaseUnavailableError}
 */
export function getOrCreateSettings(database: Database): Promise<Settings> {
  return database.run(client => readOrCreateSettings(client));
}

/** Does the same as `getOrCreateSettings`, as a part of a transaction if `client` is one. */
export async function readOrCreateSettings(
  client: PostgresClient<Contract> | Transaction,
): Promise<Settings> {
  const settings = client.orm.public.Settings.select('paused', 'maxLargeWorkspaces');
  // The upsert is atomic, so concurrent first calls all get the same row. It also writes when the
  // row exists, hence the read before it
  return (await settings.first()) ?? (await settings.upsert({create: {}, update: {}}));
}

/**
 * Changes the given settings, and returns all of them before and after that.
 *
 * @throws {DatabaseUnavailableError}
 */
export function updateSettings(
  database: Database,
  changes: UpdateSettingsRequest,
): Promise<{previous: Settings; current: Settings}> {
  return database.run(client =>
    client.transaction(async tx => {
      await readOrCreateSettings(tx);
      const settings = tx.orm.public.Settings.where({id: 1}).select('paused', 'maxLargeWorkspaces');
      // Locked, so that each of two concurrent changes sees what the other one did
      const previous = await settings.forUpdate().first();
      const current = await settings.updateFirst(changes);
      if (!previous || !current) {
        throw new Error('The settings are missing after their creation');
      }
      return {previous, current};
    }),
  );
}
