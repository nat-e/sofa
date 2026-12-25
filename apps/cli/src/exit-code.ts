import type {ChildProcess} from 'node:child_process';
import {once} from 'node:events';

/** Waits until a process ends, and returns its exit code. Rejects if it cannot start. */
export async function exitCode(process: ChildProcess): Promise<unknown> {
  const [code]: unknown[] = await once(process, 'exit');
  return code;
}
