import type {Schedule as Cron, PgBoss} from 'pg-boss';
import {ADVISORY_LOCKS, type Database, lockInTransaction} from './database.ts';

/** The queue of jobs that start a job of a schedule, one for each time its cron expression matches. */
export const SCHEDULE_TRIGGER_QUEUE = 'schedule.trigger';

/** The crons that pg-boss returns at once. */
const PAGE_SIZE = 500;

/** The data of a job of `SCHEDULE_TRIGGER_QUEUE`. */
export interface TriggerJob {
  scheduleId: string;
}

/**
 * Makes pg-boss trigger the schedules with these IDs, or all of them without IDs, when they say, and
 * never those that are paused or deleted. Must be called after each change of a schedule. Calls can
 * overlap: each looks at the schedules only once the one before is done.
 *
 * @throws {Error} If pg-boss has not started, or Postgres does not answer.
 */
export async function syncCrons(
  boss: PgBoss,
  database: Database,
  scheduleIds?: readonly string[],
): Promise<void> {
  await database.run(client =>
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
        (await readCrons(boss, scheduleIds)).map(({key, cron, timezone}) => [
          key,
          {cron, timezone},
        ]),
      );

      for (const {id, cron, timeZone} of activeSchedules) {
        const current = crons.get(id);
        crons.delete(id);
        if (current?.cron !== cron || current.timezone !== timeZone) {
          const data: TriggerJob = {scheduleId: id};
          await boss.schedule(SCHEDULE_TRIGGER_QUEUE, cron, data, {
            key: id,
            tz: timeZone,
            singletonKey: id,
            missed: 'skip',
          });
        }
      }
      for (const id of crons.keys()) {
        await boss.unschedule(SCHEDULE_TRIGGER_QUEUE, id);
      }
    }),
  );
}

/** Returns what pg-boss has for the schedules with these IDs, or for all of them. */
async function readCrons(boss: PgBoss, scheduleIds?: readonly string[]): Promise<Cron[]> {
  const crons: Cron[] = [];
  if (scheduleIds) {
    for (const id of scheduleIds) {
      const cron = await boss.getSchedule(SCHEDULE_TRIGGER_QUEUE, id);
      if (cron) {
        crons.push(cron);
      }
    }
    return crons;
  }

  let page: Cron[];
  do {
    page = await boss.getSchedules(SCHEDULE_TRIGGER_QUEUE, undefined, {
      limit: PAGE_SIZE,
      after: crons.at(-1),
    });
    crons.push(...page);
  } while (page.length === PAGE_SIZE);
  return crons;
}
