import {randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {
  type BuildLogPart,
  type BuildResult,
  type KeptOnMac,
  MAX_BUILD_SOURCE_BYTES,
  type MacBuild,
  type MacCpu,
  type PhonePlatform,
} from '@sofa/contract';
import {
  addBuildWaiter,
  appendBuildLog,
  awaitsSource,
  type Build,
  type BuildCaller,
  type BuildWish,
  cancelBuildsOfStoppedWorkspaces,
  expireBuilds,
  expireMissingBuild,
  failBuilds,
  findBuild,
  findNextBuild,
  findPlaceInLine,
  finishBuild,
  isOpenBuild,
  listBuildsWithSource,
  listKeptOnMac,
  listWaitersOfEndedBuilds,
  queueBuild,
  recordBuildUse,
  recordMac,
  removeBuildWaiter,
  requestBuild,
  startBuild,
  tellBuildWaiter,
} from './build-store.ts';
import {ChangeWaiters} from './change-waiters.ts';
import type {Database} from './database.ts';
import {log} from './log.ts';
import type {PodCommandCoordinator} from './pod-commands.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {RepeatingTask} from './repeating-task.ts';
import {toSingleLine} from './single-line.ts';
import type {WorkspaceManager} from './workspace-manager.ts';

/** The time that an app is kept once its workspace has ended or it has expired. */
const KEEP_AFTER_END_MS = 60 * 60_000;
/** The key of the calls of the Mac that wait for a build. */
const LINE_KEY = 'line';

/** The times that the manager waits, to change in tests. */
export interface BuildTimings {
  /** The time between two looks for builds that must end. */
  passIntervalMs: number;
  /** The time a workspace has to send the source of a build. */
  uploadMs: number;
  /** The longest time that a call waits for a build to go on. */
  statusWaitMs: number;
  /** The time after which a Mac that asks for nothing counts as away. */
  macTimeoutMs: number;
  /** The time that the Mac can be away before the build that it runs has failed. */
  macLostMs: number;
  /** The time that a build waits without a Mac before the user is alerted. */
  macAlertMs: number;
  /** The time that a build with a label is kept without a use. */
  unusedMs: number;
}

const DEFAULT_TIMINGS: BuildTimings = {
  passIntervalMs: 5_000,
  uploadMs: 2 * 60_000,
  statusWaitMs: 20_000,
  macTimeoutMs: 60_000,
  macLostMs: 15 * 60_000,
  macAlertMs: 10 * 60_000,
  unusedMs: 30 * 24 * 60 * 60_000,
};

interface BuildManagerOptions {
  database: Database;
  workspaces: WorkspaceManager;
  commands: PodCommandCoordinator;
  /** The folder for the source of the builds in line. Only for this manager, which empties it. */
  sourcesFolder: string;
  /** The listener that alerts the user to a Mac that is away while a build waits for it. */
  onMacAway: () => void;
  timings?: Partial<BuildTimings>;
}

/** The state of a build, for the workspace that asks. */
export interface BuildStatus {
  build: Build;
  /** The place in line, from 1, or null once the build has ended. */
  position: number | null;
  /** Whether no Mac is connected. */
  isMacAway: boolean;
}

/** The outcome of an upload: `refused` if the build does not wait for its source, or no longer does. */
export type UploadOutcome = 'received' | 'refused' | 'too-large';

/** An error thrown when the source of a build is too large. Never leaves this file. */
class SourceTooLargeError extends Error {
  override readonly name = 'SourceTooLargeError';
}

/**
 * The manager that makes a Mac build apps, one at a time, and knows those that it keeps. The line is in
 * Postgres. The source of the builds in it is not, so they fail when the API restarts, but not the one
 * that the Mac runs.
 */
export class BuildManager {
  private readonly options: BuildManagerOptions;
  private readonly timings: BuildTimings;
  private readonly passes: RepeatingTask;

  /** The paths of the sources that are complete, by build. */
  private readonly sources = new Map<string, string>();
  /** The calls that wait for a build to go on, by its ID, and those of the Mac for the line. */
  private readonly waiters = new ChangeWaiters();
  /** The number of calls that tell a workspace about a build, by `callKey`. */
  private readonly activeCalls = new Map<string, number>();

  /** The processor of the last Mac, once Postgres has it. */
  private recordedCpu?: MacCpu;
  /** The number of requests of the Mac that wait for a build. */
  private macPolls = 0;
  /** The last request of the Mac, or the start of the API, in milliseconds since 1970. */
  private macSeenAt = Date.now();
  /** Whether the user knows that the Mac is away. */
  private isMacAlertSent = false;

  private isStarted = false;
  private hasClosed = false;

  constructor(options: BuildManagerOptions) {
    this.options = options;
    this.timings = {...DEFAULT_TIMINGS, ...options.timings};
    this.passes = new RepeatingTask(() => this.runPass(), {
      failureMessage: 'Could not look after the builds',
      intervalMs: this.timings.passIntervalMs,
    });
  }

  /** Whether `close` was called, after which the Mac should connect to another API. */
  get isClosed(): boolean {
    return this.hasClosed;
  }

  /**
   * Fails the builds whose source an earlier process had, and starts to give the Mac new ones.
   *
   * @throws {DatabaseUnavailableError}
   */
  async start(): Promise<void> {
    const {database, sourcesFolder} = this.options;
    const lost = await failBuilds(
      database,
      ['uploading', 'queued'],
      'Sofa restarted before the Mac had the files. Ask for the build again',
    );
    this.sources.clear();
    await rm(sourcesFolder, {recursive: true, force: true});
    await mkdir(sourcesFolder, {recursive: true, mode: 0o700});
    this.isStarted = true;
    this.announceEnd(lost);
    this.passes.start();
  }

  /** Ends the requests of the Mac that wait for a build, so that the API's servers can close. */
  close(): void {
    this.hasClosed = true;
    this.waiters.notifyAll();
  }

  /** Stops to look after the builds. */
  async stop(): Promise<void> {
    this.close();
    await this.passes.stop();
  }

  /**
   * Returns the build of a project with the label of a wish, or starts a new one. The workspace gets a
   * message once it ends, except for a job, which cannot get any.
   *
   * @throws {WorkspaceRefusalError} If the workspace cannot build this.
   * @throws {DatabaseUnavailableError}
   */
  async request(
    caller: BuildCaller & {workspaceName: string},
    wish: BuildWish,
  ): Promise<BuildStatus> {
    const {build, repoToSend} = await requestBuild(this.options.database, caller, wish);
    if (repoToSend !== null) {
      const {workspaceId, projectId} = caller;
      log.info('Build requested', {buildId: build.id, workspaceId, projectId});
      void this.fetchSource(build, caller.workspaceName, repoToSend);
    }
    return this.describe(build);
  }

  /**
   * Returns the state of a build once it changes, or after a while. If the build has not ended by then, the
   * workspace gets a message once it does.
   *
   * @throws {WorkspaceRefusalError} If the workspace sees no build with this ID.
   * @throws {DatabaseUnavailableError}
   */
  async waitForChange(
    caller: BuildCaller,
    buildId: string,
    signal: AbortSignal,
  ): Promise<BuildStatus> {
    const {database} = this.options;
    const {workspaceId} = caller;
    const key = callKey(buildId, workspaceId);
    this.activeCalls.set(key, (this.activeCalls.get(key) ?? 0) + 1);
    // Before the query, so as to miss no change after it
    const waiter = this.waiters.arm(buildId);
    try {
      let build = await findBuild(database, caller, buildId);
      if (build && isOpenBuild(build)) {
        await waiter.wait(this.timings.statusWaitMs, signal);
        build = await findBuild(database, caller, buildId);
      }
      if (!build) {
        throw buildNotFound(buildId);
      }

      if (isOpenBuild(build)) {
        await addBuildWaiter(database, buildId, workspaceId);
      } else if (!signal.aborted) {
        await removeBuildWaiter(database, buildId, workspaceId);
      }
      return await this.describe(build);
    } finally {
      waiter.cancel();
      const others = (this.activeCalls.get(key) ?? 1) - 1;
      if (others > 0) {
        this.activeCalls.set(key, others);
      } else {
        this.activeCalls.delete(key);
      }
      // The build may have ended without a message, as this call was there
      this.passes.request();
    }
  }

  /**
   * Returns the path on the Mac of a finished app, for a phone of this kind.
   *
   * @throws {WorkspaceRefusalError} If the workspace sees no such build, or the phone cannot run it.
   * @throws {DatabaseUnavailableError}
   */
  async findApp(
    caller: BuildCaller,
    buildId: string,
    phone: {platform: PhonePlatform; real: boolean; cpu: MacCpu},
  ): Promise<string> {
    const {database} = this.options;
    const build = await findBuild(database, caller, buildId);
    if (!build) {
      throw buildNotFound(buildId);
    }
    if (isOpenBuild(build)) {
      throw new WorkspaceRefusalError(
        'BUILD_NOT_FINISHED',
        `The build ${buildId} has not finished: it is ${build.state}`,
      );
    }
    if (build.state !== 'succeeded' || build.outputPath === null) {
      throw new WorkspaceRefusalError(
        'BUILD_NOT_FOUND',
        `The build ${buildId} has no app: ${build.error ?? build.state}`,
      );
    }
    if (build.platform !== phone.platform || build.cpu !== phone.cpu) {
      const target = `The build ${buildId} is for ${build.platform} on ${build.cpu}`;
      const isOtherAndroid = build.platform === 'android' && phone.platform === 'android';
      throw new WorkspaceRefusalError(
        'BUILD_NOT_FOUND',
        isOtherAndroid
          ? `${target}, not ${phone.cpu}. Rebuild with real: ${phone.real}`
          : `${target}, not for this phone`,
      );
    }
    await recordBuildUse(database, buildId);
    return build.outputPath;
  }

  /**
   * Notes that the Mac no longer has the app of a build, so that its label starts a new one.
   *
   * @throws {DatabaseUnavailableError}
   */
  async forgetApp(buildId: string): Promise<void> {
    log.warn('Build missing on the Mac', {buildId});
    await expireMissingBuild(this.options.database, buildId);
  }

  /** Ends the builds that only workspaces whose pod has stopped need, without waiting for it. */
  onWorkspaceStopped(): void {
    this.passes.request();
  }

  /**
   * Stores the source of a build that waits for it, and puts the build in line.
   *
   * @throws {Error} If the workspace stops to send it, or takes too long.
   */
  async receiveSource(
    workspaceId: string,
    buildId: string,
    body: AsyncIterable<Uint8Array>,
  ): Promise<UploadOutcome> {
    const {database, sourcesFolder} = this.options;
    if (!this.isStarted || !(await awaitsSource(database, buildId, workspaceId))) {
      return 'refused';
    }
    // Two uploads must not write to the same file, if the workspace tries again
    const path = join(sourcesFolder, `${randomUUID()}.tar.gz`);
    let isKept = false;
    try {
      await pipeline(
        body,
        limitBytes(MAX_BUILD_SOURCE_BYTES),
        createWriteStream(path, {mode: 0o600}),
        {signal: AbortSignal.timeout(this.timings.uploadMs)},
      );
      if (!this.sources.has(buildId)) {
        this.sources.set(buildId, path);
        isKept = await queueBuild(database, buildId, workspaceId);
        if (!isKept) {
          this.sources.delete(buildId);
        }
      }
    } catch (error) {
      if (error instanceof SourceTooLargeError) {
        return 'too-large';
      }
      throw error;
    } finally {
      if (!isKept) {
        await rm(path, {force: true});
      }
    }
    if (isKept) {
      this.waiters.notify(LINE_KEY);
      this.waiters.notify(buildId);
    }
    return isKept ? 'received' : 'refused';
  }

  /**
   * Returns the next build for a Mac with this processor, or null if there is none for `waitMs`. A Mac
   * that asks runs none, so one that did has restarted.
   *
   * @throws {DatabaseUnavailableError}
   */
  async nextBuild(cpu: MacCpu, waitMs: number, signal: AbortSignal): Promise<MacBuild | null> {
    const {database} = this.options;
    this.macPolls++;
    try {
      if (this.recordedCpu !== cpu) {
        await recordMac(database, cpu);
        this.recordedCpu = cpu;
      }
      this.announceEnd(
        await failBuilds(
          database,
          ['running'],
          'The Mac restarted during the build. Ask for the build again',
          {macCpu: cpu},
        ),
      );

      const deadline = Date.now() + waitMs;
      while (!this.hasClosed && !signal.aborted) {
        // Before the query, so as to miss no build after it
        const waiter = this.waiters.arm(LINE_KEY);
        try {
          const next = this.isStarted ? await findNextBuild(database, cpu) : null;
          const remainingMs = deadline - Date.now();
          if (next || remainingMs <= 0) {
            return next;
          }
          await waiter.wait(remainingMs, signal);
        } finally {
          waiter.cancel();
        }
      }
      return null;
    } finally {
      this.macPolls--;
      this.noteMac();
    }
  }

  /**
   * Returns the source of a build in line, which runs once the Mac has read all of it, or null if it is
   * not in line. Reading it fails if the build is cancelled meanwhile.
   *
   * @throws {DatabaseUnavailableError}
   */
  async openSource(buildId: string): Promise<AsyncIterable<Buffer<ArrayBuffer>> | null> {
    this.noteMac();
    const path = this.sources.get(buildId);
    if (path !== undefined) {
      return this.readSource(buildId, path);
    }
    // Or the Mac would get the same build again and again
    this.announceEnd(
      await failBuilds(
        this.options.database,
        ['queued'],
        'Sofa lost the files. Ask for the build again',
        {id: buildId},
      ),
    );
    return null;
  }

  private async *readSource(buildId: string, path: string): AsyncGenerator<Buffer<ArrayBuffer>> {
    for await (const chunk of createReadStream(path)) {
      this.noteMac();
      yield chunk;
    }
    // Before the Mac sees the end, after which it starts
    if (!(await startBuild(this.options.database, buildId))) {
      throw new Error('The build is no longer in line');
    }
    log.info('Build started', {buildId});
    this.waiters.notify(buildId);
    this.passes.request();
  }

  /**
   * Adds a part to the log of the build that the Mac runs. Returns whether the build must go on.
   *
   * @throws {DatabaseUnavailableError}
   */
  async appendLog(buildId: string, part: BuildLogPart): Promise<boolean> {
    this.noteMac();
    return appendBuildLog(this.options.database, buildId, part);
  }

  /**
   * Ends the build that the Mac has run. Does nothing if it has ended before.
   *
   * @throws {DatabaseUnavailableError}
   */
  async finish(buildId: string, result: BuildResult): Promise<void> {
    this.noteMac();
    if (await finishBuild(this.options.database, buildId, result)) {
      log.info('Build ended', {buildId, ok: result.ok});
      this.announceEnd([buildId]);
    }
  }

  /**
   * Returns the files that the Mac must not delete.
   *
   * @throws {DatabaseUnavailableError}
   */
  listKept(): Promise<KeptOnMac> {
    this.noteMac();
    return listKeptOnMac(this.options.database, new Date(Date.now() - KEEP_AFTER_END_MS));
  }

  /** Makes a workspace send the source of a build, and fails the build if it does not. Never rejects. */
  private async fetchSource(
    {id: buildId, workspaceId}: Build,
    workspaceName: string,
    repo: string,
  ): Promise<void> {
    const {commands, database} = this.options;
    try {
      await commands.requestSource(workspaceId, workspaceName, {buildId, repo});
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      const reason = toSingleLine(error.message);
      try {
        // Not if the source came, but its result did not
        const failed = await failBuilds(database, ['uploading'], reason, {id: buildId});
        this.announceEnd(failed);
      } catch (failure) {
        // A pass ends it once it is too late for the source
        log.warn('Build not failed yet', {buildId, error: failure});
      }
    }
  }

  private async describe(build: Build): Promise<BuildStatus> {
    return {
      build,
      position: isOpenBuild(build) ? await findPlaceInLine(this.options.database, build) : null,
      isMacAway: this.isMacAway(),
    };
  }

  /** Makes the calls that wait for these builds look at them, and then tells the other workspaces. */
  private announceEnd(buildIds: readonly string[]): void {
    for (const buildId of buildIds) {
      this.waiters.notify(buildId);
    }
    if (buildIds.length > 0) {
      this.passes.request();
    }
  }

  private noteMac(): void {
    this.macSeenAt = Date.now();
    this.isMacAlertSent = false;
  }

  private isMacAway(timeoutMs = this.timings.macTimeoutMs): boolean {
    return this.macPolls === 0 && Date.now() - this.macSeenAt >= timeoutMs;
  }

  /** Ends the builds that must end, deletes the sources that none needs, and tells the workspaces. */
  private async runPass(): Promise<void> {
    const {database} = this.options;
    const {uploadMs, macLostMs, unusedMs} = this.timings;
    const cancelled = await cancelBuildsOfStoppedWorkspaces(database);
    const late = await failBuilds(
      database,
      ['uploading'],
      'The workspace did not send its files in time. Ask for the build again',
      {createdBefore: new Date(Date.now() - uploadMs)},
    );
    const lost = this.isMacAway(macLostMs)
      ? await failBuilds(database, ['running'], 'The Mac went away. Ask for the build again')
      : [];
    for (const buildId of [...cancelled, ...late, ...lost]) {
      this.waiters.notify(buildId);
    }
    await expireBuilds(database, new Date(Date.now() - unusedMs));

    const waitingIds = await listBuildsWithSource(database);
    await this.deleteSources(new Set(waitingIds));
    if (waitingIds.length > 0 && !this.isMacAlertSent && this.isMacAway(this.timings.macAlertMs)) {
      this.isMacAlertSent = true;
      this.options.onMacAway();
    }
    await this.tellWaiters();
  }

  /** Deletes all sources but those of these builds, and those that are still on the way. */
  private async deleteSources(neededIds: ReadonlySet<string>): Promise<void> {
    for (const [buildId, path] of this.sources) {
      if (!neededIds.has(buildId)) {
        this.sources.delete(buildId);
        await rm(path, {force: true});
      }
    }
  }

  /** Sends a message to the workspaces whose build has ended, unless a call is about to tell them. */
  private async tellWaiters(): Promise<void> {
    const {database, workspaces} = this.options;
    for (const waiter of await listWaitersOfEndedBuilds(database)) {
      const {workspaceId, build} = waiter;
      if (this.activeCalls.has(callKey(build.id, workspaceId))) {
        continue;
      }
      const delivery = await tellBuildWaiter(database, waiter, formatEndMessage(build));
      if (delivery) {
        await workspaces.finishDelivery(delivery);
      }
    }
  }
}

/** Returns the error for a build that a workspace does not see. */
function buildNotFound(buildId: string): WorkspaceRefusalError {
  return new WorkspaceRefusalError('BUILD_NOT_FOUND', `This project has no build ${buildId}`);
}

function callKey(buildId: string, workspaceId: string): string {
  return `${buildId}:${workspaceId}`;
}

/** Returns the message to a workspace that waited for a build. */
function formatEndMessage({id, platform, state, error}: Build): string {
  const name = `The build ${id} for ${platform}`;
  if (state === 'succeeded') {
    return `${name} has succeeded. Install it with phone_install.`;
  }
  const end = state === 'cancelled' ? 'was cancelled' : 'has failed';
  const reason = error === null ? '' : `: ${toSingleLine(error)}`;
  return `${name} ${end}${reason}. app_build_status returns the end of its log.`;
}

/** Returns a stream that fails once more than this many bytes went through. */
function limitBytes(maxBytes: number): Transform {
  let byteCount = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      byteCount += chunk.length;
      if (byteCount > maxBytes) {
        callback(new SourceTooLargeError(`The source has more than ${maxBytes} bytes`));
      } else {
        callback(null, chunk);
      }
    },
  });
}
