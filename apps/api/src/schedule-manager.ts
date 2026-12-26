import type {
  CreateScheduleRequest,
  Schedule,
  UpdateScheduleRequest,
  Workspace,
} from '@sofa/contract';
import type {Schedule as Cron, PgBoss} from 'pg-boss';
import {ADVISORY_LOCKS, type Database, lockInTransaction} from './database.ts';
import {WORK_OPTIONS} from './job-queue.ts';
import {log} from './log.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {
  createSchedule,
  deleteSchedule,
  findSchedule,
  type ScheduleScope,
  setSchedulePaused,
  spawnScheduledWorkspace,
  updateSchedule,
} from './schedule-store.ts';

/** The queue of jobs that start a job of a schedule, one for each time its cron expression matches. */
const SCHEDULE_TRIGGER_QUEUE = 'schedule.trigger';

/** The queue of the job that repairs the crons, in case a change did not reach pg-boss. */
const SCHEDULE_SYNC_QUEUE = 'schedule.sync';

/** The crons that pg-boss returns at once. */
const CRON_PAGE_SIZE = 500;

/** The data of a job of `SCHEDULE_TRIGGER_QUEUE`. */
interface TriggerJob {
  scheduleId: string;
}

/** An error thrown when a cron expression never matches, or cannot be read. */
export class InvalidCronError extends Error {
  override readonly name = 'InvalidCronError';
}

interface ScheduleManagerOptions {
  database: Database;
  /** The queues, which must have started before the manager does. */
  boss: PgBoss;
  /** The listener for each workspace that now waits for a slot. */
  onWorkspaceQueued: () => Promise<void>;
}

/**
 * The manager that creates, changes and deletes schedules, and starts their jobs: when their cron
 * expression says, or when the user asks. A `ScheduleScope` limits a call to the schedules of a
 * project, and lets it name them.
 */
export class ScheduleManager {
  private readonly database: Database;
  private readonly boss: PgBoss;
  private readonly onWorkspaceQueued: () => Promise<void>;
  private hasStarted = false;

  constructor({database, boss, onWorkspaceQueued}: ScheduleManagerOptions) {
    this.database = database;
    this.boss = boss;
    this.onWorkspaceQueued = onWorkspaceQueued;
  }

  /** Whether the schedules start their jobs. */
  get isReady(): boolean {
    return this.hasStarted;
  }

  /** Starts to trigger the schedules. */
  async start(): Promise<void> {
    await this.boss.createQueue(SCHEDULE_TRIGGER_QUEUE, {policy: 'exclusive'});
    await this.boss.createQueue(SCHEDULE_SYNC_QUEUE, {policy: 'stately'});
    await this.boss.work<TriggerJob>(SCHEDULE_TRIGGER_QUEUE, WORK_OPTIONS, async jobs => {
      for (const {data} of jobs) {
        await this.trigger(data.scheduleId);
      }
    });
    await this.boss.work(SCHEDULE_SYNC_QUEUE, WORK_OPTIONS, () => this.syncCrons());

    await this.syncCrons();
    await this.boss.schedule(SCHEDULE_SYNC_QUEUE, '* * * * *', null, {singletonKey: 'tick'});
    this.hasStarted = true;
  }

  /**
   * Creates a schedule. Returns null if its project does not exist.
   *
   * @throws {InvalidCronError}
   * @throws {WorkspaceRefusalError} If its project has another one with its name.
   * @throws {DatabaseUnavailableError}
   */
  async create(request: CreateScheduleRequest, scope?: ScheduleScope): Promise<Schedule | null> {
    this.checkCron(request);
    const schedule = await createSchedule(this.database, request, scope);
    return this.applied(schedule);
  }

  /**
   * Changes a schedule. Returns it, or null if there is none with this ID or name.
   *
   * @throws {InvalidCronError}
   * @throws {WorkspaceRefusalError} If its project has another one with its new name.
   * @throws {DatabaseUnavailableError}
   */
  async update(
    idOrName: string,
    changes: UpdateScheduleRequest,
    scope?: ScheduleScope,
  ): Promise<Schedule | null> {
    const current = await findSchedule(this.database, idOrName, scope);
    if (!current) {
      return null;
    }
    this.checkCron({
      cron: changes.cron ?? current.cron,
      timeZone: changes.timeZone ?? current.timeZone,
    });
    return this.applied(await updateSchedule(this.database, current.id, changes, scope));
  }

