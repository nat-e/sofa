import type {EventSource} from '@sofa/contract';
import type {Transaction} from './database.ts';
import {log} from './log.ts';

/** The failures in a row that pause a schedule or an event rule. */
export const MAX_FAILURES_IN_A_ROW = 3;

interface TriggerFields {
  id: string;
  /** The name that the user knows it by. */
  name: string;
  projectId: string;
  paused: boolean;
  failuresInARow: number;
}

interface ScheduleTrigger extends TriggerFields {
  kind: 'schedule';
}

interface EventRuleTrigger extends TriggerFields {
  kind: 'event_rule';
}

/**
 * The schedule or the event rule that started a workspace, which no other transaction can change until
 * the end of this one.
 */
export type LockedTrigger = ScheduleTrigger | EventRuleTrigger;

/** The pause of a schedule or an event rule by Sofa, as too many of its workspaces failed in a row. */
export interface TriggerPausedEvent {
  kind: LockedTrigger['kind'];
  triggerId: string;
  triggerName: string;
  projectName: string;
  failuresInARow: number;
  lastFailureReason: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a pause. Called once for each. */
export type OnTriggerPaused = (event: TriggerPausedEvent) => Promise<void> | void;

/** The part of a rule that names it. */
interface NamedEventRule {
  source: EventSource;
  eventType: string;
  label: string | null;
}

/** Returns what the user knows a rule by, as rules have no name: its label, or else its events. */
export function eventRuleName({source, eventType, label}: NamedEventRule): string {
  return label ?? `${source}/${eventType}`;
}

/**
 * Locks what started a workspace, and returns it, or null if the user did. Must come before any lock of
 * the workspace: all transactions lock a project, then a schedule, then an event rule, then a workspace,
 * then its links, then cooldowns, so that none waits for another in a circle.
 */
export async function lockTriggerOfWorkspaceTx(
  tx: Transaction,
  workspaceId: string,
): Promise<LockedTrigger | null> {
  // Postgres makes sure that a workspace has at most one of them
  const workspace = await tx.orm.public.Workspace.where({id: workspaceId})
    .select('scheduleId', 'eventRuleId')
    .first();
  if (workspace?.scheduleId) {
    const schedule = await tx.orm.public.Schedule.where({id: workspace.scheduleId})
      .select('id', 'name', 'projectId', 'paused', 'failuresInARow')
      .forUpdate()
      .first();
    return schedule && {kind: 'schedule', ...schedule};
  }
  if (workspace?.eventRuleId) {
    const rule = await tx.orm.public.EventRule.where({id: workspace.eventRuleId})
      .select('id', 'source', 'eventType', 'label', 'projectId', 'paused', 'failuresInARow')
      .forUpdate()
      .first();
    if (!rule) {
      return null;
    }
    const {id, projectId, paused, failuresInARow} = rule;
    return {kind: 'event_rule', id, name: eventRuleName(rule), projectId, paused, failuresInARow};
  }
  return null;
}

/**
 * Counts a failed workspace of a schedule or an event rule, which pauses it if that is one too many in a
 * row. Returns the event to announce after the commit if this paused it, or else null.
 */
export async function recordTriggerFailureTx(
  tx: Transaction,
  trigger: LockedTrigger,
  failureReason: string,
): Promise<TriggerPausedEvent | null> {
  const failuresInARow = trigger.failuresInARow + 1;
  const mustPause = !trigger.paused && failuresInARow >= MAX_FAILURES_IN_A_ROW;
  await updateTrigger(tx, trigger, {failuresInARow, ...(mustPause ? {paused: true} : {})});
  if (!mustPause) {
    return null;
  }

  const project = await tx.orm.public.Project.where({id: trigger.projectId}).select('name').first();
  return {
    kind: trigger.kind,
    triggerId: trigger.id,
    triggerName: trigger.name,
    projectName: project?.name ?? '',
    failuresInARow,
    lastFailureReason: failureReason,
    occurredAt: new Date(),
  };
}

/**
 * Forgets the failures of a schedule or an event rule, one of whose workspaces succeeded. One that is
 * paused stays so.
 */
export async function resetTriggerFailuresTx(
  tx: Transaction,
  trigger: LockedTrigger,
): Promise<void> {
  await updateTrigger(tx, trigger, {failuresInARow: 0});
}

async function updateTrigger(
  tx: Transaction,
  {kind, id}: LockedTrigger,
  changes: {failuresInARow: number; paused?: boolean},
): Promise<void> {
  switch (kind) {
    case 'schedule':
      await tx.orm.public.Schedule.where({id}).updateAndCount(changes);
      break;
    case 'event_rule':
      await tx.orm.public.EventRule.where({id}).updateAndCount(changes);
      break;
  }
}

/** Logs that a schedule or an event rule was paused. */
export function logTriggerPause({
  kind,
  triggerId,
  triggerName,
  projectName,
  failuresInARow,
  lastFailureReason,
}: TriggerPausedEvent): void {
  log.error(kind === 'schedule' ? 'Schedule paused' : 'Event rule paused', {
    triggerId,
    triggerName,
    projectName,
    failuresInARow,
    lastFailureReason,
  });
}
