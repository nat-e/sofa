import {execFile} from 'node:child_process';
import type {Stats} from 'node:fs';
import {lstat, realpath, rm} from 'node:fs/promises';
import {sep} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);

/** Returns what is at a path, without following a link, or null if there is nothing. */
export async function findStats(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(`${error.code}`)
    ) {
      return null;
    }
    throw error;
  }
}

/** Deletes a file, link or folder, if it exists, even with folders in it that nobody can write to. */
export async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, {recursive: true, force: true});
  } catch {
    // Follows no links in the folder
    await run('chmod', ['-R', 'u+rwx', path]);
    await rm(path, {recursive: true, force: true});
  }
}

/** Returns the path without links of what is at a path, or null if that is not in `folder`. */
export async function resolveInside(folder: string, path: string): Promise<string | null> {
  const root = await realpath(folder);
  const target = await realpath(path);
  return target === root || target.startsWith(`${root}${sep}`) ? target : null;
}
