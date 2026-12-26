import {
  type AgentState,
  isAutonomousKind,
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
const INACTIVE_STATES: readonly WorkspaceState[] = [
  'starting',
  'queued',
  'sleeping',
  'asleep',
  'proposed',
];

/**
 * Returns why nobody can attach to a workspace, or null if it runs, or can do so without the user's
 * help. Nobody can attach to a scheduled job or a triage. Says how to go on after a failure.
 */
export function unattachableReason({name, kind, state, failureReason}: Workspace): string | null {
  switch (state) {
    case 'archived':
      return removedProblem(name);
    case 'failed': {
      const hint = isAutonomousKind(kind)
        ? `Remove it with "sofa rm ${name}"`
        : `Start it again with "sofa retry ${name}", or remove it with "sofa rm ${name}"`;
      return `Workspace ${name} failed: ${failureReason ?? 'unknown reason'}\n${hint}`;
    }
    case 'proposed':
      return `Workspace ${name} has not been approved yet`;
    default:
      return isAutonomousKind(kind)
        ? `Workspace ${name} is ${kind === 'job' ? 'a scheduled job' : 'a triage'}, which nobody can attach to`
        : null;
  }
}

/** Returns why nobody can attach to a workspace that no longer exists. */
export function removedProblem(name: string): string {
  return `Workspace ${name} was removed`;
}

/** Returns a workspace that was just created. */
export function formatNewWorkspace(workspace: Workspace): string {
  return formatSummary(`Created workspace ${workspace.name}`, workspace);
}

/** Returns a proposed workspace that the user has just approved. */
export function formatApprovedWorkspace(workspace: Workspace): string {
  return formatSummary(`Approved workspace ${workspace.name}`, workspace);
}

/** Returns the desk of a project, which may have existed before. */
export function formatDesk(desk: Workspace): string {
  return formatSummary(`Desk ${desk.name}`, desk);
}

function formatSummary(title: string, {state, project, branches, links}: Workspace): string {
  return [
    title,
    `State:    ${state}`,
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
    ['NAME', 'PROJECT', 'KIND', 'STATE', 'AGENT', 'BRANCH', ...(hasReasons ? ['REASON'] : [])],
    ...workspaces.map(({name, project, kind, state, agentState, branches, failureReason}) => [
      name,
      project,
      kind,
      state,
      agentState,
      branches[0]?.branch ?? '-',
      ...(hasReasons ? [failureReason ?? '-'] : []),
    ]),
  ]);
}

/**
 * Returns a line for each workspace, for other programs to read. The most urgent are first, and the
 * last active first among equals. The fields are between tabs: name, project, kind, state, agent's
 * state, question and branch. The last two can be empty. No field has control characters, which a
 * terminal could obey.
 */
export function formatWorkspacesTsv({workspaces}: WorkspaceListResponse): string {
  return sortByUrgency(workspaces)
    .map(({name, project, kind, state, agentState, waitingFor, branches}) =>
      [name, project, kind, state, agentState, waitingFor ?? '', branches[0]?.branch ?? '']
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
