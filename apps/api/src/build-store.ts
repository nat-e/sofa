import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import {or} from '@prisma/orm-postgres/orm-client';
import type {
  BuildLogPart,
  BuildResult,
  KeptOnMac,
  MacBuild,
  MacCpu,
  PhonePlatform,
  WorkspaceState,
} from '@sofa/contract';
import {type Database, type Transaction, UNIQUE_VIOLATION} from './database.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {isAsleep, lockWorkspaceTx, tryCreateMessageTx} from './workspace-store.ts';

/** The states of builds that can still get an app. */
const OPEN_STATES = ['uploading', 'queued', 'running'] as const;
/** The states of builds that others with the same label can use. */
const SHARED_STATES = [...OPEN_STATES, 'succeeded'] as const;
/** The states of workspaces whose pod is gone, or about to stop. */
const STOPPED_STATES = ['sleeping', 'asleep', 'failed', 'archived'] as const;

/** The most builds of a workspace that have not ended. The API keeps the source of each. */
const MAX_OPEN_BUILDS = 4;
/** The most characters of a log to keep. */
const MAX_LOG_TAIL_LENGTH = 12_000;
const MAX_REQUEST_ATTEMPTS = 3;
/** The processor of the real Android phone. Any Mac can build for it. */
const REAL_PHONE_CPU: MacCpu = 'arm64';

/** The state of a build: `uploading` until the API has its source, then in line for the Mac. */
export type BuildState = (typeof SHARED_STATES)[number] | 'failed' | 'cancelled' | 'expired';

/** A build of an app. */
export interface Build {
  id: string;
  /** The workspace whose files it is made from. */
  workspaceId: string;
  platform: PhonePlatform;
  label: string | null;
  cpu: MacCpu;
  state: BuildState;
  /** The path of the app on the Mac, or null if it never had one. */
  outputPath: string | null;
  /** The reason that there is no app, or null. */
  error: string | null;
  /** The end of its log. */
  logTail: string;
}

/** The workspace that asks for a build. It only sees its own, and those of its project with a label. */
export interface BuildCaller {
  workspaceId: string;
  projectId: string;
}

/** The app that a workspace asks for. */
export interface BuildWish {
  platform: PhonePlatform;
  /** Whether it is for the real phone, and not for a simulator or an emulator. */
  real: boolean;
  command: string;
  /** The pattern of the path of the app, from the folder. */
  output: string;
  /** The name of a repo of the project. The first one by default. */
  repo?: string;
  /** The folder in the repo. The repo itself by default. */
  folder?: string;
  /** The name of its content, by which the project shares it. */
  label?: string;
}

/** The answer to a workspace that asks for an app. */
export interface RequestedBuild {
  build: Build;
  /** The name of the repo whose files the workspace must send, or null if the build was there before. */
  repoToSend: string | null;
}

/** Returns whether a build in this state can still get an app. */
export function isOpenBuild({state}: {state: BuildState}): boolean {
  return OPEN_STATES.some(open => open === state);
}

type Orm = Transaction['orm'];

const BUILD_FIELDS = [
  'id',
  'workspaceId',
  'platform',
  'label',
  'cpu',
  'state',
  'outputPath',
  'error',
  'logTail',
] as const;

function selectBuilds(orm: Orm) {
  return orm.public.Build.select(...BUILD_FIELDS);
}

/**
 * Returns the query of the builds that a Mac with this processor can run: all for Android, as its tools
 * build for any processor, and those for simulators of its own.
 */
function selectRunnableBuilds(orm: Orm, macCpu: MacCpu) {
  return orm.public.Build.where(({platform, cpu}) => or(platform.eq('android'), cpu.eq(macCpu)));
}

/** Stores the processor of the Mac that asks for builds, for those to come. */
export async function recordMac(database: Database, cpu: MacCpu): Promise<void> {
  await database.run(async client =>
    client.orm.public.LastMac.select('id').upsert({
      create: {id: 1, cpu},
      update: {cpu},
      conflictOn: ['id'],
    }),
  );
}

