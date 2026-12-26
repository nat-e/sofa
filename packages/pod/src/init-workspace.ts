import {chmod, mkdir, readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {clonePrepared} from './clone-prepared.ts';
import {CLONING_MARKER, FROM_PREPARED_MARKER, INITIALIZED_MARKER} from './markers.ts';
import {removeTree} from './remove-tree.ts';

interface InitOptions {
  /** The owner of the volume: a `workspace` keeps its files, a `prepare` starts over. */
  mode: 'workspace' | 'prepare';
  /** The folder of the volume. */
  volume: string;
  /** The folder of the prepared copy to clone, if there is one. */
  prepared?: string;
  /** The folders to create in the volume. */
  folders: readonly string[];
  /** The folders to create that only last as long as the pod. */
  runtimeFolders: readonly string[];
}

/**
 * Fills a volume before anything else in its pod starts, from the prepared copy if there is one, and
 * creates the folders that the services mount. A workspace only gets its files once, even if an attempt
 * stops halfway. A prepare always starts over.
 */
export async function initWorkspace({
  mode,
  volume,
  prepared,
  folders,
  runtimeFolders,
}: InitOptions): Promise<void> {
  if (mode === 'prepare') {
    await emptyVolume(volume);
    if (prepared !== undefined) {
      await clonePrepared(prepared, volume);
    }
  } else {
    await fillOnce(volume, prepared);
  }

  for (const folder of [...folders, ...runtimeFolders]) {
    await mkdir(folder, {recursive: true});
  }
  for (const folder of runtimeFolders) {
    // The volume's group makes new folders 2775, which s6-overlay refuses for `/run`
    await chmod(folder, 0o755);
  }
}

/** Fills the volume of a workspace, unless it has its files already. */
async function fillOnce(volume: string, prepared?: string): Promise<void> {
  const names = await listNames(volume);
  if (names.includes(INITIALIZED_MARKER)) {
    return;
  }
  const cloningMarker = join(volume, CLONING_MARKER);
  if (!names.includes(CLONING_MARKER)) {
    // Workspaces from before there were markers have files here once they have started
    const oldNames = [
      ...(await listNames(join(volume, 'repos'))),
      ...(await listNames(join(volume, 'home'))),
    ];
    // Without a copy, nothing takes the place of files such as those of a service
    if (prepared === undefined || oldNames.length > 0) {
      await writeFile(join(volume, INITIALIZED_MARKER), '');
      return;
    }
    await writeFile(cloningMarker, '');
  }

  // The marker stays until the end, so that an attempt after this one starts over too
  await emptyVolume(volume, CLONING_MARKER);
  if (prepared !== undefined) {
    await clonePrepared(prepared, volume);
    await writeFile(join(volume, FROM_PREPARED_MARKER), '');
  }
  await rename(cloningMarker, join(volume, INITIALIZED_MARKER));
}

/** Deletes everything in a volume, except for the entry `keptName`. */
async function emptyVolume(volume: string, keptName?: string): Promise<void> {
  for (const name of await listNames(volume)) {
    if (name !== keptName) {
      await removeTree(join(volume, name));
    }
  }
}

/** Returns the names of a folder's entries, or none if it does not exist. */
async function listNames(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}
