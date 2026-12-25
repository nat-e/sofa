import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';

const TMUX_TIMEOUT_MS = 2_000;
const POLL_MS = 50;

interface StopOptions {
  /** The time the programs have to end by themselves. */
  timeoutMs?: number;
}

/**
 * Ends the programs in all of tmux's windows, and then tmux itself. Asks them first, as Pi has to
 * store its session and the project's commands to stop what they started.
 */
export async function stopTmux({timeoutMs = 5_000}: StopOptions = {}): Promise<void> {
  const pids = listLivePanes();
  for (const pid of pids) {
    // Each program leads a group, with the processes it started
    if (!signal(-pid, 'SIGTERM')) {
      signal(pid, 'SIGTERM');
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (pids.some(pid => signal(pid, 0)) && Date.now() < deadline) {
    await sleep(POLL_MS);
  }
  runTmux('kill-server');
}

/** Returns the IDs of the processes that still run in tmux's panes. */
function listLivePanes(): number[] {
  return runTmux('list-panes', '-a', '-F', '#{pane_dead} #{pane_pid}')
    .split('\n')
    .map(line => line.split(' '))
    .filter(([dead]) => dead === '0')
    .map(([, pid]) => Number(pid))
    .filter(pid => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
}

/** Runs tmux, and returns what it prints. That is nothing if it fails, as without a server. */
function runTmux(...args: string[]): string {
  try {
    return execFileSync('tmux', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: TMUX_TIMEOUT_MS,
    });
  } catch {
    return '';
  }
}

/** Sends a signal to a process, or to a group if `pid` is negative. Returns whether it exists. */
function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, name);
  } catch {
    return false;
  }
}