/**
 * Returns the build of the project that has the label of a wish and suits its phone, or else a new one
 * that waits for its source. The workspace gets a message once it ends.
 *
 * @throws {WorkspaceRefusalError} If the workspace does not run or has too many builds, its project has no
 *     such repo, or no Mac was ever connected.
 * @throws {DatabaseUnavailableError}
 */
export async function requestBuild(
  database: Database,
  caller: BuildCaller,
  wish: BuildWish,
): Promise<RequestedBuild> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await database.run(client =>
        client.transaction(tx => requestBuildTx(tx, caller, wish)),
      );
    } catch (error) {
      // Another workspace has just stored one with this label, which the next attempt finds
      if (!isLabelConflict(error) || attempt === MAX_REQUEST_ATTEMPTS) {
        throw error;
      }
    }
  }
}

async function requestBuildTx(
  tx: Transaction,
  {workspaceId, projectId}: BuildCaller,
  {platform, real, command, output, repo: repoName, folder, label}: BuildWish,
): Promise<RequestedBuild> {
  // Before the workspace, as a new build locks it too
  await tx.orm.public.Project.where({id: projectId}).select('id').forKeyShare().first();
  const workspace = await lockWorkspaceTx(tx, workspaceId);
  if (workspace?.state !== 'running') {
    throw new WorkspaceRefusalError(
      'WORKSPACE_NOT_RUNNING',
      'Only a workspace that runs can build an app',
    );
  }
  const mac = await tx.orm.public.LastMac.select('cpu').first();
  if (!mac) {
    throw new WorkspaceRefusalError('NO_MAC', 'No Mac that builds apps was ever connected');
  }
  const cpu = real ? REAL_PHONE_CPU : mac.cpu;
  const now = new Date();

  if (label !== undefined) {
    const shared = await selectBuilds(tx.orm)
      .where({projectId, label, platform, cpu})
      .where(({state}) => state.in(SHARED_STATES))
      .updateFirst({lastUsedAt: now});
    if (shared) {
      if (isOpenBuild(shared)) {
        await insertWaiter(tx.orm, shared.id, workspaceId);
      }
      return {build: shared, repoToSend: null};
    }
  }

  const repo = await tx.orm.public.Repo.where({projectId})
    .with(repos => repoName !== undefined && repos.where({name: repoName}))
    .select('name')
    .orderBy(({position}) => position.asc())
    .first();
  if (!repo) {
    throw new WorkspaceRefusalError(
      'REPO_NOT_FOUND',
      repoName === undefined
        ? 'This project has no repo to build'
        : `This project has no repo ${repoName}`,
    );
  }
  const {count} = await tx.orm.public.Build.where({workspaceId})
    .where(({state}) => state.in(OPEN_STATES))
    .aggregate(aggregate => ({count: aggregate.count()}));
  if (count >= MAX_OPEN_BUILDS) {
    throw new WorkspaceRefusalError(
      'BUILD_LIMIT_REACHED',
      `This workspace already waits for ${count} builds of its own. Wait until one ends`,
    );
  }
  const build = await selectBuilds(tx.orm).create({
    projectId,
    workspaceId,
    platform,
    label: label ?? null,
    cpu,
    repo: repo.name,
    folder: folder ?? null,
    command,
    outputGlob: output,
    lastUsedAt: now,
  });
  await insertWaiter(tx.orm, build.id, workspaceId);
  return {build, repoToSend: repo.name};
}

/** Returns whether a query failed because the project already has a build with the same label. */
function isLabelConflict(error: unknown): boolean {
  return (
    SqlQueryError.is(error) &&
    error.sqlState === UNIQUE_VIOLATION &&
    // Prisma adds a hash to the name of the index
    error.constraint?.startsWith('build_label_open_') === true
  );
}

