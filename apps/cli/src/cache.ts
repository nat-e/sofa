import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  type Settings,
  type StatusResponse,
  StatusResponseSchema,
  type Workspace,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
} from '@sofa/contract';
import {z} from 'zod';
import {fetchStatus, fetchWorkspaces} from './api.ts';
import {CliError} from './cli-error.ts';
import {cacheDir, loadApiUrl} from './config.ts';
import {spawnSelf} from './self-spawn.ts';

/** The time between the end of a refresh and the start of the next one. */
const REFRESH_COOLDOWN_MS = 5_000;
/** The time a refresh can run before another one takes over. */
const STALE_LOCK_MS = 15_000;
/** The time a refresh has to start and write its PID in the lock. */
const START_TIMEOUT_MS = 5_000;
/** The time a lock can be unreadable, as its owner may still be writing it. */
const UNREADABLE_LOCK_MS = 1_000;

/** The hidden command that refreshes a cache in the background, see `runBackgroundRefresh`. */
export const REFRESH_COMMAND = '_refresh-cache';

const StampSchema = z.object({
  apiUrl: z.string(),
  /** The time of the API's answer. */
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
  async read(apiUrl: string): Promise<{answer: Answer; fetchedAt: string} | undefined> {
    try {
      const content: unknown = JSON.parse(await readFile(this.path(apiUrl), 'utf8'));
      const stamp = StampSchema.parse(content);
      return stamp.apiUrl === apiUrl
        ? {answer: this.schema.parse(content), fetchedAt: stamp.fetchedAt}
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
      await this.write(apiUrl, change(cached.answer), cached.fetchedAt);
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
      await spawnSelf([REFRESH_COMMAND, this.name, cacheKey(apiUrl), token]);
    } catch {
      await releaseLock(path, token);
    }
  }

  /**
   * Asks the API, and keeps its answer unless another command changed the cache meanwhile, or
   * `isOwner` says that another refresh took over.
   */
  async refresh(apiUrl: string, isOwner: () => Promise<boolean>): Promise<void> {
    const path = this.path(apiUrl);
    const before = await modifiedAt(path);
    const answer = await this.request(apiUrl);
    // Another command's answer is more recent than this one, which may lack what it changed
    if ((await modifiedAt(path)) === before && (await isOwner())) {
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

const CACHES = {
  status: new Cache('status', z.object({status: StatusResponseSchema}), async apiUrl => ({
    status: await fetchStatus(apiUrl),
  })),
  workspaces: new Cache('workspaces', WorkspaceListResponseSchema, apiUrl =>
    fetchWorkspaces(apiUrl, {includeArchived: false}),
  ),
};

/** The control plane's status. */
export const statusCache = {
  /** Returns the last known status and its time, or undefined if there is none. */
  async read(apiUrl: string): Promise<{status: StatusResponse; fetchedAt: string} | undefined> {
    const cached = await CACHES.status.read(apiUrl);
    return cached && {status: cached.answer.status, fetchedAt: cached.fetchedAt};
  },

  /**
   * Asks the API for the status, and keeps it.
   *
   * @throws {CliError} If the request fails, which leaves the last known status as it was.
   */
  async fetch(apiUrl: string): Promise<StatusResponse> {
    return (await CACHES.status.fetch(apiUrl)).status;
  },

  /** Puts the current settings in the last known status, which stays as old as it was. */
  async patch(apiUrl: string, {paused, maxLargeWorkspaces}: Settings): Promise<void> {
    await CACHES.status.update(apiUrl, ({status}) => ({
      status: {...status, paused, maxLargeWorkspaces},
    }));
  },

  /** Starts a process that refreshes the status, unless one runs or just did. Never waits for it. */
  refreshInBackground(apiUrl: string): Promise<void> {
    return CACHES.status.refreshInBackground(apiUrl);
  },
};

/** The workspaces, without the removed ones. */
export const workspacesCache = {
  /** Returns the last known workspaces and their time, or undefined if there are none. */
  async read(apiUrl: string): Promise<{workspaces: Workspace[]; fetchedAt: string} | undefined> {
    const cached = await CACHES.workspaces.read(apiUrl);
    return cached && {workspaces: cached.answer.workspaces, fetchedAt: cached.fetchedAt};
  },

  /**
   * Asks the API for the workspaces, and keeps them.
   *
   * @throws {CliError} If the request fails, which leaves the last known workspaces as they were.
   */
  fetch(apiUrl: string): Promise<WorkspaceListResponse> {
    return CACHES.workspaces.fetch(apiUrl);
  },

  /** Starts a process that refreshes them, unless one runs or just did. Never waits for it. */
  refreshInBackground(apiUrl: string): Promise<void> {
    return CACHES.workspaces.refreshInBackground(apiUrl);
  },

  /** Adds a workspace to the last known ones, or replaces it. Takes it out if it was removed. */
  async upsert(apiUrl: string, workspace: Workspace): Promise<void> {
    if (workspace.state === 'archived') {
      await workspacesCache.remove(apiUrl, workspace.id);
      return;
    }
    await CACHES.workspaces.update(apiUrl, ({workspaces}) => {
      const isKnown = workspaces.some(({id}) => id === workspace.id);
      return {
        workspaces: isKnown
          ? workspaces.map(known => (known.id === workspace.id ? workspace : known))
          : [workspace, ...workspaces],
      };
    });
  },

  /** Takes the workspace with this ID out of the last known ones. */
  async remove(apiUrl: string, id: string): Promise<void> {
    await CACHES.workspaces.update(apiUrl, ({workspaces}) => ({
      workspaces: workspaces.filter(workspace => workspace.id !== id),
    }));
  },
};

/** The arguments of `REFRESH_COMMAND`: a cache's name, an API's cache key and a lock's token. */
const RefreshArgsSchema = z.tuple([
  z.enum(['status', 'workspaces']),
  z.string().regex(/^[0-9a-f]{12}$/),
  z.string(),
]);

/**
 * Runs `REFRESH_COMMAND` with the arguments that `refreshInBackground` gave it: does the refresh,
 * then releases its lock. A refresh that fails leaves the last known answer, as nobody would see
 * why. Changes nothing once another refresh has taken over the lock.
 *
 * @throws {CliError} If the arguments are invalid.
 */
export async function runBackgroundRefresh(args: readonly string[]): Promise<void> {
  const parsed = RefreshArgsSchema.safeParse(args);
  if (!parsed.success) {
    throw new CliError(`Invalid arguments for ${REFRESH_COMMAND}: ${args.join(' ')}`);
  }
  const [name, key, token] = parsed.data;
  // Not from the API's URL, which may no longer be readable: the lock must be released even then
  const directory = join(cacheDir(), key);
  const path = lockPath(directory, name);
  const lock = await readLock(path);
  if (lock?.token !== token) {
    return;
  }

  const isOwner = async () => (await readLock(path))?.token === token;
  try {
    await writeAtomically(path, JSON.stringify({...lock, pid: process.pid}));
    const apiUrl = await loadApiUrl();
    if (apiCacheDir(apiUrl) === directory) {
      await CACHES[name].refresh(apiUrl, isOwner);
    } else {
      // The API's URL changed, so nothing was checked. Without its lock, this refresh ends here
      await releaseLock(path, token);
    }
  } catch {
    // Such as when offline
  } finally {
    if (await isOwner()) {
      await writeAtomically(checkedPath(directory, name), '').catch(() => undefined);
      await releaseLock(path, token);
    }
  }
}

/** Returns the directory of an API's cache. Each has its own, such as a local one next to klabs'. */
function apiCacheDir(apiUrl: string): string {
  return join(cacheDir(), cacheKey(apiUrl));
}

function cacheKey(apiUrl: string): string {
  return createHash('sha256').update(apiUrl).digest('hex').slice(0, 12);
}

/** Returns the path of the empty file that was modified when the last refresh ended. */
function checkedPath(directory: string, name: string): string {
  return join(directory, `${name}.checked`);
}

function lockPath(directory: string, name: string): string {
  return join(directory, `${name}.lock`);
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
