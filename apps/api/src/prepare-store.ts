import {randomUUIDv7} from 'node:crypto';
import {type Project, ProjectNameSchema} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {log} from './log.ts';
import {
  isPreparable,
  ProjectNotPreparableError,
  readProject,
  STOPPED_PREPARE,
} from './project-store.ts';
import {findPause} from './refusal.ts';
import {getOrCreateSettings} from './settings-store.ts';
import {toSingleLine} from './single-line.ts';
import {createToken, hashToken, isSameToken} from './token.ts';

/** A prepare of a project's copy. */
export interface PrepareRun {
  projectId: string;
  /** Its ID, which is also that of the copy it makes. */
  runId: string;
}

/** A prepare that got its slot. */
export interface StartingPrepare extends PrepareRun {
  /** Whether it starts from nothing, instead of from the project's current copy. */
  fresh: boolean;
}

/**
 * Queues a prepare of a project's copy, and returns the project, or null if there is none with this
 * name. While another one runs, it is queued to follow that one. A `fresh` request stays so if a
 * later one is not.
 *
 * @throws {WorkspaceRefusalError} If Sofa or the project is paused.
 * @throws {ProjectNotPreparableError} If a copy of the project would be empty.
 * @throws {DatabaseUnavailableError}
 */
export async function requestPrepare(
  database: Database,
  name: string,
  {fresh}: {fresh: boolean},
): Promise<Project | null> {
  // No project has an invalid name, and Postgres refuses some, such as those with NUL
  if (!ProjectNameSchema.safeParse(name).success) {
    return null;
  }
  const settings = await getOrCreateSettings(database);
  return database.run(client =>
    client.transaction(async tx => {
      const locked = await tx.orm.public.Project.where({name})
        .select('id', 'prepareRequest')
        .forUpdate()
        .first();
      const project = locked && (await readProject(tx, name));
      if (!project) {
        return null;
      }
      const pause = findPause(settings, project);
      if (pause) {
        throw pause;
      }
      if (!isPreparable(project)) {
        throw new ProjectNotPreparableError(
          `Project ${name} has no repos, services or setup command to prepare`,
        );
      }

      await tx.orm.public.Project.where({id: project.id}).updateAndCount({
        prepareRequest: fresh || locked.prepareRequest === 'fresh' ? 'fresh' : 'incremental',
      });
      return readProject(tx, name);
    }),
  );
}

/**
 * Queues a prepare of every project that has something to prepare, unless one runs or is queued, or
 * the project or Sofa is paused.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function requestNightlyPrepares(database: Database): Promise<void> {
  if ((await getOrCreateSettings(database)).paused) {
    return;
  }
  await database.run(async client => {
    const idle = {paused: false, prepareRequest: null, preparingRunId: null};
    const projects = await client.orm.public.Project.where(idle)
      .select('id', 'setupCommand')
      .include('repos', repos => repos.select('id'))
      .include('services', services => services.select('id'))
      .all();
    for (const project of projects) {
      if (isPreparable(project)) {
        await client.orm.public.Project.where({id: project.id, ...idle}).updateAndCount({
          prepareRequest: 'incremental',
        });
      }
    }
  });
}

/**
 * Starts the requested prepare of the project whose copy is the oldest, in a transaction that holds
 * the lock of `fillSlots`. Returns null if there is none, or only large ones while `canBeLarge` is
 * false.
 */
export async function takePrepareSlot(
  tx: Transaction,
  {canBeLarge}: {canBeLarge: boolean},
): Promise<StartingPrepare | null> {
  const requested = await tx.orm.public.Project.where({paused: false, preparingRunId: null})
    .where(({prepareRequest}) => prepareRequest.isNotNull())
    .select('id', 'size', 'setupCommand', 'prepareRequest')
    .include('repos', repos => repos.select('id'))
    .include('services', services => services.select('id'))
    .orderBy([project => project.preparedAt.asc({nulls: 'first'}), project => project.name.asc()])
    .all();
  const next = requested.find(
    project => isPreparable(project) && (project.size !== 'large' || canBeLarge),
  );
  if (!next) {
    return null;
  }

  const runId = randomUUIDv7();
  const {id: projectId, prepareRequest} = next;
  const count = await tx.orm.public.Project.where({
    id: projectId,
    paused: false,
    preparingRunId: null,
    prepareRequest,
  }).updateAndCount({
    preparingRunId: runId,
    preparingStartedAt: new Date(),
    prepareRequest: null,
  });
  // The project may have been edited or deleted meanwhile
  return count > 0 ? {projectId, runId, fresh: prepareRequest === 'fresh'} : null;
}

/** The input from which a running prepare gets its pod. */
interface PrepareInput {
  project: Project;
  /** The prepare that made the project's current copy, or null if it has none. */
  preparedRunId: string | null;
  /** Whether the pod of an earlier attempt may exist, as the run has a token. */
  hasToken: boolean;
}