/**
 * Returns the build with this ID, a UUID, or null if the caller sees none.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findBuild(
  database: Database,
  {workspaceId, projectId}: BuildCaller,
  id: string,
): Promise<Build | null> {
  return database.run(async client => {
    const build = await selectBuilds(client.orm).where({id, projectId}).first();
    return build && (build.label !== null || build.workspaceId === workspaceId) ? build : null;
  });
}

/** Returns the place of an open build in the line of its Mac, from 1. */
export async function findPlaceInLine(
  database: Database,
  {id, platform, cpu}: Build,
): Promise<number> {
  const line = await database.run(async client => {
    // The last Mac runs those for Android, whatever their processor
    const mac =
      platform === 'android' ? await client.orm.public.LastMac.select('cpu').first() : null;
    return selectRunnableBuilds(client.orm, mac?.cpu ?? cpu)
      .where(({state}) => state.in(OPEN_STATES))
      .select('id')
      .orderBy([build => build.createdAt.asc(), build => build.id.asc()])
      .all();
  });
  return Math.max(1, line.findIndex(build => build.id === id) + 1);
}

/**
 * Notes that a workspace installs a build, which then lives longer.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function recordBuildUse(database: Database, id: string): Promise<void> {
  await database.run(client =>
    client.orm.public.Build.where({id, state: 'succeeded'}).updateAndCount({
      lastUsedAt: new Date(),
    }),
  );
}

/**
 * Puts a build of this workspace in line, now that its source is there. Returns false if it no longer
 * waits for that.
 *
 * @throws {DatabaseUnavailableError}
 */
export function queueBuild(database: Database, id: string, workspaceId: string): Promise<boolean> {
  return database.run(async client => {
    const count = await client.orm.public.Build.where({
      id,
      workspaceId,
      state: 'uploading',
    }).updateAndCount({state: 'queued'});
    return count > 0;
  });
}

/** Returns whether a build of this workspace waits for its source. */
export function awaitsSource(
  database: Database,
  id: string,
  workspaceId: string,
): Promise<boolean> {
  return database.run(async client => {
    const build = await client.orm.public.Build.where({id, workspaceId, state: 'uploading'})
      .select('id')
      .first();
    return build !== null;
  });
}

/**
 * Returns the build that has waited longest and that a Mac with this processor can run, or null if none
 * waits.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findNextBuild(database: Database, macCpu: MacCpu): Promise<MacBuild | null> {
  return database.run(async client => {
    const next = await selectRunnableBuilds(client.orm, macCpu)
      .where({state: 'queued'})
      .select('id', 'workspaceId', 'platform', 'cpu', 'repo', 'folder', 'command', 'outputGlob')
      .orderBy([build => build.createdAt.asc(), build => build.id.asc()])
      .first();
    if (!next) {
      return null;
    }
    const {outputGlob, ...build} = next;
    return {...build, output: outputGlob};
  });
}

/**
 * Notes that the Mac has the source of a build, and runs it. Returns false if it was no longer in line.
 *
 * @throws {DatabaseUnavailableError}
 */
export function startBuild(database: Database, id: string): Promise<boolean> {
  return database.run(async client => {
    const count = await client.orm.public.Build.where({id, state: 'queued'}).updateAndCount({
      state: 'running',
    });
    return count > 0;
  });
}

/**
 * Adds a part to the log of a build that runs, without the characters that it already has. Returns
 * whether the build still runs.
 *
 * @throws {DatabaseUnavailableError}
 */
export function appendBuildLog(
  database: Database,
  id: string,
  {offset, text}: BuildLogPart,
): Promise<boolean> {
  return database.run(client =>
    client.transaction(async tx => {
      const build = await tx.orm.public.Build.where({id, state: 'running'})
        .select('logTail', 'logLength')
        .forUpdate()
        .first();
      if (!build) {
        return false;
      }
      const {logTail, logLength} = build;
      const added = text.slice(Math.max(0, logLength - offset));
      if (added !== '') {
        await tx.orm.public.Build.where({id}).updateAndCount({
          // Postgres cannot store NUL
          logTail: `${logTail}${added.replaceAll('\0', '\uFFFD')}`.slice(-MAX_LOG_TAIL_LENGTH),
          logLength: offset + text.length,
        });
      }
      return true;
    }),
  );
}

