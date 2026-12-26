import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type CreateScheduleRequest,
  type Schedule,
  ScheduleIdSchema,
  ScheduleNameSchema,
  type UpdateScheduleRequest,
  type Workspace,
  type WorkspaceState,
} from '@sofa/contract';
import {
  type Database,
  FOREIGN_KEY_VIOLATION,
  type Transaction,
  UNIQUE_VIOLATION,
} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';
import {findPause, WorkspaceRefusalError} from './refusal.ts';
import {createJobWorkspaceTx} from './workspace-store.ts';

type Client = PostgresClient<Contract>;

/** The states of a job that has not ended. */
const UNFINISHED_STATES: WorkspaceState[] = ['queued', 'starting', 'running', 'sleeping'];

/**
 * The schedules that a caller can see and change. All others are missing for it. With a project, the
 * name of a schedule also finds it, unless it is the ID of another one there.
 */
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
 * Returns the schedule with this ID, or this name in the scope, or null if there is none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findSchedule(
  database: Database,
  idOrName: string,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  return database.run(async client => {
    const id = await resolveScheduleId(client, idOrName, scope);
    return id === null ? null : readSchedule(client, id);
  });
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
        return readSchedule(tx, id);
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
 * Changes a schedule and returns it, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If its project has another one with its new name.
 * @throws {DatabaseUnavailableError}
 */
export async function updateSchedule(
  database: Database,
  idOrName: string,
  changes: UpdateScheduleRequest,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  try {
    return await changeSchedule(database, idOrName, changes, scope);
  } catch (error) {
    throw toNameRefusal(error, changes.name);
  }
}

/**
 * Pauses a schedule, or ends its pause and forgets its failures. Returns it, or null if there is none
 * with this ID or name.
 *
 * @throws {DatabaseUnavailableError}
 */
export function setSchedulePaused(
  database: Database,
  idOrName: string,
  paused: boolean,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  const changes = paused ? {paused} : {paused, failuresInARow: 0};
  return changeSchedule(database, idOrName, changes, scope);
}

/**
 * Deletes a schedule and returns it, or null if there is none with this ID or name. A job of it that
 * runs goes on.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function deleteSchedule(
  database: Database,
  idOrName: string,
  scope: ScheduleScope = {},
): Promise<Schedule | null> {
  return database.run(client =>
    client.transaction(async tx => {
      const id = await resolveScheduleId(tx, idOrName, scope);
      if (id === null) {
        return null;
      }
      const locked = await tx.orm.public.Schedule.where({id}).select('id').forUpdate().first();
      const schedule = locked && (await readSchedule(tx, id));
      await tx.orm.public.Schedule.where({id}).deleteAndCount();
      return schedule;
    }),
  );
}

interface SpawnOptions extends ScheduleScope {
  /** The cause of the job. Only the user can run a schedule that is paused. */
  trigger: 'cron' | 'user';
}

/**
 * Stores a new job of a schedule, which waits for a slot, and returns its workspace. A schedule never
 * has two unfinished jobs. Returns null if there is no schedule with this ID or name, or if its cron
 * expression triggers it while it is paused.
 *
 * @throws {WorkspaceRefusalError} If its last job has not ended, or its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function spawnScheduledWorkspace(
  database: Database,
  idOrName: string,
  {trigger, ...scope}: SpawnOptions,
): Promise<Workspace | null> {
  return database.run(client =>
    client.transaction(async tx => {
      const id = await resolveScheduleId(tx, idOrName, scope);
      if (id === null) {
        return null;
      }
      const found = await tx.orm.public.Schedule.where({id}).select('projectId').first();
      // Locked first, like when it is deleted with its schedules
      const project =
        found &&
        (await tx.orm.public.Project.where({id: found.projectId})
          .select('id', 'name', 'paused')
          .forKeyShare()
          .first());
      const schedule =
        project &&
        (await tx.orm.public.Schedule.where({id})
          .select('name', 'prompt', 'paused')
          .forUpdate()
          .first());
      if (!schedule || (schedule.paused && trigger === 'cron')) {
        return null;
      }

      const pause = findPause(project);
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

      const workspace = await createJobWorkspaceTx(tx, {
        projectId: project.id,
        scheduleId: id,
        scheduleName: schedule.name,
        prompt: schedule.prompt,
      });
      await tx.orm.public.Schedule.where({id}).updateAndCount({lastRunAt: new Date()});
      return workspace;
    }),
  );
}

/**
 * Returns the ID of the schedule with this ID or, in the project of the scope, this name. Returns null
 * if the scope has none. Without a project, only an ID finds one, as projects can share names.
 */
async function resolveScheduleId(
  client: Client | Transaction,
  idOrName: string,
  {projectId}: ScheduleScope,
): Promise<string | null> {
  // Postgres refuses to compare other IDs, and some names, such as those with NUL
  if (ScheduleIdSchema.safeParse(idOrName).success) {
    const schedule = await client.orm.public.Schedule.where({
      id: idOrName,
      ...(projectId === undefined ? {} : {projectId}),
    })
      .select('id')
      .first();
    // Otherwise, it can still be a name that looks like an ID
    if (schedule) {
      return schedule.id;
    }
  }
  if (projectId === undefined || !ScheduleNameSchema.safeParse(idOrName).success) {
    return null;
  }
  const schedule = await client.orm.public.Schedule.where({projectId, name: idOrName})
    .select('id')
    .first();
  return schedule?.id ?? null;
}

async function changeSchedule(
  database: Database,
  idOrName: string,
  changes: UpdateScheduleRequest & {paused?: boolean; failuresInARow?: number},
  scope: ScheduleScope,
): Promise<Schedule | null> {
  return database.run(client =>
    client.transaction(async tx => {
      const id = await resolveScheduleId(tx, idOrName, scope);
      if (id === null) {
        return null;
      }
      await tx.orm.public.Schedule.where({id}).updateAndCount(changes);
      return readSchedule(tx, id);
    }),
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

async function readSchedule(client: Client | Transaction, id: string): Promise<Schedule | null> {
  const row = await client.orm.public.Schedule.where({id})
    .include('project', project => project.select('name'))
    .first();
  return row && toSchedule(row);
}

interface ScheduleRow {
  id: string;
  /** The project, which Postgres does not allow to be null, though the types cannot tell. */
  project: {name: string} | null;
  name: string;
  cron: string;
  timeZone: string;
  prompt: string;
  paused: boolean;
  failuresInARow: number;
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
