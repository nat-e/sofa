import {execFile} from 'node:child_process';
import {createReadStream, createWriteStream, type Stats} from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  utimes,
  writeFile,
} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import {createGunzip} from 'node:zlib';
import {z} from 'zod';
import {findStats, removeTree} from './files.ts';

const MAX_LIST_BYTES = 256 * 1024 * 1024;
/** The bits of a mode that make a file a program. */
const EXECUTABLE_BITS = 0o111;

const PathListSchema = z.array(z.string());

const run = promisify(execFile);

/** An error thrown when the files of a build are not acceptable. Its message is for the agent. */
export class InvalidSourceError extends Error {
  override readonly name = 'InvalidSourceError';
}

interface SourceUpdate {
  /** The compressed archive with all files of the repo. */
  archivePath: string;
  /** The folder that the builds of this repo share, for this file only. It may not exist yet. */
  repoFolder: string;
  /** An empty folder on the same volume. */
  stagingFolder: string;
}

/**
 * Makes the work tree of a repo have the files of an archive, and returns its path. Only writes the files
 * whose content changed, with the current time, so that tools only build those again, and deletes those that an earlier archive
 * had. All others stay, such as what earlier builds made.
 *
 * @throws {InvalidSourceError} If a path or link of the archive leads out of the tree, before any change.
 */
export async function updateSource({
  archivePath,
  repoFolder,
  stagingFolder,
}: SourceUpdate): Promise<string> {
  await unpack(archivePath, stagingFolder);
  const files = await listFiles(stagingFolder);

  const treeFolder = join(repoFolder, 'tree');
  await mkdir(treeFolder, {recursive: true});
  // Has the files of both until the end, in case this is interrupted
  const listPath = join(repoFolder, 'files.json');
  const oldPaths = await readPathList(listPath);
  // The agent can change a file while the last build runs. Its own time would then be older than what that
  // build made from it, and tools such as make would not build it again
  const changedAt = oldPaths.length > 0 ? new Date() : null;
  const tree = new WorkTree(treeFolder, changedAt);
  await writeFile(listPath, JSON.stringify([...new Set([...oldPaths, ...files.keys()])]));
  for (const path of oldPaths) {
    if (!files.has(path)) {
      await tree.delete(path);
    }
  }
  for (const [path, stats] of files) {
    await tree.update(path, join(stagingFolder, path), stats);
  }
  await writeFile(listPath, JSON.stringify([...files.keys()]));

  // Scripts of builds ask Git for the root
  if (!(await findStats(join(treeFolder, '.git')))) {
    await run('git', ['init', '--quiet'], {cwd: treeFolder});
  }
  return treeFolder;
}

/** Unpacks an archive whose paths all stay in its folder. */
async function unpack(archivePath: string, folder: string): Promise<void> {
  // Without a language, tar refuses names with accents
  const options = {
    maxBuffer: MAX_LIST_BYTES,
    env: {...process.env, LC_ALL: 'en_US.UTF-8', COPYFILE_DISABLE: '1'},
  };
  // Not left to tar, which can take an archive that was cut for a complete one
  const tarPath = `${archivePath}.tar`;
  await pipeline(createReadStream(archivePath), createGunzip(), createWriteStream(tarPath));
  const {stdout} = await run('tar', ['-tf', tarPath], options);
  for (const path of stdout.split('\n')) {
    const segments = path.split('/');
    if (path.startsWith('/') || segments.includes('..')) {
      throw new InvalidSourceError(`The path ${path} leads out of the repo`);
    }
    const first = segments.find(segment => segment !== '' && segment !== '.');
    if (first?.toLowerCase() === '.git') {
      throw new InvalidSourceError('The files must not have a .git folder');
    }
  }
  await run('tar', ['-xf', tarPath, '-C', folder], options);
  await rm(tarPath);
}

/** Returns the files and links in a folder by their path, after a check of the links. */
async function listFiles(folder: string): Promise<Map<string, Stats>> {
  const files = new Map<string, Stats>();
  const visit = async (parent: string): Promise<void> => {
    for (const name of await readdir(join(folder, parent))) {
      const path = join(parent, name);
      const stats = await lstat(join(folder, path));
      if (stats.isDirectory()) {
        await visit(path);
      } else if (stats.isFile()) {
        files.set(path, stats);
      } else if (stats.isSymbolicLink()) {
        checkLink(path, await readlink(join(folder, path)));
        files.set(path, stats);
      } else {
        throw new InvalidSourceError(`${path} is neither a file nor a link`);
      }
    }
  };
  await visit('');
  return files;
}

