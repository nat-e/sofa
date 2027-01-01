import type {Database} from './database.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';
import {listMetorialProjects} from './project-store.ts';

/**
 * Returns the names of the services that users can sign in to now, as `sofa login` takes them. Several
 * projects with the same Metorial URL have one service, with the name of the first project.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listServiceNames(database: Database): Promise<Map<string, string>> {
  const names = new Map([[GITHUB_SERVICE, 'github']]);
  for (const {name, metorialUrl} of await listMetorialProjects(database)) {
    if (!names.has(metorialUrl)) {
      names.set(metorialUrl, `metorial ${name}`);
    }
  }
  return names;
}
