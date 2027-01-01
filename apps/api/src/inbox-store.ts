import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import type {InboxItem, InboxItemKind} from '@sofa/contract';
import type {Database} from './database.ts';
import {listServiceNames} from './login-names.ts';
import type {Contract} from './prisma/contract.d.ts';
import {listAwaitedLogins} from './workspace-store.ts';

type Client = PostgresClient<Contract>;

const MAX_DETAIL_LENGTH = 120;

/** The place of each kind of item in the inbox, 0 for the most urgent. */
const URGENCY: Record<InboxItemKind, number> = {
  provider_login: 0,
  workspace_waiting: 1,
  workspace_failed: 2,
  prepare_failed: 3,
};

/**
 * The queries of the inbox. Each returns the items of one kind, in any order. A new kind of item only
 * needs its query here.
 */
const SOURCES: ReadonlyArray<(database: Database) => Promise<InboxItem[]>> = [
  listProviderLoginNeeded,
  listUserLoginNeeded,
  listWaitingWorkspaces,
  listFailedWorkspaces,
  listFailedPrepares,
];

/**
 * Returns everything that needs the user now: the most urgent kind first, and the newest first within
 * a kind. Nothing is stored, so an item is gone once its cause is.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listInbox(database: Database): Promise<InboxItem[]> {
  const items = await Promise.all(SOURCES.map(list => list(database)));
  return items
    .flat()
    .sort(
      (a, b) =>
        URGENCY[a.kind] - URGENCY[b.kind] ||
        Date.parse(b.since) - Date.parse(a.since) ||
        (a.id < b.id ? -1 : 1),
    );
}

async function listProviderLoginNeeded(database: Database): Promise<InboxItem[]> {
  const rows = await database.run(async client =>
    client.orm.public.ProviderToken.where({needsLogin: true})
      .select('provider', 'lastError', 'updatedAt')
      .all(),
  );
  return rows.map(({provider, lastError, updatedAt}) => ({
    kind: 'provider_login',
    id: provider,
    name: provider,
    project: null,
    detail: toDetail(lastError) ?? 'Login expired',
    since: updatedAt.toISOString(),
  }));
}

/**
 * Returns the logins that users must make, as their last one ended, workspaces wait for it, or both. Leaves
 * out those to a Metorial that no project has.
 */
async function listUserLoginNeeded(database: Database): Promise<InboxItem[]> {
  const ended = await database.run(async client =>
    client.orm.public.UserLogin.where({needsLogin: true})
      .select('userId', 'service', 'accountName', 'updatedAt')
      .include('user', user => user.select('name'))
      .all(),
  );
  const awaited = await listAwaitedLogins(database);
  const names = await listServiceNames(database);

  // By ID, as an ended login can have workspaces that wait, which then matter more
  const items = new Map<string, InboxItem>();
  const add = (userId: string, service: string, detail: string, since: Date) => {
    const name = names.get(service);
    if (name !== undefined) {
      const id = `${userId}:${name}`;
      items.set(id, {
        kind: 'provider_login',
        id,
        name,
        project: null,
        detail: toDetail(detail),
        since: since.toISOString(),
      });
    }
  };
  for (const {userId, service, accountName, updatedAt, user} of ended) {
    // Postgres does not allow a missing user, which the types cannot tell
    add(userId, service, `Login of ${accountName ?? user?.name} ended`, updatedAt);
  }
  for (const {userId, userName, metorialUrl, workspaceCount, since} of awaited) {
    const waiting =
      workspaceCount === 1 ? '1 workspace waits' : `${workspaceCount} workspaces wait`;
    add(userId, metorialUrl, `${waiting} for the login of ${userName}`, since);
  }
  return [...items.values()];
}

async function listWaitingWorkspaces(database: Database): Promise<InboxItem[]> {
  const rows = await database.run(async client =>
    selectWorkspaces(client)
      .where({state: 'running', agentState: 'waiting'})
      .select('id', 'name', 'waitingFor', 'lastActiveAt')
      .all(),
  );
  return rows.map(row =>
    workspaceItem('workspace_waiting', row, toDetail(row.waitingFor), row.lastActiveAt),
  );
}

async function listFailedWorkspaces(database: Database): Promise<InboxItem[]> {
  const rows = await database.run(async client =>
    selectWorkspaces(client)
      .where({state: 'failed'})
      .select('id', 'name', 'failureReason', 'updatedAt')
      .all(),
  );
  return rows.map(row =>
    // Nothing changes a failed workspace until its retry or removal
    workspaceItem('workspace_failed', row, toDetail(row.failureReason), row.updatedAt),
  );
}

async function listFailedPrepares(database: Database): Promise<InboxItem[]> {
  const rows = await database.run(async client =>
    client.orm.public.Project.where(({prepareError}) => prepareError.isNotNull())
      .select('id', 'name', 'prepareError', 'updatedAt')
      .all(),
  );
  return rows.map(({id, name, prepareError, updatedAt}) => ({
    kind: 'prepare_failed',
    id,
    name,
    project: name,
    detail: toDetail(prepareError),
    since: updatedAt.toISOString(),
  }));
}

function selectWorkspaces(client: Client) {
  return client.orm.public.Workspace.include('project', project => project.select('name'));
}

interface WorkspaceRow {
  id: string;
  name: string;
  /** Never null, as Postgres does not allow it, which the types cannot tell. */
  project: {name: string} | null;
}

function workspaceItem(
  kind: InboxItemKind,
  {id, name, project}: WorkspaceRow,
  detail: string | null,
  since: Date,
): InboxItem {
  return {
    kind,
    id,
    name,
    project: project?.name ?? null,
    detail,
    since: since.toISOString(),
  };
}

/** Returns a text as a short line without control characters, or null if it says nothing. */
function toDetail(text?: string | null): string | null {
  const line = (text ?? '').replaceAll(/[\s\p{Cc}]+/gu, ' ').trim();
  // By code points, as half of an emoji is not valid text
  return Array.from(line).slice(0, MAX_DETAIL_LENGTH).join('') || null;
}
