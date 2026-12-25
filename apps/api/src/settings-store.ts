import type {Database} from './database.ts';

/** The control plane's settings. */
export interface Settings {
  paused: boolean;
  maxLargeWorkspaces: number;
}

/**
 * Returns the settings, created with their defaults on first use.
 *
 * @throws {DatabaseUnavailableError}
 */
export function getOrCreateSettings(database: Database): Promise<Settings> {
  return database.run(async client => {
    const settings = client.orm.public.Settings.select('paused', 'maxLargeWorkspaces');
    // The upsert is atomic, so concurrent first calls all get the same row. It also writes when the
    // row exists, hence the read before it
    return (await settings.first()) ?? (await settings.upsert({create: {}, update: {}}));
  });
}
