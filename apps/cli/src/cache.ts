import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  StatusResponseSchema,
  type Workspace,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
} from '@sofa/contract';
import {z} from 'zod';
import {fetchStatus, fetchWorkspaces} from './api.ts';
import {cacheDir, loadApiUrl} from './config.ts';
import {spawnSelf} from './self-spawn.ts';

/** How long after a refresh ends the next one can start. */
const REFRESH_COOLDOWN_MS = 5_000;
/** How long a refresh can run before another one takes over. */
const STALE_LOCK_MS = 15_000;
/** How long a refresh has to start and write its PID in the lock. */
const START_TIMEOUT_MS = 5_000;
/** How long a lock can be unreadable, as its owner may still be writing it. */
const UNREADABLE_LOCK_MS = 1_000;

/** The hidden command that `refreshInBackground` runs, with a target and a token. */
export const REFRESH_COMMAND = '_refresh-cache';

const StampSchema = z.object({
  apiUrl: z.string(),
  /** When the API gave this answer. */
  fetchedAt: z.iso.datetime(),
});

/** The content of a lock, which only exists while a refresh runs. */
const LockSchema = z.object({
  token: z.string(),
  /** The process that refreshes, or null until it has started. */
  pid: z.number().int().positive().nullable(),
  startedAt: z.number(),
});
type Lock = z.infer<typeof LockSchema>;

/**
 * The API's last answer to one request, kept in a file for each API so that commands work without
 * the network. The cache is only a convenience: when its files cannot be read or written, commands
 * act as if there was none.
 */
class Cache<Answer extends object> {
  private readonly name: string;
  private readonly schema: z.ZodType<Answer>;
  private readonly request: (apiUrl: string) => Promise<Answer>;

  constructor(
    name: string,
    schema: z.ZodType<Answer>,
    request: (apiUrl: string) => Promise<Answer>,
  ) {
    this.name = name;
    this.schema = schema;
    this.request = request;
  }

