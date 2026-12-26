import {execFile} from 'node:child_process';
import type {Dirent, Stats} from 'node:fs';
import {chmod, lstat, mkdir, readdir, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {
  CLONING_MARKER,
  FROM_PREPARED_MARKER,
  INITIALIZED_MARKER,
  STARTED_MARKER,
} from './markers.ts';

const execFileAsync = promisify(execFile);

/** The most `cp` processes at the same time. */
const WORKER_COUNT = 8;
/** The most levels of folders to split between processes. */
const MAX_SPLIT_DEPTH = 4;
/** The entries from which a folder without other folders is worth splitting. */
const MIN_SPLIT_ENTRIES = 16;
/** The most entries that one process copies. */
const BATCH_SIZE = 16;

/** The paths that belong to one workspace, and that no clone gets. */
const EXCLUDED_PATHS: ReadonlySet<string> = new Set([
  INITIALIZED_MARKER,
  CLONING_MARKER,
  FROM_PREPARED_MARKER,
  STARTED_MARKER,
]);

/** The entries of a folder that one `cp` copies. */
interface Batch {
  /** The folder, relative to the source and the target. */
  folder: string;
  names: string[];
}

/** A folder whose entries are copied by several processes, or are not all copied. */
interface SplitFolder {
  path: string;
  stats: Stats;
}

interface ClonePlan {
  /** The folders to split, each before the folders in it. */
  folders: SplitFolder[];
  batches: Batch[];
}

/**
 * Clones a prepared copy into an empty volume, with links, modes and times. The files share their
 * blocks on disk with the copy until they change, if the file system can do that. Leaves out the
 * files that belong to one workspace.
 *
 * @throws {Error} If anything cannot be copied. The volume then has a part of the copy.
 */
export async function clonePrepared(source: string, target: string): Promise<void> {
  const plan: ClonePlan = {folders: [], batches: []};
  await planFolder(source, /* folder= */ '', /* depth= */ 0, plan);

  for (const {path} of plan.folders) {
    await mkdir(join(target, path), {recursive: true, mode: 0o700});
  }
  const queue = plan.batches.values();
  const copyNext = async () => {
    for (const {folder, names} of queue) {
      await copyEntries(join(source, folder), join(target, folder), names);
    }
  };
  await Promise.all(Array.from({length: WORKER_COUNT}, () => copyNext()));

  // Last and from the bottom, as each entry changes the time of its folder, and some folders then
  // refuse new entries
  for (const {path, stats} of plan.folders.toReversed()) {
    await chmod(join(target, path), stats.mode & 0o7777);
    await utimes(join(target, path), stats.atime, stats.mtime);
  }
}

/** Adds what is in a folder to the plan, split so that no process gets most of the work. */
async function planFolder(
  source: string,
  folder: string,
  depth: number,
  plan: ClonePlan,
): Promise<void> {
  const names: string[] = [];
  for (const entry of await readdir(join(source, folder), {withFileTypes: true})) {
    const path = join(folder, entry.name);
    if (EXCLUDED_PATHS.has(path) || isPipe(entry)) {
      continue;
    }
    if (entry.isDirectory() && (await mustSplit(source, path, depth + 1))) {
      plan.folders.push({path, stats: await lstat(join(source, path))});
      await planFolder(source, path, depth + 1, plan);
    } else {
      names.push(entry.name);
    }
  }
  for (let start = 0; start < names.length; start += BATCH_SIZE) {
    plan.batches.push({folder, names: names.slice(start, start + BATCH_SIZE)});
  }
}

/** Returns whether a folder must be copied entry by entry, rather than by one process. */
async function mustSplit(source: string, path: string, depth: number): Promise<boolean> {
  for (const excluded of EXCLUDED_PATHS) {
    if (excluded.startsWith(`${path}/`)) {
      return true;
    }
  }
  if (depth > MAX_SPLIT_DEPTH) {
    return false;
  }
  const entries: Dirent[] = await readdir(join(source, path), {withFileTypes: true});
  return (
    // A folder with few entries, such as the one of the repos, can still have most of the files
    (entries.length >= MIN_SPLIT_ENTRIES ||
      entries.some(entry => entry.isDirectory() || isPipe(entry))) &&
    // Node cannot name the entries that are not UTF-8, but `cp` can copy the folder with them
    !entries.some(entry => entry.name.includes('\uFFFD'))
  );
}

/**
 * Returns whether an entry is a socket or a FIFO, which means nothing without the program that made it.
 * Those deeper than `MAX_SPLIT_DEPTH` are copied, which does no harm.
 */
function isPipe(entry: Dirent): boolean {
  return entry.isSocket() || entry.isFIFO();
}

/** Copies entries of a folder into another one. */
async function copyEntries(source: string, target: string, names: string[]): Promise<void> {
  // Only the `cp` of Linux shares blocks. That of macOS runs in the tests
  const args =
    process.platform === 'linux'
      ? ['-a', '--reflink=auto', '-t', target, '--', ...names]
      : ['-a', '--', ...names, target];
  await execFileAsync('cp', args, {cwd: source});
}
