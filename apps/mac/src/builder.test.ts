import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type BuildResult, MAX_BUILD_ERROR_LENGTH, type MacBuild} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createArchive} from '../test/create-archive.ts';
import {FakeApi} from '../test/fake-api.ts';
import {MacApi} from './api.ts';
import {Builder, type BuilderTimings} from './builder.ts';

const WORKSPACE_ID = randomUUID();
const TIMINGS: BuilderTimings = {
  ...{buildMs: 60_000, logIntervalMs: 20, cleanIntervalMs: 0},
  ...{minRetryMs: 10, maxRetryMs: 50},
};

let directory: string;
let folder: string;
let repo: string;
let api: FakeApi;
let shutdown: AbortController;
let running: Promise<void> | undefined;

beforeEach(async () => {
  vi.spyOn(console, 'info').mockReturnValue();
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'sofa-mac-')));
  folder = join(directory, 'sofa-mac');
  repo = join(directory, 'repo');
  mkdirSync(join(repo, 'ios'), {recursive: true});
  writeFileSync(join(repo, 'ios/main.swift'), 'v1');
  api = await FakeApi.start();
  shutdown = new AbortController();
});

afterEach(async () => {
  shutdown.abort();
  await running;
  running = undefined;
  api.close();
  vi.restoreAllMocks();
  rmSync(directory, {recursive: true, force: true});
});

function start(timings: Partial<BuilderTimings> = {}): void {
  const {signal} = shutdown;
  const builder = new Builder({
    ...{api: new MacApi(api.url, signal), folder, cpu: 'x86_64', signal},
    timings: {...TIMINGS, ...timings},
  });
  running = builder.run();
}

/** Puts a build in line, and returns it. */
function queue(command: string, fields: Partial<MacBuild> = {}): MacBuild {
  const build: MacBuild = {
    id: randomUUID(),
    workspaceId: WORKSPACE_ID,
    platform: 'ios',
    cpu: 'x86_64',
    repo: 'app',
    folder: null,
    command,
    output: 'build/**/*.app',
    ...fields,
  };
  api.kept.workspaces.push(build.workspaceId);
  api.kept.builds.push(build.id);
  api.line.push({build, source: createArchive(repo)});
  return build;
}

/** Waits for the end of a build. */
async function resultOf({id}: MacBuild): Promise<BuildResult> {
  await vi.waitFor(
    () => {
      expect(api.results.has(id)).toBe(true);
    },
    {timeout: 15_000},
  );
  const result = api.results.get(id);
  if (!result) {
    throw new Error('There is no result');
  }
  return result;
}

/** Returns whether a process runs, whose ID a build wrote to a file. */
function isRunning(pidPath: string): boolean {
  try {
    process.kill(Number(readFileSync(pidPath, 'utf8')), 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(existsSync(path)).toBe(true);
    },
    {timeout: 10_000},
  );
}

it('builds an app from the files, and moves it to its own folder', async () => {
  start();
  const build = queue(
    'mkdir -p build/x/My.app && cp main.swift build/x/My.app/ && echo "$SOFA_BUILD_ID ' +
      '$SOFA_BUILD_CPU $SOFA_BUILD_PLATFORM $(git rev-parse --show-prefix)" && echo warning >&2',
    {folder: 'ios'},
  );

  const outputPath = join(folder, 'builds', build.id, 'app.app');
  expect(await resultOf(build)).toEqual({ok: true, outputPath});

  expect(readFileSync(join(outputPath, 'main.swift'), 'utf8')).toBe('v1');
  const text = api.logOf(build.id);
  expect(text).toContain(`${build.id} x86_64 ios ios/\n`);
  expect(text).toContain('warning\n');
  expect(existsSync(join(folder, 'workspaces', WORKSPACE_ID, 'app/tree/ios/build/x/My.app'))).toBe(
    false,
  );
});

it('builds for the processor of the build, and not that of the Mac', async () => {
  start();
  const build = queue('mkdir build && echo "$SOFA_BUILD_PLATFORM $SOFA_BUILD_CPU" > build/a.apk', {
    ...{platform: 'android', cpu: 'arm64', output: 'build/*.apk'},
  });

  await resultOf(build);

  expect(readFileSync(join(folder, 'builds', build.id, 'app.apk'), 'utf8')).toBe('android arm64\n');
});

