import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import type {InboxItem, InboxItemKind, WorkspaceKind} from '@sofa/contract';
import type {Database} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';
import {eventRuleName, MAX_FAILURES_IN_A_ROW} from './trigger-failures.ts';

type Client = PostgresClient<Contract>;

const MAX_DETAIL_LENGTH = 120;

/** The place of each kind of item in the inbox, 0 for the most urgent. */
const URGENCY: Record<InboxItemKind, number> = {
  provider_login: 0,
  workspace_waiting: 1,
  workspace_failed: 2,
  workspace_proposed: 3,
  prepare_failed: 4,
  schedule_paused: 5,
  rule_paused: 6,
};

/**
 * The queries of the inbox. Each returns the items of one kind, in any order. A new kind of item only
 * needs its query here.
 */
const SOURCES: ReadonlyArray<(client: Client) => Promise<InboxItem[]>> = [
  listProviderLoginNeeded,
  listGitHubLoginNeeded,
  listWaitingWorkspaces,
  listFailedWorkspaces,
  listProposedWorkspaces,
  listFailedPrepares,
  listPausedSchedules,
  listPausedRules,
];

/**
 * Returns everything that needs the user now: the most urgent kind first, and the newest first within
 * a kind. Nothing is stored, so an item is gone once its cause is.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listInbox(database: Database): Promise<InboxItem[]> {
  const items = await database.run(client => Promise.all(SOURCES.map(list => list(client))));
  return items
    .flat()
    .sort(
      (a, b) =>
        URGENCY[a.kind] - URGENCY[b.kind] ||
        Date.parse(b.since) - Date.parse(a.since) ||
        (a.id < b.id ? -1 : 1),
    );
}

async function listProviderLoginNeeded(client: Client): Promise<InboxItem[]> {
  const rows = await client.orm.public.ProviderToken.where({needsLogin: true})
    .select('provider', 'lastError', 'updatedAt')
    .all();
  return rows.map(({provider, lastError, updatedAt}) => ({
    kind: 'provider_login',
    id: provider,
    name: provider,
    project: null,
    workspaceKind: null,
    detail: toDetail(lastError) ?? 'Login expired',
    since: updatedAt.toISOString(),
  }));
}

/** Returns the logins to GitHub that no longer work, of all users. */
async function listGitHubLoginNeeded(client: Client): Promise<InboxItem[]> {
  const rows = await client.orm.public.GitHubLogin.where({needsLogin: true})
    .select('userId', 'login', 'updatedAt')
    .all();
  return rows.map(({userId, login, updatedAt}) => ({
    kind: 'provider_login',
    id: userId,
    name: 'github',
    project: null,
    workspaceKind: null,
    detail: `Login of ${login} ended`,
    since: updatedAt.toISOString(),
  }));
}

async function listWaitingWorkspaces(client: Client): Promise<InboxItem[]> {
  const rows = await selectWorkspaces(client)
    .where({state: 'running', agentState: 'waiting'})
    .select('id', 'name', 'kind', 'waitingFor', 'lastActiveAt')
    .all();
  return rows.map(row =>
    workspaceItem('workspace_waiting', row, toDetail(row.waitingFor), row.lastActiveAt),
  );
}

async function listFailedWorkspaces(client: Client): Promise<InboxItem[]> {
  const rows = await selectWorkspaces(client)
    .where({state: 'failed'})
    .select('id', 'name', 'kind', 'failureReason', 'endedAt', 'updatedAt')
    .all();
  return rows.map(row =>
    // Those that failed before Sofa stored when have no such time
    workspaceItem(
      'workspace_failed',
      row,
      toDetail(row.failureReason),
      row.endedAt ?? row.updatedAt,
    ),
  );
}

async function listProposedWorkspaces(client: Client): Promise<InboxItem[]> {
  const rows = await selectWorkspaces(client)
    .where({state: 'proposed'})
    .select('id', 'name', 'kind', 'proposalSummary', 'prompt', 'createdAt')
    .all();
  return rows.map(row => {
    const firstLine = row.prompt?.split(/[\r\n]/).find(line => toDetail(line) !== null);
    const detail = toDetail(row.proposalSummary ?? firstLine);
    return workspaceItem('workspace_proposed', row, detail, row.createdAt);
  });
}

async function listFailedPrepares(client: Client): Promise<InboxItem[]> {
  const rows = await client.orm.public.Project.where(({prepareError}) => prepareError.isNotNull())
    .select('id', 'name', 'prepareError', 'updatedAt')
    .all();
  return rows.map(({id, name, prepareError, updatedAt}) => ({
    kind: 'prepare_failed',
    id,
    name,
    project: name,
    workspaceKind: null,
    detail: toDetail(prepareError),
    since: updatedAt.toISOString(),
  }));
}

/** Returns the schedules that failures paused. The user knows about those they paused themselves. */
async function listPausedSchedules(client: Client): Promise<InboxItem[]> {
  const rows = await client.orm.public.Schedule.where({paused: true})
    .where(({failuresInARow}) => failuresInARow.gte(MAX_FAILURES_IN_A_ROW))
    .select('id', 'name', 'failuresInARow', 'updatedAt')
    .include('project', project => project.select('name'))
    .all();
  return rows.map(({id, name, failuresInARow, updatedAt, project}) => ({
    kind: 'schedule_paused',
    id,
    name,
    project: project?.name ?? null,
    workspaceKind: null,
    detail: `${failuresInARow} failures in a row`,
    since: updatedAt.toISOString(),
  }));
}

/** Returns the event rules that failures paused, like `listPausedSchedules`. */
async function listPausedRules(client: Client): Promise<InboxItem[]> {
  const rows = await client.orm.public.EventRule.where({paused: true})
    .where(({failuresInARow}) => failuresInARow.gte(MAX_FAILURES_IN_A_ROW))
    .select('id', 'source', 'eventType', 'label', 'failuresInARow', 'updatedAt')
    .include('project', project => project.select('name'))
    .all();
  return rows.map(({failuresInARow, updatedAt, project, ...rule}) => ({
    kind: 'rule_paused',
    id: rule.id,
    name: eventRuleName(rule),
    project: project?.name ?? null,
    workspaceKind: null,
    detail: `${failuresInARow} failures in a row`,
    since: updatedAt.toISOString(),
  }));
}

function selectWorkspaces(client: Client) {
  return client.orm.public.Workspace.include('project', project => project.select('name'));
}

interface WorkspaceRow {
  id: string;
  name: string;
  kind: WorkspaceKind;
  /** Never null, as Postgres does not allow it, which the types cannot tell. */
  project: {name: string} | null;
}

function workspaceItem(
  kind: InboxItemKind,
  {id, name, kind: workspaceKind, project}: WorkspaceRow,
  detail: string | null,
  since: Date,
): InboxItem {
  return {
    kind,
    id,
    name,
    project: project?.name ?? null,
    workspaceKind,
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
