import type {AgentState, Workspace, WorkspaceListResponse, WorkspaceState} from '@sofa/contract';
import {formatTable} from './table.ts';

/** The states of the agent of a running workspace, from the one that needs the user most. */
const AGENT_URGENCY: ReadonlyArray<readonly AgentState[]> = [
  ['waiting', 'error'],
  ['done'],
  ['working'],
  ['background'],
  ['idle'],
];

/** The states of the workspaces that come after the running ones, in order. Others are last. */
const INACTIVE_STATES: readonly WorkspaceState[] = [
  'starting',
  'queued',
  'sleeping',
  'asleep',
  'proposed',
];

/** Returns a workspace that was just created. */
export function formatNewWorkspace({name, state, project, branches}: Workspace): string {
  return [
    `Created workspace ${name}`,
    `State:    ${state}`,
    `Project:  ${project}`,
    ...branches.map(({repo, branch}) => `Branch:   ${branch} (${repo})`),
  ].join('\n');
}

/** Returns a table of workspaces. */
export function formatWorkspaces({workspaces}: WorkspaceListResponse): string {
  if (workspaces.length === 0) {
    return 'No workspaces.';
  }
  return formatTable([
    ['NAME', 'PROJECT', 'KIND', 'STATE', 'AGENT', 'BRANCH'],
    ...workspaces.map(({name, project, kind, state, agentState, branches}) => [
      name,
      project,
      kind,
      state,
      agentState,
      branches[0]?.branch ?? '-',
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
  return workspaces
    .toSorted(
      (a, b) => urgency(a) - urgency(b) || Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt),
    )
    .map(({name, project, kind, state, agentState, waitingFor, branches}) =>
      [name, project, kind, state, agentState, waitingFor ?? '', branches[0]?.branch ?? '']
        .map(field => field.replaceAll(/\p{Cc}+/gu, ' '))
        .join('\t'),
    )
    .join('\n');
}

/** Returns the place of a workspace among the others, 0 for those that need the user. */
function urgency({state, agentState}: Workspace): number {
  if (state === 'failed') {
    return 0;
  }
  if (state === 'running') {
    return AGENT_URGENCY.findIndex(states => states.includes(agentState));
  }
  // The agent of a workspace that does not run has nothing to say
  const index = INACTIVE_STATES.indexOf(state);
  return AGENT_URGENCY.length + (index === -1 ? INACTIVE_STATES.length : index);
}