it('goes on from the last build of the workspace', async () => {
  start();
  const command = 'cat cache; cp main.swift cache; mkdir -p build/a.app';
  await resultOf(queue(command, {folder: 'ios'}));
  writeFileSync(join(repo, 'ios/main.swift'), 'v2');
  const second = queue(command, {folder: 'ios'});
  await resultOf(second);
  const other = queue(command, {folder: 'ios', workspaceId: randomUUID()});
  await resultOf(other);

  expect(api.logOf(second.id)).toBe('v1');
  expect(api.logOf(other.id)).toContain('No such file');
});

it('takes the newest match of the output, of the kind that the platform needs', async () => {
  start();
  const build = queue(
    'mkdir build && echo old > build/b.apk && echo new > build/a.apk && mkdir build/c.apk && ' +
      'touch -t 202001010000 build/b.apk && touch build/d.app',
    {platform: 'android', output: 'build/*'},
  );

  const result = await resultOf(build);

  expect(result).toEqual({ok: true, outputPath: join(folder, 'builds', build.id, 'app.apk')});
  expect(readFileSync(join(folder, 'builds', build.id, 'app.apk'), 'utf8')).toBe('new\n');
});

describe('fails', () => {
  beforeEach(() => {
    start();
  });

  it('with the exit code of the command, and the end of its log', async () => {
    const build = queue('echo "no such module"; exit 65');

    expect(await resultOf(build)).toEqual({
      ok: false,
      error: 'The command failed with exit code 65',
    });
    expect(api.logOf(build.id)).toBe('no such module\n');
  });

  it('without an app', async () => {
    expect(await resultOf(queue('mkdir other.app'))).toEqual({
      ok: false,
      error: 'The command left no .app at build/**/*.app',
    });
  });

  it('with the start of an error that is too long', async () => {
    const output = `${'a'.repeat(1_019)}.app`;

    const result = await resultOf(queue('true', {output}));

    expect(result.ok ? '' : result.error).toHaveLength(MAX_BUILD_ERROR_LENGTH);
  });

  it('with an app that is a link out of the tree', async () => {
    mkdirSync(join(directory, 'other.app'));
    const build = queue(`mkdir build && ln -s '${directory}/other.app' build/a.app`);

    expect(await resultOf(build)).toMatchObject({ok: false});
    expect(existsSync(join(directory, 'other.app'))).toBe(true);
  });

  it('without its folder', async () => {
    expect(await resultOf(queue('true', {folder: 'android'}))).toEqual({
      ok: false,
      error: 'The repo has no folder android',
    });
  });

  it('with a link to nothing as its folder, and keeps what earlier builds made', async () => {
    await resultOf(queue('mkdir -p Pods build/a.app'));
    symlinkSync('gone', join(repo, 'android'));

    expect(await resultOf(queue('true', {folder: 'android'}))).toEqual({
      ok: false,
      error: 'The repo has no folder android',
    });
    expect(existsSync(join(folder, 'workspaces', WORKSPACE_ID, 'app/tree/Pods'))).toBe(true);
  });

  it('with a link out of the repo', async () => {
    symlinkSync('/etc', join(repo, 'etc'));

    expect(await resultOf(queue('true'))).toMatchObject({
      ok: false,
      error: expect.stringContaining('The link etc leads out of the repo'),
    });
  });
});

