import type {Dirent} from 'node:fs';
import {chmod, lstat, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

/**
 * Deletes a file or folder, if it exists. Unlike Node's `rm`, also deletes folders that nobody can
 * write to, such as those of Go's module cache.
 */
export async function removeTree(path: string): Promise<void> {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (stats?.isDirectory()) {
    await makeWritable(path);
  }
  await rm(path, {recursive: true, force: true});
}

/** Lets this user change a folder and all those in it. Never follows a link. */
async function makeWritable(folder: string): Promise<void> {
  const {mode} = await lstat(folder);
  if ((mode & 0o700) !== 0o700) {
    await chmod(folder, (mode & 0o7777) | 0o700);
  }
  const entries: Dirent[] = await readdir(folder, {withFileTypes: true});
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeWritable(join(folder, entry.name));
    }
  }
}