/**
 * Ends a build that runs. Returns false if it had ended before, and changes nothing then.
 *
 * @throws {DatabaseUnavailableError}
 */
export function finishBuild(database: Database, id: string, result: BuildResult): Promise<boolean> {
  return database.run(async client => {
    const count = await client.orm.public.Build.where({id, state: 'running'}).updateAndCount(
      result.ok
        ? {state: 'succeeded', outputPath: result.outputPath, lastUsedAt: new Date()}
        : {state: 'failed', error: result.error},
    );
    return count > 0;
  });
}

type OpenState = (typeof OPEN_STATES)[number];

/**
 * Fails the builds in these states, and returns their IDs. With `macCpu`, only those that a Mac with this
 * processor can run.
 *
 * @throws {DatabaseUnavailableError}
 */
export function failBuilds(
  database: Database,
  states: readonly OpenState[],
  error: string,
  {id, macCpu, createdBefore}: {id?: string; macCpu?: MacCpu; createdBefore?: Date} = {},
): Promise<string[]> {
  return database.run(async client => {
    const {orm} = client;
    const candidates = macCpu === undefined ? orm.public.Build : selectRunnableBuilds(orm, macCpu);
    const failed = await candidates
      .where(({state}) => state.in(states))
      .with(builds => id !== undefined && builds.where({id}))
      .with(
        builds =>
          createdBefore !== undefined &&
          builds.where(({createdAt}) => createdAt.lte(createdBefore)),
      )
      .select('id')
      .updateAll({state: 'failed', error});
    return failed.map(build => build.id);
  });
}

/**
 * Cancels the builds that stop with their workspace, and returns their IDs: those that only it can use, and
 * those whose source it can no longer send.
 *
 * @throws {DatabaseUnavailableError}
 */
export function cancelBuildsOfStoppedWorkspaces(database: Database): Promise<string[]> {
  return database.run(async client => {
    const own = await client.orm.public.Build.where(({state}) => state.in(OPEN_STATES))
      .where({label: null})
      .where(({workspace}) => workspace.some(({state}) => state.in(STOPPED_STATES)))
      .select('id')
      .updateAll({state: 'cancelled', error: 'The workspace stopped'});
    const unsent = await client.orm.public.Build.where({state: 'uploading'})
      .where(({workspace}) => workspace.some(({state}) => state.in(STOPPED_STATES)))
      .select('id')
      .updateAll({state: 'cancelled', error: 'The workspace that had its files stopped'});
    return [...own, ...unsent].map(build => build.id);
  });
}

