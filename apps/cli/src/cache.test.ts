import {once} from 'node:events';
import {readdir, readFile, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import type {Workspace} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FIX, STATUS} from '../test/fixtures.ts';
import {runBackgroundRefresh, statusCache, workspacesCache} from './cache.ts';
import {cacheDir} from './config.ts';
import {buildSelfSpawnArgs, spawnSelf} from './self-spawn.ts';

const TAXES: Workspace = {...FIX, id: '0197f3a0-0000-7000-8000-000000000001', name: 'taxes'};

let server: Server;
let apiUrl: string;
let requestCount: number;
let answer: {status: number; body: unknown};
/** Runs before the server answers. */
let beforeAnswer: () => Promise<void>;

beforeEach(async () => {
  requestCount = 0;
  answer = {status: 200, body: {workspaces: [FIX]}};
  beforeAnswer = () => Promise.resolve();
  server = createServer(async (_request, response) => {
    requestCount += 1;
    await beforeAnswer();
    response.writeHead(answer.status).end(JSON.stringify(answer.body));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  apiUrl = `http://localhost:${port}`;
  vi.stubEnv('SOFA_API_URL', apiUrl);
});

afterEach(() => {
  vi.unstubAllEnvs();
  server.close();
});

/** Returns the path of a file of the only API in the cache. */
async function cachePath(file: string): Promise<string> {
  const directories = await readdir(cacheDir());
  expect(directories).toHaveLength(1);
  return join(cacheDir(), directories[0] ?? '', file);
}

async function cachedNames(): Promise<string[] | undefined> {
  const cached = await workspacesCache.read(apiUrl);
  return cached?.workspaces.map(({name}) => name);
}

describe('Cache', () => {
  it('keeps the answer of each API apart', async () => {
    const otherUrl = `${apiUrl}/other`;
    await workspacesCache.fetch(apiUrl);
    answer.body = {workspaces: [TAXES]};
    await workspacesCache.fetch(otherUrl);

    expect(await workspacesCache.read(apiUrl)).toMatchObject({workspaces: [FIX]});
    expect(await workspacesCache.read(otherUrl)).toMatchObject({workspaces: [TAXES]});
    const directories = await readdir(cacheDir());
    expect(directories).toHaveLength(2);
    expect(directories.every(name => /^[0-9a-f]{12}$/.test(name))).toBe(true);
  });

  it('keeps the answer and its time in a file only the user can read', async () => {
    answer.body = STATUS;
    await statusCache.fetch(apiUrl);

    const path = await cachePath('status.json');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      apiUrl,
      fetchedAt: expect.stringMatching(/^\d{4}-.*Z$/),
      status: STATUS,
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(path, '..'))).mode & 0o777).toBe(0o700);
    // No temporary file is left
    expect(await readdir(join(path, '..'))).toEqual(['status.json']);
  });

  it.each([
    ['is not JSON', () => '{"apiUrl": '],
    ['has another shape', () => JSON.stringify({apiUrl, workspaces: [{}]})],
    [
      'is of another API',
      () =>
        JSON.stringify({apiUrl: 'http://other', fetchedAt: '2026-12-25T10:00:00Z', workspaces: []}),
    ],
  ])('is empty when its file %s', async (_reason, content) => {
    await workspacesCache.fetch(apiUrl);
    expect(await cachedNames()).toEqual(['fix-login']);

    await writeFile(await cachePath('workspaces.json'), content());

    expect(await cachedNames()).toBeUndefined();
  });

  it('keeps the last answer when a request fails', async () => {
    await workspacesCache.fetch(apiUrl);
    answer = {status: 503, body: {}};

    await expect(workspacesCache.fetch(apiUrl)).rejects.toThrow('HTTP 503');

    expect(await cachedNames()).toEqual(['fix-login']);
  });

  it('does not make commands fail when it cannot be written', async () => {
    // A file where the directory should be
    await writeFile(cacheDir(), '');

    expect(await workspacesCache.fetch(apiUrl)).toEqual({workspaces: [FIX]});
    await workspacesCache.upsert(apiUrl, TAXES);
    await workspacesCache.refreshInBackground(apiUrl);
    expect(spawnSelf).not.toHaveBeenCalled();
  });
});

