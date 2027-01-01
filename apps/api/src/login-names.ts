import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {GITHUB_SERVICE} from './github-oauth.ts';
import type {Contract} from './prisma/contract.d.ts';
import {listProjectTools} from './project-store.ts';

/**
 * Returns the names of the services that users can sign in to now, as `sofa login` takes them. The tools of
 * several projects with the same URL are one service, which has the name of the first project.
 */
export async function listServiceNames(
  client: PostgresClient<Contract>,
): Promise<Map<string, string>> {
  const names = new Map([[GITHUB_SERVICE, 'github']]);
  for (const {name, toolsUrl} of await listProjectTools(client)) {
    if (!names.has(toolsUrl)) {
      names.set(toolsUrl, `tools ${name}`);
    }
  }
  return names;
}
