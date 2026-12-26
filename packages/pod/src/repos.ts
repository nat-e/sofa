import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import type {CommandLauncher} from './run-command.ts';

const execFileAsync = promisify(execFile);

/** The files that a Git which was killed leaves, and that make the next one refuse to run. */
const LOCK_FILES = ['index.lock', 'shallow.lock', 'HEAD.lock', 'config.lock'];

/** A repo, and the branch to have in its folder. */
interface RepoBranch {
  url: string;
  defaultBranch: string;
  branch: string;
}

/**
 * Checks out a repo's branch at the latest commit of the default one, whatever the folder has. Drops
 * changes and commits, but keeps what Git ignores or does not know, such as built files. Folders stay
 * in place, as services can have their mounts there: a mount would not follow a new folder.
 *
 * @throws {CommandError} If Git fails.
 */
export async function checkOutLatest(
  {url, defaultBranch, branch}: RepoBranch,
  path: string,
  runner: CommandLauncher,
): Promise<void> {
  const git = (...args: string[]) => runner.run('git', args, {cwd: path});

  await mkdir(path, {recursive: true});
  if (await isCheckedOut(path)) {
    for (const name of LOCK_FILES) {
      await rm(join(path, '.git', name), {force: true});
    }
    await git('remote', 'set-url', '--', 'origin', url);
  } else {
    // Left by a start that stopped halfway
    await rm(join(path, '.git'), {recursive: true, force: true});
    await git('init', '--quiet');
    await git('remote', 'add', '--', 'origin', url);
  }
  await git('fetch', '--depth=1', '--', 'origin', `refs/heads/${defaultBranch}`);
  // Forced, as a service may already have written where the repo has files
  await git('checkout', '--force', '-B', branch, 'FETCH_HEAD', '--');
}

/** Returns whether a folder is a repo with a commit, which it only has once it is checked out. */
export async function isCheckedOut(path: string): Promise<boolean> {
  if (!existsSync(join(path, '.git'))) {
    return false;
  }
  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {cwd: path});
    return true;
  } catch {
    return false;
  }
}
