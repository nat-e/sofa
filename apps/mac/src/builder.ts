import {mkdir, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import type {BuildResult, MacBuild, MacCpu} from '@sofa/contract';
import {BuildIdSchema, MAX_BUILD_ERROR_LENGTH, WorkspaceIdSchema} from '@sofa/contract';
import {type MacApi, RefusedError} from './api.ts';
import {BuildLog} from './build-log.ts';
import {runBuild} from './build-runner.ts';
import {removeTree} from './files.ts';
import {describeError, log} from './log.ts';
import {killBuildProcesses} from './processes.ts';
import {InvalidSourceError, updateSource} from './source.ts';

/** The times that the builder waits, to change in tests. */
export interface BuilderTimings {
  /** The most time that a build can take. */
  buildMs: number;
  /** The time between two parts of a log. */
  logIntervalMs: number;
  /** The time between two looks for files to delete. */
  cleanIntervalMs: number;
  /** The time to wait after a first failure, which doubles with each other one. */
  minRetryMs: number;
  maxRetryMs: number;
}

const DEFAULT_TIMINGS: BuilderTimings = {
  buildMs: 60 * 60_000,
  logIntervalMs: 2_000,
  cleanIntervalMs: 10 * 60_000,
  minRetryMs: 1_000,
  maxRetryMs: 30_000,
};

interface BuilderOptions {
  api: MacApi;
  /** The folder with all files of `sofa-mac`. */
  folder: string;
  /** The processor of this Mac, which decides the builds that it gets. */
  cpu: MacCpu;
  /** The signal to stop, which also stops the build that runs. */
  signal: AbortSignal;
  timings?: Partial<BuilderTimings>;
}

/**
 * The builder of apps, one at a time, as the API asks for them. Keeps the source of each workspace, so that
 * its next build has less to do, and the apps, for as long as the API needs them.
 */
export class Builder {
  private readonly options: BuilderOptions;
  private readonly timings: BuilderTimings;
  private readonly workspacesFolder: string;
  private readonly appsFolder: string;
  /** The folder for what only one build needs. */
  private readonly tmpFolder: string;
  private cleanedAt = 0;

  constructor(options: BuilderOptions) {
    this.options = options;
    this.timings = {...DEFAULT_TIMINGS, ...options.timings};
    this.workspacesFolder = join(options.folder, 'workspaces');
    this.appsFolder = join(options.folder, 'builds');
    this.tmpFolder = join(options.folder, 'tmp');
  }

  /** Runs builds until the signal aborts. */
  async run(): Promise<void> {
    // Those of a `sofa-mac` that could not end them
    await killBuildProcesses({});
    for (const folder of [this.workspacesFolder, this.appsFolder]) {
      await mkdir(folder, {recursive: true, mode: 0o700});
    }
    await this.repeat(async () => {
      if (Date.now() - this.cleanedAt >= this.timings.cleanIntervalMs) {
        await this.clean();
        this.cleanedAt = Date.now();
      }
      const build = await this.options.api.nextBuild(this.options.cpu);
      if (build) {
        await this.build(build);
      }
      return false;
    });
  }

  /** Repeats `step` until it returns true or the signal aborts, and waits longer after each failure. */
  private async repeat(step: () => Promise<boolean>): Promise<void> {
    const {signal} = this.options;
    const {minRetryMs, maxRetryMs} = this.timings;
    let retryMs = minRetryMs;
    while (!signal.aborted) {
      try {
        if (await step()) {
          return;
        }
        retryMs = minRetryMs;
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        log('Failed, and tries again', {...describeError(error), retryMs});
        await sleep(retryMs, undefined, {signal}).catch(() => undefined);
        retryMs = Math.min(retryMs * 2, maxRetryMs);
      }
    }
  }

  /** Runs a build from its source to the answer of the API to its result. */
  private async build(build: MacBuild): Promise<void> {
    const {api} = this.options;
    const {id} = build;
    await removeTree(this.tmpFolder);
    await mkdir(this.tmpFolder, {mode: 0o700});
    const archivePath = join(this.tmpFolder, 'source.tar.gz');
    try {
      await api.downloadSource(id, archivePath);
    } catch (error) {
      if (error instanceof RefusedError) {
        // It was cancelled
        return;
      }
      throw error;
    }

    const startedAt = Date.now();
    log('Build started', {id});
    const buildLog = new BuildLog(api, id);
    const result = shortenError(await this.runWithLog(build, archivePath, buildLog));
    log('Build ended', {id, ok: result.ok, durationMs: Date.now() - startedAt});
    await this.repeat(async () => {
      // Each on its own, as the workspace must learn the result even without the end of the log
      await allowRefusal('Log refused', id, buildLog.send());
      await allowRefusal('Result refused', id, api.sendResult(id, result));
      return true;
    });
    await removeTree(this.tmpFolder);
  }

  /** Runs a build that has its source, while its log goes to the API. */
  private async runWithLog(
    build: MacBuild,
    archivePath: string,
    buildLog: BuildLog,
  ): Promise<BuildResult> {
    const {signal} = this.options;
    const {buildMs, logIntervalMs} = this.timings;
    const {id, workspaceId, repo} = build;
    const stop = new AbortController();
    const minutes = Math.round(buildMs / 60_000);
    const timer = setTimeout(() => {
      stop.abort(new Error(`The build took more than ${minutes} minutes`));
    }, buildMs);
    const isDone = new AbortController();
    const logSent = this.followLog(buildLog, logIntervalMs, stop, isDone.signal);
    try {
      const stagingFolder = join(this.tmpFolder, 'files');
      await mkdir(stagingFolder);
      const treeFolder = await updateSource({
        archivePath,
        repoFolder: join(this.workspacesFolder, workspaceId, repo),
        stagingFolder,
      });
      return await runBuild(build, {
        treeFolder,
        appPath: join(this.appsFolder, id, 'app'),
        onOutput(text) {
          buildLog.append(text);
        },
        signal: AbortSignal.any([signal, stop.signal]),
      });
    } catch (error) {
      if (error instanceof InvalidSourceError) {
        return {ok: false, error: error.message};
      }
      // The next build starts from nothing, in case a file is the reason
      log('Build broke', {id, ...describeError(error)});
      await removeTree(join(this.workspacesFolder, workspaceId, repo));
      return {ok: false, error: 'The Mac could not run the build. Ask for it again'};
    } finally {
      clearTimeout(timer);
      isDone.abort();
      await logSent;
    }
  }

  /** Sends the log regularly until `isDone` aborts, and stops the build if the API wants that. */
  private async followLog(
    buildLog: BuildLog,
    intervalMs: number,
    stop: AbortController,
    isDone: AbortSignal,
  ): Promise<void> {
    while (!isDone.aborted) {
      try {
        if (await buildLog.send()) {
          stop.abort(new Error('The build was cancelled'));
          return;
        }
      } catch {
        // The build goes on without the API, which gets the log later
      }
      await sleep(intervalMs, undefined, {signal: isDone}).catch(() => undefined);
    }
  }

  /** Deletes the files of the workspaces and builds that the API no longer needs. */
  private async clean(): Promise<void> {
    const kept = await this.options.api.listKept();
    const folders = [
      {
        folder: this.workspacesFolder,
        idSchema: WorkspaceIdSchema,
        keptIds: new Set(kept.workspaces),
      },
      {folder: this.appsFolder, idSchema: BuildIdSchema, keptIds: new Set(kept.builds)},
    ];
    for (const {folder, idSchema, keptIds} of folders) {
      for (const name of await readdir(folder)) {
        // Only what `sofa-mac` has made
        if (idSchema.safeParse(name).success && !keptIds.has(name)) {
          log('Files deleted', {id: name});
          await removeTree(join(folder, name));
        }
      }
    }
  }
}

/** Returns a result whose error is short enough for the API. */
function shortenError(result: BuildResult): BuildResult {
  return result.ok ? result : {ok: false, error: result.error.slice(0, MAX_BUILD_ERROR_LENGTH)};
}

/** Waits for a request about a build. Only logs that the API refuses it, as it would again. */
async function allowRefusal(message: string, id: string, request: Promise<unknown>): Promise<void> {
  try {
    await request;
  } catch (error) {
    if (!(error instanceof RefusedError)) {
      throw error;
    }
    log(message, {id, status: error.status});
  }
}
