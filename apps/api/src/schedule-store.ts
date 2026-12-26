import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type CreateScheduleRequest,
  type Schedule,
  ScheduleIdSchema,
  type UpdateScheduleRequest,
  type Workspace,
  type WorkspaceState,
} from '@sofa/contract';
import {
  type Database,
  FOREIGN_KEY_VIOLATION,
  type Transaction,
  UNIQUE_VIOLATION,
  withSavepoint,
} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {deriveJobName, findPauseOf, insertWorkspaceTx} from './workspace-store.ts';

/** The states of a job that has not ended. */
const UNFINISHED_STATES: WorkspaceState[] = ['queued', 'starting', 'running', 'sleeping'];

const MAX_NAME_ATTEMPTS = 10;

/** The schedules that a caller can see and change. All others are missing for it. */
export interface ScheduleScope {
  /** The only project whose schedules to consider. Without it, those of all projects. */
  projectId?: string;
}

/**
 * Returns the schedules, ordered by project, then by name. Those of only one if `project` names it.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listSchedules(
  database: Database,
  {project, projectId}: ScheduleScope & {project?: string} = {},
): Promise<Schedule[]> {
  const projects = await database.run(async client =>
    client.orm.public.Project.where({
      ...(project === undefined ? {} : {name: project}),
      ...(projectId === undefined ? {} : {id: projectId}),
    })
      .select('name')
      .include('schedules', schedules => schedules.orderBy(schedule => schedule.name.asc()))
      .orderBy(({name}) => name.asc())
      .all(),
  );
  return projects.flatMap(({name, schedules}) =>
    schedules.map(schedule => toSchedule({...schedule, project: {name}})),
  );
}

/**
 * Returns the schedule with this ID, or null if there is none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findSchedule(
  database: Database,
  id: string,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  const key = scheduleKey(id, scope);
  return key && database.run(client => readSchedule(client, key));
}

/**
 * Stores a new schedule and returns it, or null if its project does not exist.
 *
 * @throws {WorkspaceRefusalError} If its project has another one with its name.
 * @throws {DatabaseUnavailableError}
 */
export async function createSchedule(
  database: Database,
  {project: projectName, ...fields}: CreateScheduleRequest,
  {projectId}: ScheduleScope = {},
): Promise<Schedule | null> {
  try {
    return await database.run(client =>
      client.transaction(async tx => {
        const project = await tx.orm.public.Project.where({
          name: projectName,
          ...(projectId === undefined ? {} : {id: projectId}),
        })
          .select('id')
          .first();
        if (!project) {
          return null;
        }
        const {id} = await tx.orm.public.Schedule.select('id').create({
          projectId: project.id,
          ...fields,
        });
        return readSchedule(tx, {id});
      }),
    );
  } catch (error) {
    // The project was deleted meanwhile
    if (SqlQueryError.is(error) && error.sqlState === FOREIGN_KEY_VIOLATION) {
      return null;
    }
    throw toNameRefusal(error, fields.name);
  }
}

/**
 * Changes a schedule and returns it, or null if there is none with this ID.
 *
 * @throws {WorkspaceRefusalError} If its project has another one with its new name.
 * @throws {DatabaseUnavailableError}
 */
export async function updateSchedule(
  database: Database,
  id: string,
  changes: UpdateScheduleRequest,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  try {
    return await changeSchedule(database, id, changes, scope);
  } catch (error) {
    throw toNameRefusal(error, changes.name);
  }
}

/**
 * Pauses a schedule, or ends its pause and forgets its failures. Returns it, or null if there is none
 * with this ID.
 *
 * @throws {DatabaseUnavailableError}
 */
export function setSchedulePaused(
  database: Database,
  id: string,
  paused: boolean,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  const changes = paused ? {paused} : {paused, failuresInARow: 0};
  return changeSchedule(database, id, changes, scope);
}

/**
 * Deletes a schedule and returns it, or null if there is none with this ID. A job of it that runs
 * goes on.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function deleteSchedule(
  database: Database,
  id: string,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  const key = scheduleKey(id, scope);
  return (
    key &&
    database.run(client =>
      client.transaction(async tx => {
        const locked = await tx.orm.public.Schedule.where(key).select('id').forUpdate().first();
        const schedule = locked && (await readSchedule(tx, key));
        await tx.orm.public.Schedule.where(key).deleteAndCount();
        return schedule;
      }),
    )
  );
}

interface SpawnOptions extends ScheduleScope {
  /** The cause of the job. Only the user can run a schedule that is paused. */
  trigger: 'cron' | 'user';
}

