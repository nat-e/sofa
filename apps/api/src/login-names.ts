import type {Database} from './database.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';
import {listProjectTools} from './project-store.ts';

/**
 * Returns the names of the services that users can sign in to now, as `sofa login` takes them. The tools of
 * several projects with the same URL are one service, which has the name of the first project.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listServiceNames(database: Database): Promise<Map<string, string>> {
  const names = new Map([[GITHUB_SERVICE, 'github']]);
  for (const {name, toolsUrl} of await listProjectTools(database)) {
    if (!names.has(toolsUrl)) {
      names.set(toolsUrl, `tools ${name}`);
    }
  }
  return names;
}