/**
 * Returns what a prepare needs, or null if it no longer runs.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findPrepareInput(
  database: Database,
  {projectId, runId}: PrepareRun,
): Promise<PrepareInput | null> {
  return database.run(async client => {
    const row = await client.orm.public.Project.where({id: projectId, preparingRunId: runId})
      .select('name', 'preparedRunId', 'prepareTokenHash')
      .first();
    const project = row && (await readProject(client, row.name));
    return (
      project && {
        project,
        preparedRunId: row.preparedRunId,
        hasToken: row.prepareTokenHash !== null,
      }
    );
  });
}

/**
 * Gives a prepare a new token, which replaces any earlier one. Returns the token, which is not
 * stored, or null if the prepare no longer runs.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function issuePrepareToken(
  database: Database,
  {projectId, runId}: PrepareRun,
): Promise<string | null> {
  const token = createToken();
  const count = await database.run(client =>
    client.orm.public.Project.where({id: projectId, preparingRunId: runId}).updateAndCount({
      prepareTokenHash: hashToken(token),
    }),
  );
  return count > 0 ? token : null;
}

/** A prepare whose pod proved who it is with its token. */
interface AuthenticatedPrepare {
  runId: string;
  /** The repos of its project. */
  repos: Array<{url: string}>;
}

/**
 * Returns the prepare that a token belongs to, or null if the token is unknown or the prepare no
 * longer runs.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function authenticatePrepare(
  database: Database,
  token: string,
): Promise<AuthenticatedPrepare | null> {
  const hash = hashToken(token);
  const row = await database.run(client =>
    client.orm.public.Project.where({prepareTokenHash: hash})
      .select('preparingRunId', 'prepareTokenHash')
      .include('repos', repos => repos.select('url').orderBy(repo => repo.position.asc()))
      .first(),
  );
  if (!row?.preparingRunId || !isSameToken(row.prepareTokenHash, hash)) {
    return null;
  }
  return {runId: row.preparingRunId, repos: row.repos};
}

/** The prepares of a project. */
export interface ProjectPrepares {
  projectId: string;
  /** The one that made the current copy, or null if there is none. */
  preparedRunId: string | null;
  preparedAt: Date | null;
  /** The one that runs, or null. */
  preparing: {runId: string; startedAt: Date} | null;
}

/**
 * Returns the prepares of all projects.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listPrepares(database: Database): Promise<ProjectPrepares[]> {
  return database.run(async client => {
    const rows = await client.orm.public.Project.select(
      'id',
      'preparedRunId',
      'preparedAt',
      'preparingRunId',
      'preparingStartedAt',
    ).all();
    return rows.map(({id, preparedRunId, preparedAt, preparingRunId, preparingStartedAt}) => ({
      projectId: id,
      preparedRunId,
      preparedAt,
      preparing:
        preparingRunId === null
          ? null
          : {runId: preparingRunId, startedAt: preparingStartedAt ?? new Date(0)},
    }));
  });
}

/**
 * Makes the copy of a prepare the one that new workspaces clone, which ends the prepare. Returns the
 * prepare whose copy it replaces, if any, or null if this one no longer runs.
 *
 * @throws {DatabaseUnavailableError}
 */
export function completePrepare(
  database: Database,
  {projectId, runId}: PrepareRun,
): Promise<{replacedRunId: string | null} | null> {
  return database.run(client =>
    client.transaction(async tx => {
      const project = await tx.orm.public.Project.where({id: projectId, preparingRunId: runId})
        .select('preparedRunId')
        .forUpdate()
        .first();
      if (!project) {
        return null;
      }
      await tx.orm.public.Project.where({id: projectId}).updateAndCount({
        ...STOPPED_PREPARE,
        preparedRunId: runId,
        preparedAt: new Date(),
        prepareError: null,
      });
      return {replacedRunId: project.preparedRunId};
    }),
  );
}

/** The failure of a prepare. The project keeps its previous copy. */
export interface PrepareFailedEvent {
  projectId: string;
  projectName: string;
  runId: string;
  prepareError: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a failure. Called once for each. */
export type OnPrepareFailed = (event: PrepareFailedEvent) => Promise<void> | void;

/**
 * Ends a prepare that failed, which revokes its token, and tells `onPrepareFailed`. The project keeps
 * the copy it had. Returns false, and does nothing, if the prepare no longer runs. An error of
 * `onPrepareFailed` is only logged.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function failPrepare(
  database: Database,
  {projectId, runId}: PrepareRun,
  reason: string,
  onPrepareFailed: OnPrepareFailed,
): Promise<boolean> {
  const prepareError = toSingleLine(reason);
  const failed = await database.run(client =>
    client.orm.public.Project.where({id: projectId, preparingRunId: runId})
      .select('name')
      .updateFirst({...STOPPED_PREPARE, prepareError}),
  );
  if (!failed) {
    return false;
  }

  try {
    await onPrepareFailed({
      projectId,
      projectName: failed.name,
      runId,
      prepareError,
      occurredAt: new Date(),
    });
  } catch (error) {
    log.error('Prepare failure not announced', {projectId, runId, error});
  }
  return true;
}

/** Logs the failure of a prepare. */
export function logPrepareFailure({projectName, runId, prepareError}: PrepareFailedEvent): void {
  log.error('Prepare failed', {projectName, runId, prepareError});
}
