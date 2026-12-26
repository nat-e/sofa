import {
  type Settings,
  type UpdateSettingsRequest,
  UpdateSettingsRequestSchema,
} from '@sofa/contract';
import {fetchSettings, updateSettings} from './api.ts';
import {statusCache} from './cache.ts';
import {CliError} from './cli-error.ts';

/** Returns the settings, a line for each. */
export function formatSettings({paused, maxLargeWorkspaces}: Settings): string {
  return [
    `Paused:                ${paused ? 'yes' : 'no'}`,
    `Max large workspaces:  ${maxLargeWorkspaces}`,
  ].join('\n');
}

/**
 * Returns the number that the user gave as the most large workspaces.
 *
 * @throws {CliError} If it is not one that the API accepts.
 */
export function parseMaxLarge(text: string): number {
  const maxLargeWorkspaces = Number(text);
  const isValid =
    /^\d+$/.test(text) && UpdateSettingsRequestSchema.safeParse({maxLargeWorkspaces}).success;
  if (!isValid) {
    throw new CliError(`Invalid --max-large "${text}": it must be an integer from 1`);
  }
  return maxLargeWorkspaces;
}

/**
 * Returns the settings, and keeps them in the cached status.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export async function readSettings(apiUrl: string): Promise<Settings> {
  const settings = await fetchSettings(apiUrl);
  await statusCache.patch(apiUrl, settings);
  return settings;
}

/**
 * Changes the given settings, and returns all of them. Keeps them in the cached status.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export async function changeSettings(
  apiUrl: string,
  changes: UpdateSettingsRequest,
): Promise<Settings> {
  const settings = await updateSettings(apiUrl, changes);
  await statusCache.patch(apiUrl, settings);
  return settings;
}
