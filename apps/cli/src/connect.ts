import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import type {Workspace} from '@sofa/contract';
import {ApiError, fetchConnection, fetchWorkspace, wakeWorkspace} from './api.ts';
import {CliError} from './cli-error.ts';
import type {SshTarget} from './config.ts';
import type {Terminal} from './terminal.ts';

const CLOSE_HINT = 'Press Enter to close.';
const RECONNECT_HINT = 'Press Enter to reconnect, or q to close.';

/** A reason why a terminal is not connected, which the user reads before it closes. */
interface Interruption {
  problem: string;
  hint: string;
  /** Whether Enter connects again, instead of closing. */
  canRetry: boolean;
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
    const {problem, hint, canRetry, isFailure} = interruption;
    const isEnter = await terminal.waitForEnter(`${problem}. ${hint}`);
    if (!(isEnter && canRetry)) {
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
  let shownState: Workspace['state'] | undefined;
  let hasWoken = false;

  try {
    for (;;) {
      const workspace = await findWorkspace(apiUrl, name);
      const state = workspace?.state ?? 'archived';
      if (state === 'running') {
        return null;
      }
      if (state === 'archived') {
        return {...removed(name), isFailure: true};
      }
      if (state === 'failed') {
        return failed(name, workspace?.failureReason);
      }
      if (Date.now() > deadline) {
        return {
          problem: `Workspace ${name} is still ${state}`,
          hint: 'Press Enter to keep waiting, or q to close.',
          canRetry: true,
          isFailure: true,
        };
      }

      if (state !== shownState) {
        terminal.notify(`Waiting for ${name} (${state})...`);
        shownState = state;
      }
      // One that is falling asleep remembers the first request
      if (state === 'asleep' || (state === 'sleeping' && !hasWoken)) {
        await wake(apiUrl, name);
        hasWoken = true;
      }
      await sleep(pollMs);
    }
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    return {problem: error.message, hint: RECONNECT_HINT, canRetry: true, isFailure: true};
  }
}

async function wake(apiUrl: string, name: string): Promise<void> {
  try {
    await wakeWorkspace(apiUrl, name);
  } catch (error) {
    // The API does not have the route yet
    if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
      throw new CliError(`Workspace ${name} is asleep, and this Sofa cannot wake it`);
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
      hint: CLOSE_HINT,
      canRetry: false,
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
  // Without an answer, the network is the likely reason
  const workspace = await findWorkspace(apiUrl, name).catch(() => undefined);
  if (workspace === null || workspace?.state === 'archived') {
    return removed(name);
  }
  switch (workspace?.state) {
    case 'failed':
      return failed(name, workspace.failureReason);
    case 'asleep':
    case 'sleeping':
      return {
        problem: `Workspace ${name} fell asleep`,
        hint: 'Press Enter to wake, or q to close.',
        canRetry: true,
        isFailure: false,
      };
    default:
      return {
        problem: `Disconnected from ${name}`,
        hint: RECONNECT_HINT,
        canRetry: true,
        isFailure: false,
      };
  }
}

function removed(name: string): Interruption {
  return {
    problem: `Workspace ${name} was removed`,
    hint: CLOSE_HINT,
    canRetry: false,
    isFailure: false,
  };
}

function failed(name: string, reason: string | null | undefined): Interruption {
  return {
    problem: `Workspace ${name} failed: ${reason ?? 'unknown reason'}`,
    hint: CLOSE_HINT,
    canRetry: false,
    isFailure: true,
  };
}

/** Returns a workspace, or null if there is none with this name. */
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

  // The gateway only listens on IPv4, for both
  if (useSsh) {
    const identity = identityFile === undefined ? [] : ['-i', identityFile];
    return ['ssh', '-4', '-tt', ...sshOptions, ...identity, ...attach];
  }
  // mosh splits it into words like a shell
  const identity =
    identityFile === undefined ? [] : ['-i', `'${identityFile.replaceAll("'", `'\\''`)}'`];
  const ssh = ['ssh', ...sshOptions, ...identity].join(' ');
  return ['mosh', '-4', '--port=60000:61000', `--ssh=${ssh}`, ...attach];
}