/**
 * Lets the Mac delete the apps that nobody needs: those without a label whose workspace has ended, and
 * those with one that nobody has used since `unusedSince`.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function expireBuilds(database: Database, unusedSince: Date): Promise<void> {
  await database.run(async client => {
    await client.orm.public.Build.where({state: 'succeeded', label: null})
      .where(({workspace}) => workspace.some(({state}) => state.in(['failed', 'archived'])))
      .updateAndCount({state: 'expired', error: 'The workspace ended'});
    await client.orm.public.Build.where({state: 'succeeded'})
      .where(({label}) => label.isNotNull())
      .where(({lastUsedAt}) => lastUsedAt.lte(unusedSince))
      .updateAndCount({state: 'expired', error: 'Nobody used it for a long time'});
  });
}

/**
 * Expires a build whose app is no longer on the Mac.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function expireMissingBuild(database: Database, id: string): Promise<void> {
  await database.run(client =>
    client.orm.public.Build.where({id, state: 'succeeded'}).updateAndCount({
      state: 'expired',
      error: 'The Mac no longer has it',
    }),
  );
}

/**
 * Returns the IDs of the builds whose source the API must have.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listBuildsWithSource(database: Database): Promise<string[]> {
  return database.run(async client => {
    const builds = await client.orm.public.Build.where(({state}) =>
      state.in(['uploading', 'queued']),
    )
      .select('id')
      .all();
    return builds.map(({id}) => id);
  });
}

/**
 * Returns what the Mac must keep: the source of the workspaces, and the apps of the builds, that have not
 * ended or only did after `endedSince`.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listKeptOnMac(database: Database, endedSince: Date): Promise<KeptOnMac> {
  return database.run(async client => {
    const {Build, Workspace} = client.orm.public;
    const endedStates: WorkspaceState[] = ['failed', 'archived'];
    const builders = Workspace.where(({builds}) => builds.some()).select('id');
    const builds = Build.select('id');
    const kept = await Promise.all([
      builders.where(({state}) => state.notIn(endedStates)).all(),
      builders
        .where(({state}) => state.in(endedStates))
        // Nothing changes them later
        .where(({updatedAt}) => updatedAt.gt(endedSince))
        .all(),
      builds.where(({state}) => state.in(['running', 'succeeded'])).all(),
      builds
        .where({state: 'expired'})
        .where(({updatedAt}) => updatedAt.gt(endedSince))
        .all(),
    ]);
    const [open, ended, current, expired] = kept.map(rows => rows.map(({id}) => id));
    return {
      workspaces: [...(open ?? []), ...(ended ?? [])],
      builds: [...(current ?? []), ...(expired ?? [])],
    };
  });
}

/** A workspace that must learn how a build ended. */
export interface BuildWaiter {
  workspaceId: string;
  build: Build;
}

/** Stores that a workspace gets a message once a build ends, or at once if it has. */
export async function addBuildWaiter(
  database: Database,
  buildId: string,
  workspaceId: string,
): Promise<void> {
  await database.run(client => insertWaiter(client.orm, buildId, workspaceId));
}

async function insertWaiter(orm: Orm, buildId: string, workspaceId: string): Promise<void> {
  await orm.public.BuildWaiter.createAndCount([{buildId, workspaceId}], {onConflict: 'skip'});
}

/** Stores that a workspace knows how a build ended, and needs no message. */
export async function removeBuildWaiter(
  database: Database,
  buildId: string,
  workspaceId: string,
): Promise<void> {
  await database.run(client =>
    client.orm.public.BuildWaiter.where({buildId, workspaceId}).deleteAndCount(),
  );
}

/**
 * Returns the workspaces that do not know yet how their build ended.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listWaitersOfEndedBuilds(database: Database): Promise<BuildWaiter[]> {
  return database.run(async client => {
    const rows = await client.orm.public.BuildWaiter.where(({build}) =>
      build.none(({state}) => state.in(OPEN_STATES)),
    )
      .select('workspaceId')
      .include('build', build => build.select(...BUILD_FIELDS))
      .all();
    // Postgres does not allow a missing build, which the types cannot tell
    return rows.flatMap(({workspaceId, build}) => (build ? [{workspaceId, build}] : []));
  });
}

/**
 * Stores the message to a workspace that a build has ended, once, which wakes it if it sleeps. The caller
 * must request a schedule after the last one. Does nothing if the workspace knows, or can get no message.
 * A workspace whose own build was cancelled as it stopped only gets it once it runs again, or it could
 * never sleep.
 *
 * @throws {DatabaseUnavailableError}
 */
export function tellBuildWaiter(
  database: Database,
  {workspaceId, build}: BuildWaiter,
  text: string,
): Promise<void> {
  return database.run(client =>
    client.transaction(async tx => {
      const workspace = await lockWorkspaceTx(tx, workspaceId);
      const isStopped = workspace !== null && isAsleep(workspace.state);
      if (isStopped && build.state === 'cancelled' && build.workspaceId === workspaceId) {
        return;
      }
      const count = await tx.orm.public.BuildWaiter.where({
        buildId: build.id,
        workspaceId,
      }).deleteAndCount();
      if (workspace && count > 0) {
        await tryCreateMessageTx(tx, workspace, text);
      }
    }),
  );
}
