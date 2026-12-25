import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {text} from 'node:stream/consumers';
import {WorkspaceNameSchema} from '@sofa/contract';
import {z} from 'zod';
import {fetchWorkspace, fetchWorkspaces} from './api.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl, loadSshTarget} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';
import {sortByUrgency} from './workspaces.ts';

/** The variables of the config. A new tmux session has those of the tmux server instead. */
const CONFIG_VARIABLES = [
  'XDG_CONFIG_HOME',
  'SOFA_API_URL',
  'SOFA_SSH_HOST',
  'SOFA_SSH_PORT',
  'SOFA_SSH_USER',
  'SOFA_SSH_IDENTITY_FILE',
];

/** The exit codes of fzf when nothing matches, and when the user leaves. */
const FZF_CANCEL_CODES: readonly unknown[] = [1, 130];

interface AttachOptions {
  /** The workspace's name or ID. The user picks one when missing. */
  workspace?: string;
  useSsh: boolean;
}

/**
 * Shows a workspace in a local tmux session of its own, which passes every key on to the workspace.
 * Goes back to that session if there is one, even offline. Connects right here without tmux.
 *
 * @throws {CliError} If there is no such workspace, or it cannot run any more.
 */
export async function attachWorkspace(
  {workspace: given, useSsh}: AttachOptions,
  terminal: Terminal,
): Promise<void> {
  const nameOrId = given ?? (await pickWorkspace(terminal));
  if (nameOrId === null) {
    return;
  }
  if (!z.union([WorkspaceNameSchema, z.uuid()]).safeParse(nameOrId).success) {
    throw new CliError(`Invalid workspace name: ${nameOrId}`);
  }
  const hasTmux = await isTmuxInstalled();
  if (hasTmux && (await enterSession(sessionName(nameOrId, useSsh)))) {
    return;
  }

  // Fails here, as the new session would close before the user could read why
  const target = await loadSshTarget();
  const apiUrl = await loadApiUrl();
  const {name, state, failureReason} = await fetchWorkspace(apiUrl, nameOrId);
  if (state === 'archived') {
    throw new CliError(`Workspace ${name} was removed`);
  }
  if (state === 'failed') {
    throw new CliError(`Workspace ${name} failed: ${failureReason ?? 'unknown reason'}`);
  }
  if (state === 'proposed') {
    throw new CliError(`Workspace ${name} has not been approved yet`);
  }

  if (!hasTmux) {
    await connectToWorkspace({apiUrl, target, name, useSsh}, terminal);
    return;
  }
  const session = sessionName(name, useSsh);
  // It can exist if the user gave an ID
  if (await enterSession(session)) {
    return;
  }
  await createSession(session, [...selfCommand(), '_connect', ...(useSsh ? ['--ssh'] : []), name]);
  await enterSession(session);
}

/** Lets the user pick a workspace with fzf, and returns its name, or null if they leave. */
async function pickWorkspace(terminal: Terminal): Promise<string | null> {
  const {workspaces} = await fetchWorkspaces(await loadApiUrl(), {includeArchived: false});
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
    [code, choice] = await Promise.all([exitCode(fzf), text(fzf.stdout)]);
  } catch {
    throw new CliError('Workspace name required.');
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

/** Returns the name of the local session of a workspace. One for each transport can exist. */
function sessionName(workspace: string, useSsh: boolean): string {
  return `☁ ${workspace}${useSsh ? ' (ssh)' : ''}`;
}

async function isTmuxInstalled(): Promise<boolean> {
  try {
    return (await exitCode(spawn('tmux', ['-V'], {stdio: 'ignore'}))) === 0;
  } catch {
    return false;
  }
}

/** Shows a local tmux session, and waits until the user leaves unless this is already in tmux. */
async function enterSession(session: string): Promise<boolean> {
  // Without =, tmux would also accept the start of another name
  const target = `=${session}`;
  if ((await exitCode(spawn('tmux', ['has-session', '-t', target], {stdio: 'ignore'}))) !== 0) {
    return false;
  }
  const {TMUX} = process.env;
  await runTmux([TMUX ? 'switch-client' : 'attach-session', '-t', target]);
  return true;
}

/** Creates a local tmux session that runs a command, and that has no keys or status of its own. */
async function createSession(session: string, command: string[]): Promise<void> {
  const environment = CONFIG_VARIABLES.flatMap(name => {
    const value = process.env[name];
    return value ? ['-e', `${name}=${value}`] : [];
  });
  // With the colon, as tmux takes it for a window otherwise
  const setOption = (...option: string[]) => [';', 'set-option', '-t', `=${session}:`, ...option];
  await runTmux([
    ...['new-session', '-d', '-s', session, ...environment, '--', ...command],
    ...setOption('status', 'off'),
    ...setOption('prefix', 'None'),
    // Has the only key that stays local, in the user's tmux.conf
    ...setOption('key-table', 'sofa-remote'),
    ...setOption('mouse', 'off'),
  ]);
}

async function runTmux(args: string[]): Promise<void> {
  if ((await exitCode(spawn('tmux', args, {stdio: 'inherit'}))) !== 0) {
    throw new CliError(`tmux ${args[0]} failed`);
  }
}

/** Waits until a process ends. Rejects if it cannot start. */
async function exitCode(process: ChildProcess): Promise<unknown> {
  const [code]: unknown[] = await once(process, 'exit');
  return code;
}

/** Returns the words of the command that runs this CLI again. */
function selfCommand(): string[] {
  const [, script = ''] = process.argv;
  // The binary that Bun compiles has its script inside, in a folder that only it sees
  return script.startsWith('/$bunfs/')
    ? [process.execPath]
    : [process.execPath, ...process.execArgv, script];
}
