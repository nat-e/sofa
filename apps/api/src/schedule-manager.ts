import type {
  CreateScheduleRequest,
  Schedule,
  UpdateScheduleRequest,
  Workspace,
} from '@sofa/contract';
import type {PgBoss} from 'pg-boss';
import type {Database} from './database.ts';
import {WORK_OPTIONS} from './job-queue.ts';
import {log} from './log.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {SCHEDULE_TRIGGER_QUEUE, syncCrons, type TriggerJob} from './schedule-cron.ts';
import {
  createSchedule,
  deleteSchedule,
  findSchedule,
  type ScheduleScope,
  setSchedulePaused,
  spawnScheduledWorkspace,
  updateSchedule,
} from './schedule-store.ts';

/** The queue of the job that repairs the crons, in case a change did not reach pg-boss. */
const SCHEDULE_SYNC_QUEUE = 'schedule.sync';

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
 * project.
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
    await this.boss.work(SCHEDULE_SYNC_QUEUE, WORK_OPTIONS, () =>
      syncCrons(this.boss, this.database),
    );

    await syncCrons(this.boss, this.database);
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
   * Changes a schedule. Returns it, or null if there is none with this ID.
   *
   * @throws {InvalidCronError}
   * @throws {WorkspaceRefusalError} If its project has another one with its new name.
   * @throws {DatabaseUnavailableError}
   */
  async update(
    id: string,
    changes: UpdateScheduleRequest,
    scope?: ScheduleScope,
  ): Promise<Schedule | null> {
    const current = await findSchedule(this.database, id, scope);
    if (!current) {
      return null;
    }
    this.checkCron({
      cron: changes.cron ?? current.cron,
      timeZone: changes.timeZone ?? current.timeZone,
    });
    return this.applied(await updateSchedule(this.database, id, changes, scope));
  }

  /**
   * Keeps a schedule from starting jobs by itself. Returns it, or null if there is none with this ID.
   *
   * @throws {DatabaseUnavailableError}
   */
  async pause(id: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(await setSchedulePaused(this.database, id, /* paused= */ true, scope));
  }

  /**
   * Ends the pause of a schedule, and forgets its failures. Returns it, or null if there is none with
   * this ID.
   *
   * @throws {DatabaseUnavailableError}
   */
  async resume(id: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(await setSchedulePaused(this.database, id, /* paused= */ false, scope));
  }

  /**
   * Deletes a schedule. A job of it that runs goes on. Returns the schedule, or null if there is none
   * with this ID.
   *
   * @throws {DatabaseUnavailableError}
   */
  async remove(id: string, scope?: ScheduleScope): Promise<Schedule | null> {
    return this.applied(await deleteSchedule(this.database, id, scope));
  }

  /**
   * Starts a job of a schedule now, even if the schedule is paused. Returns its workspace, or null if
   * there is no schedule with this ID.
   *
   * @throws {WorkspaceRefusalError} If its last job has not ended, or Sofa or its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async runNow(id: string, scope?: ScheduleScope): Promise<Workspace | null> {
    const workspace = await spawnScheduledWorkspace(this.database, id, {...scope, trigger: 'user'});
    if (workspace) {
      await this.onWorkspaceQueued();
    }
    return workspace;
  }

  /**
   * Makes pg-boss follow the changes of these schedules, such as their deletion with their project.
   * Never fails, as the changes are stored: the next sync, within a minute, applies them.
   */
  async applyChanges(scheduleIds: readonly string[]): Promise<void> {
    try {
      await syncCrons(this.boss, this.database, scheduleIds);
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

  /** Starts a job of a schedule at one of its times, unless something is paused or its last one runs. */
  private async trigger(scheduleId: string): Promise<void> {
    try {
      const workspace = await spawnScheduledWorkspace(this.database, scheduleId, {trigger: 'cron'});
      if (workspace) {
        await this.onWorkspaceQueued();
      }
    } catch (error) {
      if (!(error instanceof WorkspaceRefusalError)) {
        throw error;
      }
      log.info('Schedule skipped', {scheduleId, code: error.code, reason: error.message});
    }
  }
}
