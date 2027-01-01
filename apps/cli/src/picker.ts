import {spawn} from 'node:child_process';
import {text} from 'node:stream/consumers';
import {formatWorkspaceState, type Workspace} from '@sofa/contract';
import {fetchWorkspaces} from './api.ts';
import {CliError} from './cli-error.ts';
import {exitCode} from './exit-code.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';
import {sortByUrgency} from './workspaces.ts';

/** The exit codes of fzf when nothing matches, and when the user leaves. */
const FZF_CANCEL_CODES: ReadonlyArray<number | null> = [1, 130];

/**
 * Lets the user pick a workspace that was not removed, and returns its name, or null if they leave.
 *
 * @throws {CliError} If there is none, or they cannot pick one here.
 */
export async function pickAnyWorkspace(apiUrl: string, terminal: Terminal): Promise<string | null> {
  // Not from the cache, which could be out of date
  const {workspaces} = await fetchWorkspaces(apiUrl, {includeArchived: false});
  if (workspaces.length === 0) {
    throw new CliError('No workspaces.');
  }
  return pickWorkspace(workspaces, terminal);
}

/**
 * Lets the user pick one of these workspaces with fzf, and returns its name, or null if they leave.
 *
 * @throws {CliError} If they cannot pick one here.
 */
async function pickWorkspace(
  workspaces: readonly Workspace[],
  terminal: Terminal,
): Promise<string | null> {
  if (!terminal.isInteractive) {
    throw new CliError('Workspace name required.');
  }

  const table = formatTable([
    ['NAME', 'PROJECT', 'STATE', 'AGENT', 'BRANCH'],
    ...sortByUrgency(workspaces).map(workspace => [
      workspace.name,
      workspace.project,
      formatWorkspaceState(workspace),
      workspace.agentState,
      workspace.branches[0]?.branch ?? '-',
    ]),
  ]);
  const fzf = spawn('fzf', ['--header-lines=1', '--layout=reverse', '--prompt=Workspace: '], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  // It can exit without reading everything
  fzf.stdin.on('error', () => undefined);
  fzf.stdin.end(table);
  let code: number | null;
  let choice: string;
  try {
    [code, choice] = await Promise.all([exitCode(fzf), text(fzf.stdout)]);
  } catch {
    throw new CliError('Workspace name required. Install fzf to pick one from a list');
  }

  if (FZF_CANCEL_CODES.includes(code)) {
    return null;
  }
  const [name] = choice.split(' ');
  if (code !== 0 || !name) {
    throw new CliError('fzf failed. Give the name of a workspace');
  }
  return name.trim();
}
