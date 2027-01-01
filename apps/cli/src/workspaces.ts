import {
  type AgentState,
  formatWorkspaceState,
  type Workspace,
  type WorkspaceListResponse,
  type WorkspaceState,
  type WorkspaceUrlsResponse,
} from '@sofa/contract';
import {formatTable, stripControls} from './table.ts';

/** The place of a running workspace among the others by its agent's state, 0 if it needs the user. */
const AGENT_URGENCY: Record<AgentState, number> = {
  waiting: 0,
  error: 0,
  done: 1,
  working: 2,
  background: 3,
  idle: 4,
};

/** The place of the first workspaces that do not run, after all of `AGENT_URGENCY`. */
const INACTIVE_URGENCY = 5;

/** The states of the workspaces that come after the running ones, in order. Others are last. */
const INACTIVE_STATES: readonly WorkspaceState[] = ['starting', 'queued', 'sleeping', 'asleep'];

/**
 * Returns why nobody can attach to a workspace, or null if it runs, or can do so without the user's
 * help. Says how to go on after a failure.
 */
export function unattachableReason({name, state, failureReason}: Workspace): string | null {
  switch (state) {
    case 'archived':
      return removedProblem(name);
    case 'failed':
      return [
        `Workspace ${name} failed: ${failureReason ?? 'unknown reason'}`,
        `Start it again with "sofa retry ${name}", or remove it with "sofa rm ${name}"`,
      ].join('\n');
    default:
      return null;
  }
}

/** Returns why nobody can attach to a workspace that no longer exists. */
export function removedProblem(name: string): string {
  return `Workspace ${name} was removed`;
}

/** Returns a workspace that was just created. */
export function formatNewWorkspace(workspace: Workspace): string {
  const {name, project, branches, links} = workspace;
  return [
    `Created workspace ${name}`,
    `State:    ${formatWorkspaceState(workspace)}`,
    `Project:  ${project}`,
    ...branches.map(({repo, branch}) => `Branch:   ${branch} (${repo})`),
    ...links.map(({source, externalId}) => `Link:     ${externalId} (${source})`),
  ].join('\n');
}

/** Returns a table of workspaces, with the reasons of failures if there are any. */
export function formatWorkspaces({workspaces}: WorkspaceListResponse): string {
  if (workspaces.length === 0) {
    return 'No workspaces.';
  }
  const hasReasons = workspaces.some(({failureReason}) => failureReason !== null);
  return formatTable([
    ['NAME', 'PROJECT', 'STATE', 'AGENT', 'BRANCH', ...(hasReasons ? ['REASON'] : [])],
    ...workspaces.map(workspace => [
      workspace.name,
      workspace.project,
      formatWorkspaceState(workspace),
      workspace.agentState,
      workspace.branches[0]?.branch ?? '-',
      ...(hasReasons ? [workspace.failureReason ?? '-'] : []),
    ]),
  ]);
}

/**
 * Returns a line for each workspace, for other programs to read. The most urgent are first, and the
 * last active first among equals. The fields are between tabs: name, project, state, agent's state,
 * question and branch. The last two can be empty. No field has control characters, which a
 * terminal could obey.
 */
export function formatWorkspacesTsv({workspaces}: WorkspaceListResponse): string {
  return sortByUrgency(workspaces)
    .map(({name, project, state, agentState, waitingFor, branches}) =>
      [name, project, state, agentState, waitingFor ?? '', branches[0]?.branch ?? '']
        .map(field => stripControls(field))
        .join('\t'),
    )
    .join('\n');
}

/** Returns a table of the URLs of a workspace's previews. */
export function formatWorkspaceUrls({name: workspace, previews}: WorkspaceUrlsResponse): string {
  if (previews.length === 0) {
    return `Workspace ${workspace} has no previews.`;
  }
  return formatTable([
    ['NAME', 'PORT', 'URL'],
    ...previews.map(({name, port, url}) => [name, `${port}`, url]),
  ]);
}

/**
 * Returns the workspaces, the one that needs the user most first, and the last active first among
 * equals.
 */
export function sortByUrgency(workspaces: readonly Workspace[]): Workspace[] {
  return workspaces.toSorted(
    (a, b) => urgency(a) - urgency(b) || Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt),
  );
}

/** Returns the place of a workspace among the others, 0 for those that need the user. */
function urgency({state, agentState}: Workspace): number {
  if (state === 'failed') {
    return 0;
  }
  if (state === 'running') {
    return AGENT_URGENCY[agentState];
  }
  // The agent of a workspace that does not run has nothing to say
  const index = INACTIVE_STATES.indexOf(state);
  return INACTIVE_URGENCY + (index === -1 ? INACTIVE_STATES.length : index);
}
