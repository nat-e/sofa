import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {glob, mkdir, rename, stat} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import type {BuildResult, MacBuild, MacCpu, PhonePlatform} from '@sofa/contract';
import {removeTree, resolveInside} from './files.ts';
import {BUILD_ID_VARIABLE, killBuildProcesses} from './processes.ts';

/** The time that the output of a build has to end once all its processes have. */
const OUTPUT_END_MS = 1_000;
/** The command that makes another one leave the processor and the disk to the phones. */
const LOW_PRIORITY = process.platform === 'darwin' ? ['/usr/sbin/taskpolicy', '-b'] : [];
const APP_EXTENSIONS: Record<PhonePlatform, string> = {ios: '.app', android: '.apk'};

/** An error thrown when a build has no app. Its message is for the agent. */
class BuildError extends Error {
  override readonly name = 'BuildError';
}

interface RunOptions {
  /** The work tree of the repo. */
  treeFolder: string;
  /** The path to move the app to, without its extension. */
  appPath: string;
  cpu: MacCpu;
  onOutput: (text: string) => void;
  /** The signal that stops the build. The message of its reason is for the agent. */
  signal: AbortSignal;
}

/**
 * Runs the command of a build at a low priority, and moves the app that it leaves out of the work tree. No
 * process of the build is left when this returns.
 */
export async function runBuild(build: MacBuild, options: RunOptions): Promise<BuildResult> {
  const {treeFolder} = options;
  try {
    const folder = join(treeFolder, build.folder ?? '.');
    // Also null for a link to nothing
    const stats = await stat(folder).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new BuildError(`The repo has no folder ${build.folder}`);
    }
    const cwd = await resolveInside(treeFolder, folder);
    if (cwd === null) {
      throw new BuildError(`The folder ${build.folder} is not in the repo`);
    }
    await runCommand(build, cwd, options);
    return {ok: true, outputPath: await takeApp(build, cwd, options)};
  } catch (error) {
    if (error instanceof BuildError) {
      return {ok: false, error: error.message};
    }
    throw error;
  }
}

/** Runs the command until it ends or `signal` aborts, and ends all that it started. */
async function runCommand(
  {id, command, platform}: MacBuild,
  cwd: string,
  {cpu, onOutput, signal}: RunOptions,
): Promise<void> {
  const [program = 'bash', ...args] = [...LOW_PRIORITY, 'bash', '-c', command];
  const child = spawn(program, args, {
    cwd,
    env: {
      ...process.env,
      [BUILD_ID_VARIABLE]: id,
      SOFA_BUILD_CPU: cpu,
      SOFA_BUILD_PLATFORM: platform,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // In a group of its own, to end it as a whole
    detached: true,
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', onOutput);
  }
  const closed = once(child, 'close');
  // Handled by the exit
  closed.catch(() => undefined);
  const exited = once(child, 'exit');
  const stopped = Promise.withResolvers<void>();
  const onAbort = () => {
    stopped.resolve();
  };
  signal.addEventListener('abort', onAbort, {once: true});
  if (signal.aborted) {
    onAbort();
  }

  let exit: unknown[] | undefined;
  try {
    exit = (await Promise.race([exited, stopped.promise])) ?? undefined;
  } finally {
    signal.removeEventListener('abort', onAbort);
    await killBuildProcesses({buildId: id, groupId: child.pid});
  }
  // A process that hides from macOS' list could keep the output open
  await Promise.race([
    closed,
    new Promise(resolve => {
      setTimeout(resolve, OUTPUT_END_MS);
    }),
  ]);
  child.stdout.destroy();
  child.stderr.destroy();

  if (!exit) {
    throw new BuildError(signal.reason instanceof Error ? signal.reason.message : 'Stopped');
  }
  const [exitCode, exitSignal] = exit;
  if (exitCode !== 0) {
    throw new BuildError(
      `The command failed with ${exitSignal === null ? `exit code ${exitCode}` : exitSignal}`,
    );
  }
}

/** Moves the newest app that matches the output of a build to its place, and returns its path. */
async function takeApp(
  {output, platform}: MacBuild,
  cwd: string,
  {treeFolder, appPath}: RunOptions,
): Promise<string> {
  const extension = APP_EXTENSIONS[platform];
  let newest: {path: string; modifiedAt: number} | null = null;
  for await (const match of glob(output, {cwd})) {
    if (!match.endsWith(extension)) {
      continue;
    }
    const path = await resolveInside(treeFolder, join(cwd, match)).catch(() => null);
    const stats = path === null ? null : await stat(path);
    const isApp = platform === 'ios' ? stats?.isDirectory() : stats?.isFile();
    if (path !== null && stats && isApp && stats.mtimeMs > (newest?.modifiedAt ?? -1)) {
      newest = {path, modifiedAt: stats.mtimeMs};
    }
  }
  if (!newest) {
    throw new BuildError(`The command left no ${extension} at ${output}`);
  }
  const target = `${appPath}${extension}`;
  await mkdir(dirname(target), {recursive: true});
  await removeTree(target);
  await rename(newest.path, target);
  return target;
}
