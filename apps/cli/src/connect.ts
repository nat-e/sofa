import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {isIPv6} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import type {Workspace, WorkspaceState} from '@sofa/contract';
import {ApiError, fetchConnection, fetchWorkspace, wakeWorkspace} from './api.ts';
import {workspacesCache} from './cache.ts';
import {CliError} from './cli-error.ts';
import type {SshTarget} from './config.ts';
import type {Terminal} from './terminal.ts';
import {removedProblem, unattachableReason} from './workspaces.ts';

/** A reason why a terminal is not connected, which the user reads before it closes. */
interface Interruption {
  problem: string;
  /** The action that connecting again performs, such as "wake". Without it, the terminal can only close. */
  retryAction?: string;
  /** Whether the command fails when it closes. */
  isFailure: boolean;
}

interface ConnectOptions {
  apiUrl: string;
  target: SshTarget;
  /** The workspace's name. */
  name: string;
  /** Whether to use SSH, which shows images, instead of mosh, which survives a change of network. */
  useSsh: boolean;
  /** The time between two looks at a workspace that starts. */
  pollMs?: number;
  /** The time a workspace gets to start before the user is asked. */
  startTimeoutMs?: number;
}

/**
 * Connects this terminal to a workspace until the user detaches, once the workspace runs. When the
 * connection ends for another reason, says why and offers to connect again. Never ends before the
 * user has read why, as the terminal may close with it.
 *
 * @throws {CliError} If the workspace has failed, or the user gives up before it runs.
 */
export async function connectToWorkspace(
  options: ConnectOptions,
  terminal: Terminal,
): Promise<void> {
  for (;;) {
    const interruption =
      (await waitUntilRunning(options, terminal)) ?? (await runTransport(options));
    if (!interruption) {
      return;
    }
    const {problem, retryAction, isFailure} = interruption;
    if (!(await terminal.promptContinue(problem, retryAction))) {
      if (isFailure) {
        throw new CliError(problem);
      }
      return;
    }
  }
}

/** Waits until a workspace runs, and wakes it if it is asleep. Returns why it does not, or null. */
async function waitUntilRunning(
  {apiUrl, name, pollMs = 1_000, startTimeoutMs = 5 * 60_000}: ConnectOptions,
  terminal: Terminal,
): Promise<Interruption | null> {
  const deadline = Date.now() + startTimeoutMs;
  let shownState: WorkspaceState | undefined;
  let hasWoken = false;

  try {
    for (;;) {
      const workspace = await findWorkspace(apiUrl, name);
      if (!workspace) {
        return {problem: removedProblem(name), isFailure: true};
      }
      const {state} = workspace;
      if (state === 'running') {
        await workspacesCache.upsert(apiUrl, workspace);
        return null;
      }
      const problem = unattachableReason(workspace);
      if (problem !== null) {
        return {problem, isFailure: true};
      }
      if (Date.now() > deadline) {
        return {
          problem: `Workspace ${name} is still ${state}`,
          retryAction: 'keep waiting',
          isFailure: true,
        };
      }

      if (state !== shownState) {
        terminal.notify(`Waiting for ${name} (${state})...`);
        shownState = state;
      }
      // One that is falling asleep remembers the first request
      if (state === 'asleep' || (state === 'sleeping' && !hasWoken)) {
        if (!(await wake(apiUrl, name))) {
          return {
            problem: `Workspace ${name} is asleep, and this Sofa cannot wake it`,
            isFailure: true,
          };
        }
        hasWoken = true;
      }
      await sleep(pollMs);
    }
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    return {problem: error.message, retryAction: 'reconnect', isFailure: true};
  }
}

/** Asks for a workspace to wake up. Returns false if the API cannot do so yet. */
async function wake(apiUrl: string, name: string): Promise<boolean> {
  try {
    await wakeWorkspace(apiUrl, name);
    return true;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
      return false;
    }
    throw error;
  }
}

/** Runs mosh or ssh until it ends. Returns why it did, or null if the user detached. */
async function runTransport(options: ConnectOptions): Promise<Interruption | null> {
  const {apiUrl, name} = options;
  const [command = '', ...args] = transportCommand(options);
  const transport = spawn(command, args, {stdio: 'inherit'});
  let hasSucceeded: boolean;
  try {
    hasSucceeded = await succeeds(transport);
  } catch {
    return {
      problem: `Cannot start ${command}. Install it${options.useSsh ? '' : ', or use --ssh'}`,
      isFailure: true,
    };
  }

  // mosh also succeeds when the pod crashed
  if (hasSucceeded && (await canConnect(apiUrl, name))) {
    return null;
  }
  return explainDisconnection(apiUrl, name);
}

async function succeeds(process: ChildProcess): Promise<boolean> {
  const [code]: unknown[] = await once(process, 'exit');
  return code === 0;
}

async function canConnect(apiUrl: string, name: string): Promise<boolean> {
  try {
    await fetchConnection(apiUrl, name);
    return true;
  } catch {
    return false;
  }
}

async function explainDisconnection(apiUrl: string, name: string): Promise<Interruption> {
  const disconnected: Interruption = {
    problem: `Disconnected from ${name}`,
    retryAction: 'reconnect',
    isFailure: false,
  };
  let workspace: Workspace | null;
  try {
    workspace = await findWorkspace(apiUrl, name);
  } catch {
    // Without an answer, the network is the likely reason
    return disconnected;
  }

  if (!workspace) {
    return {problem: removedProblem(name), isFailure: false};
  }
  const problem = unattachableReason(workspace);
  if (problem !== null) {
    return {problem, isFailure: workspace.state !== 'archived'};
  }
  if (workspace.state === 'asleep' || workspace.state === 'sleeping') {
    return {problem: `Workspace ${name} fell asleep`, retryAction: 'wake', isFailure: false};
  }
  return disconnected;
}

/** Returns a workspace, or null if the API does not know it, as after its removal. */
async function findWorkspace(apiUrl: string, name: string): Promise<Workspace | null> {
  try {
    return await fetchWorkspace(apiUrl, name);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/** Returns the words of the command that connects to a workspace through the gateway. */
function transportCommand({target, name, useSsh}: ConnectOptions): string[] {
  const {host, port, user, identityFile} = target;
  const sshOptions = [
    ...['-p', `${port}`, '-o', 'StrictHostKeyChecking=accept-new'],
    ...['-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes'],
  ];
  const attach = ['--', `${user}@${host}`, 'attach', name];

  // The gateway only listens on IPv4, so a name must not resolve to an IPv6 address
  const family = isIPv6(host) ? '-6' : '-4';
  if (useSsh) {
    const identity = identityFile === undefined ? [] : ['-i', identityFile];
    return ['ssh', family, '-tt', ...sshOptions, ...identity, ...attach];
  }
  // mosh splits it into words with Perl's shellwords, which reads escapes only in double quotes
  const identity =
    identityFile === undefined ? [] : ['-i', `"${identityFile.replaceAll(/[\\"]/g, '\\$&')}"`];
  const ssh = ['ssh', ...sshOptions, ...identity].join(' ');
  return ['mosh', family, '--port=60000:61000', `--ssh=${ssh}`, ...attach];
}
