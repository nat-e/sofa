import {spawn} from 'node:child_process';
import {once} from 'node:events';

/**
 * Starts another `sofa` with these arguments, which outlives this one. It shares no pipe with it, so
 * a program that reads this command's output does not wait for the other.
 *
 * @throws {Error} If it cannot start.
 */
export async function spawnSelf(args: readonly string[]): Promise<void> {
  const child = spawn(process.execPath, buildSelfSpawnArgs(args), {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  // Rejects on `error`, which would otherwise crash this process
  await once(child, 'spawn');
}

/** Returns the arguments that make `process.execPath` run `sofa` with `args`. */
export function buildSelfSpawnArgs(
  args: readonly string[],
  currentProcess: {argv: readonly string[]; execArgv: readonly string[]} = process,
): string[] {
  const script = currentProcess.argv[1];
  // In a binary compiled by Bun, the script is a virtual path inside `execPath`, which runs it by itself
  if (script === undefined || script.startsWith('/$bunfs/')) {
    return [...args];
  }
  return [...currentProcess.execArgv, script, ...args];
}