/**
 * Stores a new job of a schedule, which waits for a slot, and returns its workspace. A schedule never
 * has two unfinished jobs. Returns null if there is no schedule with this ID, or if its cron
 * expression triggers it while it is paused.
 *
 * @throws {WorkspaceRefusalError} If its last job has not ended, or Sofa or its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function spawnScheduledWorkspace(
  database: Database,
  id: string,
  {trigger, ...scope}: SpawnOptions,
): Promise<Workspace | null> {
  const key = scheduleKey(id, scope);
  return (
    key &&
    database.run(client =>
      client.transaction(async tx => {
        const found = await tx.orm.public.Schedule.where(key).select('projectId').first();
        // Locked first, like when it is deleted with its schedules
        const project =
          found &&
          (await tx.orm.public.Project.where({id: found.projectId})
            .select('id')
            .forKeyShare()
            .first());
        const schedule =
          project &&
          (await tx.orm.public.Schedule.where(key)
            .select('id', 'name', 'prompt', 'paused')
            .forUpdate()
            .first());
        if (!schedule || (schedule.paused && trigger === 'cron')) {
          return null;
        }

        const pause = await findPauseOf(tx, {projectId: project.id});
        if (pause) {
          throw pause;
        }
        const unfinished = await tx.orm.public.Workspace.where({scheduleId: id})
          .where(({state}) => state.in(UNFINISHED_STATES))
          .select('name')
          .first();
        if (unfinished) {
          throw new WorkspaceRefusalError(
            'SCHEDULE_ALREADY_RUNNING',
            `Schedule ${schedule.name} is already running, in workspace ${unfinished.name}`,
          );
        }

        const workspace = await insertJob(tx, project.id, schedule);
        await tx.orm.public.Schedule.where({id}).updateAndCount({lastRunAt: new Date()});
        return workspace;
      }),
    )
  );
}

/** Stores the workspace of a job, under a name that no other one has. */
async function insertJob(
  tx: Transaction,
  projectId: string,
  {id: scheduleId, name: scheduleName, prompt}: {id: string; name: string; prompt: string},
): Promise<Workspace> {
  const repos = await tx.orm.public.Repo.where({projectId})
    .select('name', 'defaultBranch', 'access')
    .all();
  for (let attempt = 1; ; attempt++) {
    const name = deriveJobName(scheduleName);
    try {
      // The error of a name that is taken would otherwise end the transaction
      return await withSavepoint(tx, () =>
        insertWorkspaceTx(tx, {id: projectId, repos}, {name, prompt, kind: 'job', scheduleId}),
      );
    } catch (error) {
      const isNameTaken =
        error instanceof WorkspaceRefusalError && error.code === 'WORKSPACE_ALREADY_EXISTS';
      if (!isNameTaken || attempt === MAX_NAME_ATTEMPTS) {
        throw error;
      }
    }
  }
}

interface ScheduleKey extends ScheduleScope {
  id: string;
}

/** Returns the filter that finds a schedule by its ID, or null for an ID that Postgres refuses. */
function scheduleKey(id: string, {projectId}: ScheduleScope): ScheduleKey | null {
  if (!ScheduleIdSchema.safeParse(id).success) {
    return null;
  }
  return projectId === undefined ? {id} : {id, projectId};
}

async function changeSchedule(
  database: Database,
  id: string,
  changes: UpdateScheduleRequest & {paused?: boolean; failuresInARow?: number},
  scope: ScheduleScope,
): Promise<Schedule | null> {
  const key = scheduleKey(id, scope);
  return (
    key &&
    database.run(client =>
      client.transaction(async tx => {
        await tx.orm.public.Schedule.where(key).updateAndCount(changes);
        return readSchedule(tx, key);
      }),
    )
  );
}

/** Returns the refusal of a name that another schedule of the project has, or else the same error. */
function toNameRefusal(error: unknown, name?: string): unknown {
  const isTaken =
    SqlQueryError.is(error) &&
    error.sqlState === UNIQUE_VIOLATION &&
    error.constraint === 'Schedule_projectId_name_key';
  return isTaken
    ? new WorkspaceRefusalError('SCHEDULE_ALREADY_EXISTS', `Schedule ${name} already exists`, {
        cause: error,
      })
    : error;
}

async function readSchedule(
  client: PostgresClient<Contract> | Transaction,
  key: ScheduleKey,
): Promise<Schedule | null> {
  const row = await client.orm.public.Schedule.where(key)
    .include('project', project => project.select('name'))
    .first();
  return row && toSchedule(row);
}

interface ScheduleRow extends Omit<Schedule, 'project' | 'lastRunAt' | 'createdAt' | 'updatedAt'> {
  /** Never null, as Postgres does not allow it, which the types cannot tell. */
  project: {name: string} | null;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Returns a schedule as the API shows it. */
function toSchedule(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    project: row.project?.name ?? '',
    name: row.name,
    cron: row.cron,
    timeZone: row.timeZone,
    prompt: row.prompt,
    paused: row.paused,
    failuresInARow: row.failuresInARow,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
