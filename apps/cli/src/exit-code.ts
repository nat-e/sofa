import type {ChildProcess} from 'node:child_process';
import {once} from 'node:events';

/**
 * Waits until a process ends, and returns its exit code, or null if a signal ended it. Rejects if it
 * cannot start.
 */
export async function exitCode(process: ChildProcess): Promise<number | null> {
  const [code]: unknown[] = await once(process, 'exit');
  return typeof code === 'number' ? code : null;
}
