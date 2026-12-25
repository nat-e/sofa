import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {text} from 'node:stream/consumers';
import {fetchWorkspaces} from './api.ts';
import {CliError} from './cli-error.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';
import {sortByUrgency} from './workspaces.ts';

/** The exit codes of fzf when nothing matches, and when the user leaves. */
const FZF_CANCEL_CODES: readonly unknown[] = [1, 130];

/**
 * Lets the user pick a workspace with fzf, and returns its name, or null if they leave.
 *
 * @throws {CliError} If there is none, or no terminal or fzf to pick one with.
 */
export async function pickWorkspace(apiUrl: string, terminal: Terminal): Promise<string | null> {
  const {workspaces} = await fetchWorkspaces(apiUrl, {includeArchived: false});
  if (workspaces.length === 0) {
    throw new CliError('No workspaces.');
  }
  if (!terminal.isInteractive) {
    throw new CliError('Workspace name required.');
  }

  const table = formatTable([
    ['NAME', 'PROJECT', 'STATE', 'AGENT', 'BRANCH'],
    ...sortByUrgency(workspaces).map(({name, project, state, agentState, branches}) => [
      name,
      project,
      state,
      agentState,
      branches[0]?.branch ?? '-',
    ]),
  ]);
  const fzf = spawn('fzf', ['--header-lines=1', '--layout=reverse', '--prompt=Workspace: '], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  // It can exit without reading everything
  fzf.stdin.on('error', () => undefined);
  fzf.stdin.end(table);
  let code: unknown;
  let choice: string;
  try {
    [[code], choice] = await Promise.all([once(fzf, 'exit'), text(fzf.stdout)]);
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
