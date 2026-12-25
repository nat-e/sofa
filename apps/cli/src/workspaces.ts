import type {Workspace, WorkspaceListResponse, WorkspaceState} from '@sofa/contract';
import {formatTable} from './table.ts';

/** The states of agents and workspaces, from the one that needs the user most. */
const URGENCY = [
  'waiting',
  'failed',
  'error',
  'proposed',
  'done',
  'working',
  'background',
  'idle',
  'starting',
  'queued',
  'asleep',
  'archived',
] as const;

/** The part of a workspace that decides whether a terminal can attach to it. */
export interface WorkspaceStatus {
  name: string;
  state: WorkspaceState;
  failureReason: string | null;
}

/**
 * Returns why nobody can attach to a workspace, or null if it runs, or can do so without the user's
 * help.
 */
export function unattachableReason({name, state, failureReason}: WorkspaceStatus): string | null {
  switch (state) {
    case 'archived':
      return `Workspace ${name} was removed`;
    case 'failed':
      return `Workspace ${name} failed: ${failureReason ?? 'unknown reason'}`;
    case 'proposed':
      return `Workspace ${name} has not been approved yet`;
    default:
      return null;
  }
}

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
 * Returns a line for each workspace, the most urgent first, for other programs to read. Its fields are
 * between tabs: name, project, kind, state, agent's state, question and branch. The last two can be
 * empty. No field has control characters, which a terminal could obey.
 */
export function formatWorkspacesTsv({workspaces}: WorkspaceListResponse): string {
  return sortByUrgency(workspaces)
    .map(({name, project, kind, state, agentState, waitingFor, branches}) =>
      [name, project, kind, state, agentState, waitingFor ?? '', branches[0]?.branch ?? '']
        .map(field => field.replaceAll(/\p{Cc}+/gu, ' '))
        .join('\t'),
    )
    .join('\n');
}

/** Returns the workspaces, the one that needs the user most first. */
export function sortByUrgency(workspaces: readonly Workspace[]): Workspace[] {
  return workspaces.toSorted((a, b) => urgency(a) - urgency(b));
}

/** Returns the place of a workspace among the others: that of its agent while it has a pod. */
function urgency({state, agentState}: Workspace): number {
  return URGENCY.indexOf(state === 'running' || state === 'sleeping' ? agentState : state);
}