/**
 * Checks that a link stays in the tree. Its target can only go up at its start: after a name, which can be
 * another link, `..` could lead anywhere.
 *
 * @throws {InvalidSourceError}
 */
function checkLink(path: string, target: string): void {
  const depth = path.split('/').length - 1;
  const segments = target.split('/').filter(segment => segment !== '' && segment !== '.');
  const upCount = segments.filter(segment => segment === '..').length;
  const startsWithAll = segments.slice(0, upCount).every(segment => segment === '..');
  if (target.startsWith('/') || !startsWithAll || upCount > depth) {
    throw new InvalidSourceError(`The link ${path} leads out of the repo, or may do so`);
  }
}

async function readPathList(path: string): Promise<string[]> {
  if (!(await findStats(path))) {
    return [];
  }
  return PathListSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

/** A folder with the files of a repo and what builds made. Never follows the links in it. */
class WorkTree {
  private readonly root: string;
  /** The time to give to the files that change, or null to keep their own. */
  private readonly changedAt: Date | null;
  /** The paths that are known to be folders, and not links to one. */
  private readonly folders = new Set(['.']);

  constructor(root: string, changedAt: Date | null) {
    this.root = root;
    this.changedAt = changedAt;
  }

  /** Deletes a file, and the folders that are then empty. */
  async delete(path: string): Promise<void> {
    if (!(await this.hasFolder(dirname(path)))) {
      return;
    }
    const stats = await findStats(join(this.root, path));
    // A build may have replaced it with a folder
    if (stats && !stats.isDirectory()) {
      await removeTree(join(this.root, path));
    }
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      try {
        await rmdir(join(this.root, parent));
      } catch {
        // It has other files
        return;
      }
      this.folders.delete(parent);
    }
  }

  /** Moves a new file or link to its place, unless the one there is the same. */
  async update(path: string, newPath: string, newStats: Stats): Promise<void> {
    await this.makeFolder(dirname(path));
    const target = join(this.root, path);
    const stats = await findStats(target);
    if (stats && (await hasSameContent(target, stats, newPath, newStats))) {
      if (stats.isFile() && !hasSameMode(stats, newStats)) {
        await chmod(target, newStats.mode & 0o777);
      }
      return;
    }
    if (stats) {
      await removeTree(target);
    }
    if (this.changedAt && newStats.isFile()) {
      await utimes(newPath, this.changedAt, this.changedAt);
    }
    await rename(newPath, target);
  }

  /** Returns whether there is a folder at a path, without a link on the way. */
  private async hasFolder(path: string): Promise<boolean> {
    if (this.folders.has(path)) {
      return true;
    }
    const isFolder =
      (await this.hasFolder(dirname(path))) &&
      (await findStats(join(this.root, path)))?.isDirectory() === true;
    if (isFolder) {
      this.folders.add(path);
    }
    return isFolder;
  }

  /** Makes sure that there is a folder at a path, instead of any link or file there. */
  private async makeFolder(path: string): Promise<void> {
    if (await this.hasFolder(path)) {
      return;
    }
    await this.makeFolder(dirname(path));
    await removeTree(join(this.root, path));
    await mkdir(join(this.root, path));
    this.folders.add(path);
  }
}

async function hasSameContent(
  path: string,
  stats: Stats,
  otherPath: string,
  otherStats: Stats,
): Promise<boolean> {
  if (stats.isSymbolicLink() && otherStats.isSymbolicLink()) {
    return (await readlink(path)) === (await readlink(otherPath));
  }
  if (!stats.isFile() || !otherStats.isFile() || stats.size !== otherStats.size) {
    return false;
  }
  const [content, otherContent] = await Promise.all([readFile(path), readFile(otherPath)]);
  return content.equals(otherContent);
}

function hasSameMode(stats: Stats, otherStats: Stats): boolean {
  return (stats.mode & EXECUTABLE_BITS) === (otherStats.mode & EXECUTABLE_BITS);
}