describe('cached workspaces', () => {
  it('are added, replaced and removed by ID', async () => {
    await workspacesCache.fetch(apiUrl);
    const fetchedAt = (await workspacesCache.read(apiUrl))?.fetchedAt;

    await workspacesCache.upsert(apiUrl, TAXES);
    expect(await cachedNames()).toEqual(['taxes', 'fix-login']);

    await workspacesCache.upsert(apiUrl, {...FIX, state: 'asleep'});
    const cached = await workspacesCache.read(apiUrl);
    expect(cached?.workspaces.map(({state}) => state)).toEqual(['running', 'asleep']);
    expect(cached?.fetchedAt).toBe(fetchedAt);

    await workspacesCache.remove(apiUrl, FIX.id);
    expect(await cachedNames()).toEqual(['taxes']);

    await workspacesCache.upsert(apiUrl, {...TAXES, state: 'archived'});
    expect(await cachedNames()).toEqual([]);
  });

  it('are not created from only one workspace', async () => {
    await workspacesCache.upsert(apiUrl, FIX);

    expect(await cachedNames()).toBeUndefined();
  });
});

describe('background refresh', () => {
  /** Starts a refresh, and returns the arguments of its process, with the token of its lock. */
  async function start(): Promise<{args: string[]; token: string}> {
    vi.mocked(spawnSelf).mockClear();
    await workspacesCache.refreshInBackground(apiUrl);
    expect(spawnSelf).toHaveBeenCalledExactlyOnceWith([
      '_refresh-cache',
      'workspaces',
      expect.stringMatching(/^[0-9a-f]{12}$/),
      expect.any(String),
    ]);
    const [, ...args] = vi.mocked(spawnSelf).mock.calls[0]?.[0] ?? [];
    return {args, token: args[2] ?? ''};
  }

  /** Expects that no refresh can start. */
  async function expectNoStart(): Promise<void> {
    vi.mocked(spawnSelf).mockClear();
    await workspacesCache.refreshInBackground(apiUrl);
    expect(spawnSelf).not.toHaveBeenCalled();
  }

  async function writeLock(lock: object): Promise<void> {
    await writeFile(await cachePath('workspaces.lock'), JSON.stringify(lock));
  }

  async function readLock(): Promise<unknown> {
    return JSON.parse(await readFile(await cachePath('workspaces.lock'), 'utf8'));
  }

  it('writes the cache, releases its lock and lets others wait', async () => {
    const {args, token} = await start();
    expect(await readLock()).toEqual({token, pid: null, startedAt: expect.any(Number)});
    beforeAnswer = async () => {
      expect(await readLock()).toMatchObject({token, pid: process.pid});
    };

    await runBackgroundRefresh(args);

    expect(await cachedNames()).toEqual(['fix-login']);
    expect((await readdir(await cachePath('.'))).toSorted()).toEqual([
      'workspaces.checked',
      'workspaces.json',
    ]);
    await expectNoStart();

    const past = new Date(Date.now() - 6_000);
    await utimes(await cachePath('workspaces.checked'), past, past);
    await start();
  });

  it('starts once when many commands need it', async () => {
    await Promise.all(Array.from({length: 10}, () => workspacesCache.refreshInBackground(apiUrl)));

    expect(spawnSelf).toHaveBeenCalledTimes(1);
  });

  it('is separate for each cache', async () => {
    await start();
    await statusCache.refreshInBackground(apiUrl);

    expect(spawnSelf).toHaveBeenCalledTimes(2);
  });

  it('releases its lock when the process cannot start', async () => {
    vi.mocked(spawnSelf).mockRejectedValueOnce(new Error('EAGAIN'));
    await start();

    expect(await readdir(await cachePath('.'))).toEqual([]);
    await start();
  });

  it.each([
    ['its process runs', {pid: process.pid, age: 14_000}],
    ['its process starts', {pid: null, age: 4_000}],
  ])('waits for another while %s', async (_reason, {pid, age}) => {
    await start();
    await writeLock({token: 'other', pid, startedAt: Date.now() - age});

    await expectNoStart();
  });

  it.each([
    ['is dead', {pid: 2 ** 31 - 1, age: 1_000}],
    ['never started', {pid: null, age: 6_000}],
    ['takes too long', {pid: process.pid, age: 16_000}],
  ])('takes over from a process that %s', async (_reason, {pid, age}) => {
    await start();
    await writeLock({token: 'other', pid, startedAt: Date.now() - age});

    const {token} = await start();
    expect(await readLock()).toMatchObject({token});
  });

  it('waits a second for a lock it cannot read', async () => {
    await start();
    const path = await cachePath('workspaces.lock');
    await writeFile(path, '');
    await expectNoStart();

    const past = new Date(Date.now() - 2_000);
    await utimes(path, past, past);
    await start();
  });

  it('does nothing once another took its lock', async () => {
    const {args} = await start();
    const other = {token: 'other', pid: process.pid, startedAt: Date.now()};
    await writeLock(other);

    await runBackgroundRefresh(args);

    expect(requestCount).toBe(0);
    expect(await readLock()).toEqual(other);
  });

  it('changes nothing once another took its lock while it ran', async () => {
    await workspacesCache.fetch(apiUrl);
    const {args} = await start();
    const cache = await readFile(await cachePath('workspaces.json'), 'utf8');
    const checked = await cachePath('workspaces.checked');
    await writeFile(checked, '');
    const past = new Date('2026-12-25T10:00:00Z');
    await utimes(checked, past, past);
    const other = {token: 'other', pid: process.pid, startedAt: Date.now()};
    answer.body = {workspaces: [TAXES]};
    beforeAnswer = () => writeLock(other);

    await runBackgroundRefresh(args);

    expect(requestCount).toBe(2);
    expect(await readFile(await cachePath('workspaces.json'), 'utf8')).toBe(cache);
    expect((await stat(checked)).mtime).toEqual(past);
    expect(await readLock()).toEqual(other);
  });

  it("only releases its lock when the API's URL changed", async () => {
    const {args} = await start();
    vi.stubEnv('SOFA_API_URL', `${apiUrl}/other`);

    await runBackgroundRefresh(args);

    expect(requestCount).toBe(0);
    expect(await readdir(await cachePath('.'))).toEqual([]);
  });

  it('keeps the last answer when it fails', async () => {
    await workspacesCache.fetch(apiUrl);
    const {args} = await start();
    answer = {status: 503, body: {}};

    await runBackgroundRefresh(args);

    expect(await cachedNames()).toEqual(['fix-login']);
    expect(await readdir(await cachePath('.'))).not.toContain('workspaces.lock');
    await expectNoStart();
  });

  it('does not undo what another command changed while it ran', async () => {
    await workspacesCache.fetch(apiUrl);
    const {args} = await start();
    beforeAnswer = () => workspacesCache.remove(apiUrl, FIX.id);

    await runBackgroundRefresh(args);

    expect(requestCount).toBe(2);
    expect(await cachedNames()).toEqual([]);
  });

  it("releases its lock when the API's URL is missing", async () => {
    const {args} = await start();
    vi.stubEnv('SOFA_API_URL', '');
    vi.stubEnv('XDG_CONFIG_HOME', '/missing');

    await runBackgroundRefresh(args);

    expect(await readdir(await cachePath('.'))).toEqual(['workspaces.checked']);
  });

  it('does not bring back a cache that was deleted while it ran', async () => {
    const {args} = await start();
    beforeAnswer = () => rm(cacheDir(), {recursive: true});

    await runBackgroundRefresh(args);

    expect(requestCount).toBe(1);
    expect(await cachedNames()).toBeUndefined();
  });
});

describe('buildSelfSpawnArgs', () => {
  const args = ['_refresh-cache', 'status', '0123456789ab', 'token'];

  it('only passes the arguments to a compiled binary', () => {
    const argv = ['bun', '/$bunfs/root/sofa', 'ls', '--tsv'];

    expect(buildSelfSpawnArgs(args, {argv, execArgv: []})).toEqual(args);
  });

  it('passes the script and the options of Node', () => {
    const argv = ['/bin/node', '/sofa/src/main.ts', 'ls', '--tsv'];

    expect(buildSelfSpawnArgs(args, {argv, execArgv: ['--import', './a.ts']})).toEqual([
      ...['--import', './a.ts', '/sofa/src/main.ts'],
      ...args,
    ]);
  });
});
