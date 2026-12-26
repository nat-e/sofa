import type {Transaction} from './database.ts';
import {log} from './log.ts';

/** The failures in a row that pause a schedule or an event rule. */
export const MAX_FAILURES_IN_A_ROW = 3;

/** A schedule that Sofa paused, as too many of its jobs failed in a row. */
export interface SchedulePausedEvent {
  scheduleId: string;
  scheduleName: string;
  projectName: string;
  failuresInARow: number;
  lastFailureReason: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a pause. Called once for each. */
export type OnSchedulePaused = (event: SchedulePausedEvent) => Promise<void> | void;

/** A schedule that no other transaction can change until the end of this one. */
export type LockedSchedule = NonNullable<Awaited<ReturnType<typeof lockScheduleOfWorkspaceTx>>>;

/**
 * Locks the schedule that started a workspace, and returns it, or null if there is none. Must come
 * before any lock of an event rule or the workspace: all transactions lock a project, then a schedule,
 * then an event rule, then a workspace, so that none waits for another in a circle.
 */
export async function lockScheduleOfWorkspaceTx(tx: Transaction, workspaceId: string) {
  const workspace = await tx.orm.public.Workspace.where({id: workspaceId})
    .select('scheduleId')
    .first();
  if (!workspace?.scheduleId) {
    return null;
  }
  return tx.orm.public.Schedule.where({id: workspace.scheduleId})
    .select('id', 'name', 'projectId', 'paused', 'failuresInARow')
    .forUpdate()
    .first();
}

/**
 * Counts a failed job of a schedule, which pauses the schedule if it is one too many in a row. Returns
 * the event to announce after the commit if this paused it, or else null.
 */
export async function recordScheduleFailureTx(
  tx: Transaction,
  {id, name, projectId, paused, failuresInARow: earlierFailures}: LockedSchedule,
  failureReason: string,
): Promise<SchedulePausedEvent | null> {
  const failuresInARow = earlierFailures + 1;
  const mustPause = !paused && failuresInARow >= MAX_FAILURES_IN_A_ROW;
  await tx.orm.public.Schedule.where({id}).updateAndCount({
    failuresInARow,
    ...(mustPause ? {paused: true} : {}),
  });
  if (!mustPause) {
    return null;
  }

  const project = await tx.orm.public.Project.where({id: projectId}).select('name').first();
  return {
    scheduleId: id,
    scheduleName: name,
    projectName: project?.name ?? '',
    failuresInARow,
    lastFailureReason: failureReason,
    occurredAt: new Date(),
  };
}

/** Forgets the failures of a schedule, one of whose jobs succeeded. One that is paused stays so. */
export async function resetScheduleFailuresTx(
  tx: Transaction,
  {id}: LockedSchedule,
): Promise<void> {
  await tx.orm.public.Schedule.where({id}).updateAndCount({failuresInARow: 0});
}

/** Logs that a schedule was paused. */
export function logSchedulePause({
  scheduleId,
  scheduleName,
  projectName,
  failuresInARow,
  lastFailureReason,
}: SchedulePausedEvent): void {
  log.error('Schedule paused', {
    scheduleId,
    scheduleName,
    projectName,
    failuresInARow,
    lastFailureReason,
  });
}
