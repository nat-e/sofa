import {execFile} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {log} from './log.ts';

/** The variable with the ID of its build, which each process of a build inherits. */
export const BUILD_ID_VARIABLE = 'SOFA_BUILD_ID';

/** The time that processes have to end by themselves. */
const TERM_WAIT_MS = 3_000;
/** The most rounds of signals, as a process can start others meanwhile. */
const MAX_KILL_ROUNDS = 20;
const ROUND_WAIT_MS = 100;
const MAX_LIST_BYTES = 64 * 1024 * 1024;

const run = promisify(execFile);

interface Process {
  pid: number;
  parentPid: number;
  groupId: number;
  /** The command with its arguments. */
  command: string;
}

/** The processes to end. */
interface BuildProcesses {
  /** The build to which they belong. Without it, those of all builds. */
  buildId?: string;
  /** The group of the build's first process, if it is known. */
  groupId?: number;
}

/**
 * Ends all processes of a build, also those that it left in the background, such as Gradle's daemon. macOS
 * hides the environment of its own programs, so this also ends the groups and the children of those that
 * it finds.
 */
export async function killBuildProcesses(target: BuildProcesses): Promise<void> {
  let pids = await listBuildProcesses(target);
  signalAll(pids, 'SIGTERM');
  const deadline = Date.now() + TERM_WAIT_MS;
  while (pids.length > 0 && Date.now() < deadline) {
    await sleep(ROUND_WAIT_MS);
    pids = await listBuildProcesses(target);
  }
  for (let round = 0; pids.length > 0; round++) {
    if (round === MAX_KILL_ROUNDS) {
      log('Processes of a build are left', {count: pids.length});
      return;
    }
    signalAll(pids, 'SIGKILL');
    await sleep(ROUND_WAIT_MS);
    pids = await listBuildProcesses(target);
  }
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // It has just ended
    }
  }
}

async function listBuildProcesses({buildId, groupId}: BuildProcesses): Promise<number[]> {
  const all = await listProcesses();
  const environments = await listEnvironments(all);
  const marker = new RegExp(`(?:^| )${BUILD_ID_VARIABLE}=${buildId ?? '[0-9a-f-]{36}'}(?: |$)`);
  const found = new Set<number>();
  const groups = new Set(groupId === undefined ? [] : [groupId]);
  for (const {pid, groupId: ownGroupId} of all) {
    if (marker.test(environments.get(pid) ?? '')) {
      found.add(pid);
      groups.add(ownGroupId);
    }
  }

  let size: number;
  do {
    size = found.size;
    for (const {pid, parentPid, groupId: ownGroupId} of all) {
      if (groups.has(ownGroupId) || found.has(parentPid)) {
        found.add(pid);
      }
    }
  } while (found.size > size);
  found.delete(process.pid);
  return [...found];
}

/** Returns the processes that run. Leaves out those that have ended, but whose parent does not know yet. */
async function listProcesses(): Promise<Process[]> {
  const {stdout} = await run('ps', ['axww', '-o', 'pid=,ppid=,pgid=,stat=,command='], {
    maxBuffer: MAX_LIST_BYTES,
  });
  return stdout.split('\n').flatMap(line => {
    const [, pid, parentPid, groupId, state, command] =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s(.*)$/.exec(line) ?? [];
    return command === undefined || state?.startsWith('Z')
      ? []
      : [
          {
            pid: Number(pid),
            parentPid: Number(parentPid),
            groupId: Number(groupId),
            command: command.trim(),
          },
        ];
  });
}

/** Returns the environment of the processes that show it, as one line for each. */
async function listEnvironments(processes: readonly Process[]): Promise<Map<number, string>> {
  const {stdout} = await run('ps', ['axeww', '-o', 'pid=,command='], {maxBuffer: MAX_LIST_BYTES});
  const lines = new Map<number, string>();
  for (const line of stdout.split('\n')) {
    const [, pid, text] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
    if (pid !== undefined) {
      lines.set(Number(pid), text ?? '');
    }
  }
  return new Map(
    processes.map(({pid, command}) => {
      // The arguments come first, and can have the same text as the environment
      const text = lines.get(pid) ?? '';
      return [pid, text.startsWith(command) ? text.slice(command.length) : ''];
    }),
  );
}