  /** Returns the last known answer and its time, or undefined if there is none. */
  async read(apiUrl: string): Promise<(Answer & {fetchedAt: string}) | undefined> {
    try {
      const content: unknown = JSON.parse(await readFile(this.path(apiUrl), 'utf8'));
      const stamp = StampSchema.parse(content);
      return stamp.apiUrl === apiUrl
        ? {...this.schema.parse(content), fetchedAt: stamp.fetchedAt}
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Asks the API, and keeps its answer.
   *
   * @throws {CliError} If the request fails, which leaves the last known answer as it was.
   */
  async fetch(apiUrl: string): Promise<Answer> {
    const answer = await this.request(apiUrl);
    await this.write(apiUrl, answer, new Date().toISOString());
    return answer;
  }

  /** Changes the last known answer, if there is one. */
  async update(apiUrl: string, change: (answer: Answer) => Answer): Promise<void> {
    const cached = await this.read(apiUrl);
    if (cached) {
      await this.write(apiUrl, change(cached), cached.fetchedAt);
    }
  }

  /** Starts a process that refreshes the cache, unless one runs or just did. Never waits for it. */
  async refreshInBackground(apiUrl: string): Promise<void> {
    const directory = apiCacheDir(apiUrl);
    const checkedAt = await modifiedAt(checkedPath(directory, this.name));
    if (checkedAt !== undefined && isWithin(REFRESH_COOLDOWN_MS, checkedAt)) {
      return;
    }

    const path = lockPath(directory, this.name);
    const token = await claimLock(directory, path);
    if (token === undefined) {
      return;
    }
    try {
      await spawnSelf([REFRESH_COMMAND, this.name, token]);
    } catch {
      await releaseLock(path, token);
    }
  }

  /** Asks the API, and keeps its answer unless another command changed the cache meanwhile. */
  async refresh(apiUrl: string): Promise<void> {
    const path = this.path(apiUrl);
    const before = await modifiedAt(path);
    const answer = await this.request(apiUrl);
    // Another command's answer is more recent than this one, which may lack what it changed
    if ((await modifiedAt(path)) === before) {
      await this.write(apiUrl, answer, new Date().toISOString());
    }
  }

  private async write(apiUrl: string, answer: Answer, fetchedAt: string): Promise<void> {
    try {
      await mkdir(apiCacheDir(apiUrl), {recursive: true, mode: 0o700});
      await writeAtomically(this.path(apiUrl), JSON.stringify({...answer, apiUrl, fetchedAt}));
    } catch {
      // The command itself worked
    }
  }

  private path(apiUrl: string): string {
    return join(apiCacheDir(apiUrl), `${this.name}.json`);
  }
}

/** The workspaces, without the removed ones. */
export const workspacesCache = new Cache('workspaces', WorkspaceListResponseSchema, apiUrl =>
  fetchWorkspaces(apiUrl, {includeArchived: false}),
);

/** The control plane's status. */
export const statusCache = new Cache(
  'status',
  z.object({status: StatusResponseSchema}),
  async apiUrl => ({status: await fetchStatus(apiUrl)}),
);

const CACHES = {workspaces: workspacesCache, status: statusCache};
/** The name of a cache, as `REFRESH_COMMAND` takes it. */
export type CacheName = keyof typeof CACHES;

/** Returns whether a cache has this name. */
export function isCacheName(name: string): name is CacheName {
  return Object.hasOwn(CACHES, name);
}

/** Adds a workspace to the cached ones, or replaces it. Takes it out if it was removed. */
export async function upsertCachedWorkspace(apiUrl: string, workspace: Workspace): Promise<void> {
  if (workspace.state === 'archived') {
    await removeCachedWorkspace(apiUrl, workspace.id);
    return;
  }
  await workspacesCache.update(apiUrl, ({workspaces}): WorkspaceListResponse => {
    const isKnown = workspaces.some(({id}) => id === workspace.id);
    return {
      workspaces: isKnown
        ? workspaces.map(known => (known.id === workspace.id ? workspace : known))
        : [workspace, ...workspaces],
    };
  });
}

/** Takes the workspace with this ID out of the cached ones. */
export async function removeCachedWorkspace(apiUrl: string, id: string): Promise<void> {
  await workspacesCache.update(apiUrl, ({workspaces}) => ({
    workspaces: workspaces.filter(workspace => workspace.id !== id),
  }));
}

/**
 * Does the refresh for which `refreshInBackground` claimed a lock with this token, then releases it.
 * Never fails, as nobody would see why: the last known answer stays instead. Does nothing if another
 * refresh has taken over the lock.
 */
export async function runBackgroundRefresh(name: CacheName, token: string): Promise<void> {
  const directory = await findLockedDir(name, token);
  if (directory === undefined) {
    return;
  }

  const path = lockPath(directory, name);
  try {
    const lock = await readLock(path);
    await writeAtomically(path, JSON.stringify({...lock, pid: process.pid}));
    await CACHES[name].refresh(await loadApiUrl());
  } catch {
    // Such as when offline
  } finally {
    await writeAtomically(checkedPath(directory, name), '').catch(() => undefined);
    await releaseLock(path, token);
  }
}

/** Returns the directory of an API's cache. Each has its own, such as a local one next to klabs'. */
function apiCacheDir(apiUrl: string): string {
  return join(cacheDir(), createHash('sha256').update(apiUrl).digest('hex').slice(0, 12));
}

/** Returns the path of the empty file that was modified when the last refresh ended. */
function checkedPath(directory: string, name: string): string {
  return join(directory, `${name}.checked`);
}

function lockPath(directory: string, name: string): string {
  return join(directory, `${name}.lock`);
}

/**
 * Returns the directory where a cache's lock has this token. Searches for it, as the API's URL may no
 * longer be readable, and the lock must be released even then.
 */
async function findLockedDir(name: CacheName, token: string): Promise<string | undefined> {
  const names = await readdir(cacheDir()).catch(() => []);
  for (const directory of names.map(entry => join(cacheDir(), entry))) {
    if ((await readLock(lockPath(directory, name)))?.token === token) {
      return directory;
    }
  }
  return undefined;
}

/** Creates a lock and returns its token, or undefined if another process has it. */
async function claimLock(directory: string, path: string): Promise<string | undefined> {
  const createdAt = await modifiedAt(path);
  if (createdAt !== undefined) {
    const lock = await readLock(path);
    if (lock ? isActive(lock) : isWithin(UNREADABLE_LOCK_MS, createdAt)) {
      return undefined;
    }
    await releaseLock(path, lock?.token);
  }

  const lock: Lock = {token: randomUUID(), pid: null, startedAt: Date.now()};
  try {
    await mkdir(directory, {recursive: true, mode: 0o700});
    await writeFile(path, JSON.stringify(lock), {flag: 'wx', mode: 0o600});
    return lock.token;
  } catch {
    // Another process was faster, or the directory is read-only
    return undefined;
  }
}

/** Deletes a lock if it still has this token, or is still unreadable when there is none. */
async function releaseLock(path: string, token: string | undefined): Promise<void> {
  if ((await readLock(path))?.token === token) {
    await rm(path, {force: true}).catch(() => undefined);
  }
}

async function readLock(path: string): Promise<Lock | undefined> {
  try {
    return LockSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Returns whether the refresh that owns a lock still runs. */
function isActive({pid, startedAt}: Lock): boolean {
  if (pid === null) {
    return isWithin(START_TIMEOUT_MS, startedAt);
  }
  return isWithin(STALE_LOCK_MS, startedAt) && isPidAlive(pid);
}

function isPidAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    // The refresh runs as the same user, so this is not for lack of permission
    return false;
  }
}

/** Returns whether a time is this close to now, on either side in case the clock was set back. */
function isWithin(durationMs: number, time: number): boolean {
  return Math.abs(Date.now() - time) < durationMs;
}

/** Returns when a file was last modified, or undefined if it does not exist. */
async function modifiedAt(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Replaces a file that only this user can read, so that others never read half of it. */
async function writeAtomically(path: string, content: string): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, {mode: 0o600});
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, {force: true});
    throw error;
  }
}