describe('no process of a build is left', () => {
  // The last one is like Gradle's daemon: in a session of its own, and nobody's child
  const DAEMONS = `
    sleep 300 & echo $! > "$OUT/child"
    node -e '
      const {spawn} = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
        {detached: true, stdio: "ignore"});
      require("node:fs").writeFileSync(process.env.OUT + "/daemon", String(child.pid));
      child.unref();
    '
  `;
  let pids: string[];

  beforeEach(() => {
    vi.stubEnv('OUT', directory);
    pids = [join(directory, 'child'), join(directory, 'daemon')];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const path of pids) {
      expect({wasStarted: existsSync(path), isRunning: isRunning(path)}).toEqual({
        wasStarted: true,
        isRunning: false,
      });
    }
  });

  it('when it succeeds', async () => {
    start();
    expect(await resultOf(queue(`${DAEMONS} mkdir -p build/a.app`))).toMatchObject({ok: true});
  });

  it('when it fails', async () => {
    start();
    expect(await resultOf(queue(`${DAEMONS} exit 1`))).toMatchObject({ok: false});
  });

  it('when it is cancelled, even if it ignores that', async () => {
    start();
    const build = queue(
      `trap '' TERM; ${DAEMONS} touch "$OUT/ready"; while true; do sleep 1; done`,
    );
    await waitForFile(join(directory, 'ready'));

    api.cancelled.add(build.id);

    expect(await resultOf(build)).toEqual({ok: false, error: 'The build was cancelled'});
  });

  it('when it takes too long', async () => {
    start({buildMs: 2_000});

    expect(await resultOf(queue(`${DAEMONS} sleep 300`))).toEqual({
      ok: false,
      error: 'The build took more than 0 minutes',
    });
  });

  it('when sofa-mac stops', async () => {
    start();
    queue(`${DAEMONS} touch "$OUT/ready"; sleep 300`);
    await waitForFile(join(directory, 'ready'));

    shutdown.abort();
    await running;
  });

  it('when sofa-mac starts again after a crash, but only of builds', async () => {
    const env = {...process.env, SOFA_BUILD_ID: randomUUID()};
    const code = 'setInterval(() => {}, 1000)';
    const left = spawn(process.execPath, ['-e', code], {env, detached: true, stdio: 'ignore'});
    // Has the text in its arguments, like a search for it
    const args = ['-e', code, `SOFA_BUILD_ID=${randomUUID()}`];
    const other = spawn(process.execPath, args, {detached: true, stdio: 'ignore'});
    const leftExit = once(left, 'exit');
    await Promise.all([once(left, 'spawn'), once(other, 'spawn')]);

    start();

    await leftExit;
    expect(other.exitCode).toBeNull();
    expect(other.signalCode).toBeNull();
    other.kill();
    pids = [];
  });
});

describe('without the API', () => {
  it('goes on with the build, and sends its log and result later', async () => {
    start();
    vi.stubEnv('OUT', directory);
    const build = queue(
      'echo one; touch "$OUT/ready"; while [ ! -e "$OUT/go" ]; do sleep 0.1; done; ' +
        'echo two; mkdir -p build/a.app',
    );
    await waitForFile(join(directory, 'ready'));
    api.isDown = true;
    writeFileSync(join(directory, 'go'), '');
    await waitForFile(join(folder, 'builds', build.id));
    vi.unstubAllEnvs();
    expect(api.results.size).toBe(0);

    api.isDown = false;

    expect(await resultOf(build)).toMatchObject({ok: true});
    expect(api.logOf(build.id)).toBe('one\ntwo\n');
  });

  it('sends the result even if the API refuses the log', async () => {
    start();
    api.refusesLogs = true;

    expect(await resultOf(queue('echo one; mkdir -p build/a.app'))).toMatchObject({ok: true});
  });

  it('skips a build that was cancelled before it had its files', async () => {
    start();
    const cancelled = queue('true');
    api.cancelled.add(cancelled.id);
    const next = queue('mkdir -p build/a.app');

    expect(await resultOf(next)).toMatchObject({ok: true});
    expect(api.results.has(cancelled.id)).toBe(false);
  });

  it('only sends the end of a log that is too long', async () => {
    start({logIntervalMs: 60_000});
    const build = queue('head -c 300000 /dev/zero | tr "\\0" a; echo end; mkdir -p build/a.app');
    await resultOf(build);

    const last = api.logParts.get(build.id)?.at(-1);
    expect(last?.text).toMatch(/^a+end\n$/);
    expect((last?.offset ?? 0) + (last?.text.length ?? 0)).toBe(300_004);
  });
});

it('deletes the files that the API no longer needs, but only its own', async () => {
  start();
  const old = queue('mkdir -p build/a.app');
  await resultOf(old);
  mkdirSync(join(folder, 'builds', 'mine'));
  api.kept = {workspaces: [], builds: []};
  const next = queue('mkdir -p build/a.app', {workspaceId: randomUUID()});
  await resultOf(next);

  await vi.waitFor(() => {
    expect(existsSync(join(folder, 'builds', old.id))).toBe(false);
    expect(existsSync(join(folder, 'workspaces', WORKSPACE_ID))).toBe(false);
  });
  expect(existsSync(join(folder, 'builds', next.id))).toBe(true);
  expect(existsSync(join(folder, 'builds', 'mine'))).toBe(true);
});

it('runs at a low priority on macOS', async ({skip}) => {
  skip(process.platform !== 'darwin');
  start();
  const build = queue('ps -o pri= -p $$; mkdir -p build/a.app');
  await resultOf(build);

  const usual = Number(execFileSync('ps', ['-o', 'pri=', '-p', String(process.pid)]));
  expect(Number(api.logOf(build.id))).toBeLessThan(usual);
});
