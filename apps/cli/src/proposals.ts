import type {Workspace, WorkspaceLink, WorkspaceListResponse} from '@sofa/contract';
import {formatAge, formatExcerpt, formatTable, stripTerminalCommands} from './table.ts';

/** Returns a table of the workspaces that wait for the user's approval. */
export function formatProposals({workspaces}: WorkspaceListResponse): string {
  if (workspaces.length === 0) {
    return 'No proposals.';
  }
  const now = Date.now();
  return formatTable([
    ['NAME', 'PROJECT', 'LINK', 'SUMMARY', 'AGE'],
    ...workspaces.map(({name, project, links, proposalSummary, createdAt}) => [
      name,
      project,
      formatLinks(links),
      formatExcerpt(proposalSummary ?? '-'),
      formatAge(createdAt, now),
    ]),
  ]);
}

/**
 * Returns all that the user needs to decide about a proposal, with the commands for that while it waits.
 * Its texts can come from strangers, so nothing in them can command the terminal.
 */
export function formatProposal(workspace: Workspace): string {
  const {name, project, state, links, proposalSummary, prompt} = workspace;
  const refs = links.map(link => refOf(link)).join(', ');
  return stripTerminalCommands(
    [
      `Name:     ${name}`,
      `Project:  ${project}`,
      `State:    ${state}`,
      `Links:    ${refs || '-'}`,
      `Summary:  ${proposalSummary ?? '-'}`,
      'Prompt:',
      prompt ?? '-',
      ...(state === 'proposed'
        ? ['', `Approve it with "sofa approve ${name}", or dismiss it with "sofa dismiss ${name}"`]
        : []),
    ].join('\n'),
  );
}

/** Returns the first of these links, and how many others there are. */
function formatLinks([first, ...others]: readonly WorkspaceLink[]): string {
  if (!first) {
    return '-';
  }
  return others.length === 0 ? refOf(first) : `${refOf(first)} (+${others.length})`;
}

function refOf({source, externalId}: WorkspaceLink): string {
  return `${source}:${externalId}`;
}