  /**
   * Keeps a schedule from starting jobs by itself. Returns it, or null if there is none with this ID
   * or name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async pause(idOrName: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(
      await setSchedulePaused(this.database, idOrName, /* paused= */ true, scope),
    );
  }

  /**
   * Ends the pause of a schedule, and forgets its failures. Returns it, or null if there is none with
   * this ID or name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async resume(idOrName: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(
      await setSchedulePaused(this.database, idOrName, /* paused= */ false, scope),
    );
  }

  /**
   * Deletes a schedule. A job of it that runs goes on. Returns the schedule, or null if there is none
   * with this ID or name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async remove(idOrName: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(await deleteSchedule(this.database, idOrName, scope));
  }

  /**
   * Starts a job of a schedule now, even if the schedule is paused. Returns its workspace, or null if
   * there is no schedule with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If its last job has not ended, or its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async runNow(idOrName: string, scope?: ScheduleScope): Promise<Workspace | null> {
    const workspace = await spawnScheduledWorkspace(this.database, idOrName, {
      ...scope,
      trigger: 'user',
    });
    if (workspace) {
      await this.onWorkspaceQueued();
    }
    return workspace;
  }

  /** Returns the next time at which a schedule starts a job by itself, or null while it is paused. */
  nextRunAt({cron, timeZone, paused}: Schedule): Date | null {
    if (paused) {
      return null;
    }
    return this.boss.previewSchedule(cron, {tz: timeZone, count: 1})[0] ?? null;
  }

  /**
   * Makes pg-boss follow the changes of these schedules that this manager did not make, such as their
   * pause after failures or their deletion with their project.
   * Never fails, as the changes are stored: the next sync, within a minute, applies them.
   */
  async applyChanges(scheduleIds: readonly string[]): Promise<void> {
    try {
      await this.syncCrons(scheduleIds);
    } catch (error) {
      log.warn('Schedules not applied yet', {scheduleIds, error});
    }
  }

  /** Applies the change of a schedule, if there is one, and returns the schedule. */
  private async applied(schedule: Schedule | null): Promise<Schedule | null> {
    if (schedule) {
      await this.applyChanges([schedule.id]);
    }
    return schedule;
  }

  /** Throws an `InvalidCronError` unless pg-boss can tell when the expression next matches. */
  private checkCron({cron, timeZone}: {cron: string; timeZone: string}): void {
    try {
      this.boss.previewSchedule(cron, {tz: timeZone, count: 1});
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      throw new InvalidCronError(error.message, {cause: error});
    }
  }

  /**
   * Starts a job of a schedule at one of its times, unless it or its project is paused, or its last
   * job still runs.
   */
  private async trigger(scheduleId: string): Promise<void> {
    let workspace: Workspace | null;
    try {
      workspace = await spawnScheduledWorkspace(this.database, scheduleId, {trigger: 'cron'});
    } catch (error) {
      if (!(error instanceof WorkspaceRefusalError)) {
        throw error;
      }
      log.info('Schedule skipped', {scheduleId, code: error.code, reason: error.message});
      return;
    }
    if (workspace) {
      await this.onWorkspaceQueued();
    }
  }

  /**
   * Makes pg-boss trigger the schedules with these IDs, or all of them without IDs, when they say, and
   * never those that are paused or deleted. Calls can overlap: each looks at the schedules only once
   * the one before is done.
   */
  private async syncCrons(scheduleIds?: readonly string[]): Promise<void> {
    await this.database.run(client =>
      client.transaction(async tx => {
        await lockInTransaction(tx, ADVISORY_LOCKS.syncSchedules);

        const activeSchedules = await tx.orm.public.Schedule.where({paused: false})
          .with(
            schedules =>
              scheduleIds !== undefined && schedules.where(({id}) => id.in([...scheduleIds])),
          )
          .select('id', 'cron', 'timeZone')
          .all();
        const crons = new Map(
          (await this.readCrons(scheduleIds)).map(({key, cron, timezone}) => [
            key,
            {cron, timezone},
          ]),
        );

        for (const {id, cron, timeZone} of activeSchedules) {
          const current = crons.get(id);
          crons.delete(id);
          if (current?.cron !== cron || current.timezone !== timeZone) {
            const data: TriggerJob = {scheduleId: id};
            await this.boss.schedule(SCHEDULE_TRIGGER_QUEUE, cron, data, {
              key: id,
              tz: timeZone,
              singletonKey: id,
              missed: 'skip',
            });
          }
        }
        for (const id of crons.keys()) {
          await this.boss.unschedule(SCHEDULE_TRIGGER_QUEUE, id);
        }
      }),
    );
  }

  /** Returns what pg-boss has for the schedules with these IDs, or for all of them. */
  private async readCrons(scheduleIds?: readonly string[]): Promise<Cron[]> {
    const crons: Cron[] = [];
    if (scheduleIds) {
      for (const id of scheduleIds) {
        const cron = await this.boss.getSchedule(SCHEDULE_TRIGGER_QUEUE, id);
        if (cron) {
          crons.push(cron);
        }
      }
      return crons;
    }

    let page: Cron[];
    do {
      page = await this.boss.getSchedules(SCHEDULE_TRIGGER_QUEUE, undefined, {
        limit: CRON_PAGE_SIZE,
        after: crons.at(-1),
      });
      crons.push(...page);
    } while (page.length === CRON_PAGE_SIZE);
    return crons;
  }
}
