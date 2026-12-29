import type {WorkspaceLinkInput} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import type {NormalizedEvent} from './event-normalizer.ts';
import {parseRepoUrl} from './github.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {closeLinkTx, findOpenLinkTx, insertLinksTx} from './workspace-links.ts';
import {canRun, lockWorkspaceTx} from './workspace-store.ts';

/**
 * Stores that an event is handled, unless it was before. Returns whether it is new. Another transaction
 * with the same event waits for this one, and only sees it as handled if this one commits.
 */
export async function recordEventTx(
  tx: Transaction,
  {dedupKey, source, eventType}: NormalizedEvent,
): Promise<boolean> {
  const count = await tx.orm.public.ReceivedEvent.createAndCount([{dedupKey, source, eventType}], {
    onConflict: 'skip',
    conflictOn: ['dedupKey'],
  });
  return count > 0;
}

/**
 * Forgets the events that came before `cutoff`, whose repeats would then count again.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function pruneReceivedEvents(database: Database, cutoff: Date): Promise<void> {
  await database.run(client =>
    client.orm.public.ReceivedEvent.where(({receivedAt}) => receivedAt.lt(cutoff)).deleteAndCount(),
  );
}

/** Returns the ID of the workspace with an open link to the first of these that has one, or null. */
export async function findLinkedWorkspaceTx(
  tx: Transaction,
  links: readonly WorkspaceLinkInput[],
): Promise<string | null> {
  for (const link of links) {
    const open = await findOpenLinkTx(tx, link);
    if (open) {
      return open.workspaceId;
    }
  }
  return null;
}

/** Closes the open link to a thing. Returns the ID of its workspace, or null if there is none. */
export async function closeOpenLinkTx(
  tx: Transaction,
  link: WorkspaceLinkInput,
): Promise<string | null> {
  const open = await findOpenLinkTx(tx, link);
  // All transactions lock a workspace before its links
  if (!open || !(await lockWorkspaceTx(tx, open.workspaceId))) {
    return null;
  }
  await closeLinkTx(tx, open.workspaceId, open.id);
  return open.workspaceId;
}

/**
 * Links the workspace that works on the branch of an event to a pull request, unless a workspace is
 * linked to it already.
 *
 * @throws {WorkspaceRefusalError} If another transaction has just stopped the workspace, or linked one to
 *     the pull request. The transaction must then be undone: it holds the lock of the workspace, so it must
 *     not lock a project to create another one.
 */
export async function linkWorkspaceOfBranchTx(
  tx: Transaction,
  event: NormalizedEvent,
  link: WorkspaceLinkInput,
): Promise<void> {
  // First, so as to lock only one workspace
  if (await findOpenLinkTx(tx, link)) {
    return;
  }
  const workspaceId = await findWorkspaceOfBranchTx(tx, event);
  if (workspaceId === null) {
    return;
  }
  const locked = await lockWorkspaceTx(tx, workspaceId);
  if (!locked || !canRun(locked.state)) {
    throw new WorkspaceRefusalError(
      'WORKSPACE_NOT_RUNNING',
      `Workspace ${workspaceId} can no longer run`,
    );
  }
  await insertLinksTx(tx, workspaceId, [link]);
}

/**
 * Returns the ID of the workspace that works on the branch of an event, or null if there is none. Never
 * trusts the name of a branch in a fork, which anyone can choose, or of one that is not a workspace's
 * own: the default branch, and those of a repo that it only reads.
 */
export async function findWorkspaceOfBranchTx(
  tx: Transaction,
  {isSameRepoHead, repoFullName, headBranch}: NormalizedEvent,
): Promise<string | null> {
  if (!isSameRepoHead || repoFullName === null || headBranch === null) {
    return null;
  }
  const repos = await tx.orm.public.Repo.where(({access}) => access.neq('read'))
    .where(({defaultBranch}) => defaultBranch.neq(headBranch))
    .select('projectId', 'name', 'url')
    .all();
  for (const {projectId, name} of repos.filter(({url}) => isRepo(url, repoFullName))) {
    const workspaces = await tx.orm.public.Workspace.where({projectId})
      .where(({branches}) => branches.some({repo: name, branch: headBranch}))
      .select('id', 'state')
      .orderBy([workspace => workspace.createdAt.desc(), workspace => workspace.id.desc()])
      .all();
    const workspace = workspaces.find(({state}) => canRun(state));
    if (workspace) {
      return workspace.id;
    }
  }
  return null;
}

/** An event rule that matches an event. */
interface MatchedRule {
  id: string;
  /** The name of its project. */
  project: string;
  userId: string;
  label: string | null;
  prompt: string;
}

/**
 * Returns the rules that an event matches, ordered by the name of their project. A project has at most
 * one: the first with a label of the event, or else the one without a label. Leaves out what is paused.
 */
export async function matchEventRulesTx(
  tx: Transaction,
  {source, eventType, projectHint, repoFullName, labels}: NormalizedEvent,
): Promise<MatchedRule[]> {
  const projects = await tx.orm.public.Project.where({
    paused: false,
    ...(projectHint === null ? {} : {name: projectHint}),
  })
    .select('name')
    .include('repos', repos => repos.select('url'))
    .include('eventRules', rules =>
      rules
        .where({source, eventType, paused: false})
        .select('id', 'userId', 'label', 'prompt')
        .orderBy(rule => rule.id.asc()),
    )
    .orderBy(({name}) => name.asc())
    .all();
  return projects.flatMap(({name: project, repos, eventRules}) => {
    // The user's own script can name the project of an event that is about another repo
    const isConcerned =
      projectHint !== null ||
      repoFullName === null ||
      repos.some(({url}) => isRepo(url, repoFullName));
    if (!isConcerned) {
      return [];
    }
    const labeled = eventRules.find(
      ({label}) => label !== null && labels.includes(label.toLowerCase()),
    );
    const rule = labeled ?? eventRules.find(({label}) => label === null);
    return rule ? {...rule, project} : [];
  });
}

/**
 * Returns whether there is a project with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function projectExists(database: Database, name: string): Promise<boolean> {
  const project = await database.run(client =>
    client.orm.public.Project.where({name}).select('id').first(),
  );
  return project !== null;
}

/** Returns whether the URL of a project's repo is that of a GitHub repo, `<owner>/<repo>` in lowercase. */
function isRepo(url: string, repoFullName: string): boolean {
  const repo = parseRepoUrl(url);
  return repo !== null && `${repo.owner}/${repo.name}`.toLowerCase() === repoFullName;
}
