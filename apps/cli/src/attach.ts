import {spawn} from 'node:child_process';
import {type Workspace, WorkspaceRefSchema} from '@sofa/contract';
import {fetchWorkspace} from './api.ts';
import {CliError} from './cli-error.ts';
import {configEnvironment, loadApiUrl, loadAttachConfig} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import {exitCode} from './exit-code.ts';
import {pickAnyWorkspace} from './picker.ts';
import {buildSelfSpawnArgs} from './self-spawn.ts';
import type {Terminal} from './terminal.ts';
import {unattachableReason} from './workspaces.ts';

interface AttachOptions {
  /**
   * The workspace, or its name or ID. One that was just loaded is not fetched again. The user picks one
   * when missing.
   */
  workspace?: string | Workspace;
  useSsh: boolean;
}

/**
 * Shows a workspace in a local tmux session of its own, which passes every key on to the workspace.
 * Goes back to that session if there is one, even offline, unless a loaded workspace cannot run any
 * more. Connects right here without tmux.
 *
 * @throws {CliError} If there is no such workspace, or it cannot run any more.
 */
export async function attachWorkspace(
  {workspace: given, useSsh}: AttachOptions,
  terminal: Terminal,
): Promise<void> {
  const target = given ?? (await pickAnyWorkspace(await loadApiUrl(), terminal));
  if (target === null) {
    return;
  }
  const loaded = typeof target === 'string' ? null : target;
  if (loaded) {
    // It may have left a local session when it failed
    checkAttachable(loaded);
  }
  const nameOrId = typeof target === 'string' ? target : target.name;
  if (!WorkspaceRefSchema.safeParse(nameOrId).success) {
    throw new CliError(`Invalid workspace name: ${nameOrId}`);
  }
  const hasTmux = await isTmuxInstalled();
  if (hasTmux && (await enterExistingSession(sessionName(nameOrId, useSsh)))) {
    return;
  }

  // Fails here, as the new session would close before the user could read why
  const {apiUrl, ssh} = await loadAttachConfig();
  const workspace = loaded ?? (await fetchWorkspace(apiUrl, nameOrId));
  checkAttachable(workspace);
  const {name} = workspace;

  if (!hasTmux) {
    await connectToWorkspace({apiUrl, target: ssh, name, useSsh}, terminal);
    return;
  }
  const session = sessionName(name, useSsh);
  // It can exist if the user gave an ID
  if (await enterExistingSession(session)) {
    return;
  }
  const connect = buildSelfSpawnArgs(['_connect', ...(useSsh ? ['--ssh'] : []), name]);
  await createSession(session, [process.execPath, ...connect]);
  await attachSession(session);
}

/** Throws a `CliError` that says why nobody can attach to a workspace, if so. */
function checkAttachable(workspace: Workspace): void {
  const problem = unattachableReason(workspace);
  if (problem !== null) {
    throw new CliError(problem);
  }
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

/** Shows a local tmux session as `attachSession` does, if it exists. Returns whether it does. */
async function enterExistingSession(session: string): Promise<boolean> {
  const find = spawn('tmux', ['has-session', '-t', exactSession(session)], {stdio: 'ignore'});
  if ((await exitCode(find)) !== 0) {
    return false;
  }
  await attachSession(session);
  return true;
}

/** Shows a local tmux session, and waits until the user leaves unless this is already in tmux. */
async function attachSession(session: string): Promise<void> {
  const {TMUX} = process.env;
  await runTmux([TMUX ? 'switch-client' : 'attach-session', '-t', exactSession(session)]);
}

/** Returns the target of a session. Without =, tmux would also accept the start of another name. */
function exactSession(session: string): string {
  return `=${session}`;
}

/** Creates a local tmux session that runs a command, and that has no keys or status of its own. */
async function createSession(session: string, command: string[]): Promise<void> {
  // Otherwise, it would have the variables of the tmux server
  const environment = configEnvironment().flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  // With the colon, as tmux takes it for a window otherwise
  const setOption = (...option: string[]) => [
    ';',
    'set-option',
    '-t',
    `${exactSession(session)}:`,
    ...option,
  ];
  await runTmux([
    ...['new-session', '-d', '-s', session],
    ...[...environment, '--', ...command].map(word => escapeTmuxWord(word)),
    ...setOption('status', 'off'),
    ...setOption('prefix', 'None'),
    // Has the only key that stays local, in the user's tmux.conf
    ...setOption('key-table', 'sofa-remote'),
    ...setOption('mouse', 'off'),
  ]);
}

/** Escapes a `;` at the end of a word, where tmux would start another command. */
function escapeTmuxWord(word: string): string {
  return word.endsWith(';') ? `${word.slice(0, -1)}\\;` : word;
}

async function runTmux(args: string[]): Promise<void> {
  if ((await exitCode(spawn('tmux', args, {stdio: 'inherit'}))) !== 0) {
    throw new CliError(`tmux ${args[0]} failed`);
  }
}
