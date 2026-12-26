import type {EventSource} from '@sofa/contract';
import type {Transaction} from './database.ts';
import {log} from './log.ts';
import {MAX_FAILURES_IN_A_ROW} from './schedule-failures.ts';

/** An event rule that Sofa paused, as too many of its workspaces failed in a row. */
export interface EventRulePausedEvent {
  ruleId: string;
  ruleName: string;
  projectName: string;
  failuresInARow: number;
  lastFailureReason: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a pause. Called once for each. */
export type OnEventRulePaused = (event: EventRulePausedEvent) => Promise<void> | void;

/** An event rule that no other transaction can change until the end of this one. */
export type LockedEventRule = NonNullable<Awaited<ReturnType<typeof lockEventRuleOfWorkspaceTx>>>;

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
 * Locks the event rule that started a workspace, and returns it, or null if there is none. Must come
 * after the lock of a schedule and before any lock of the workspace: all transactions lock a project,
 * then a schedule, then an event rule, then a workspace, so that none waits for another in a circle.
 */
export async function lockEventRuleOfWorkspaceTx(tx: Transaction, workspaceId: string) {
  const workspace = await tx.orm.public.Workspace.where({id: workspaceId})
    .select('eventRuleId')
    .first();
  if (!workspace?.eventRuleId) {
    return null;
  }
  return tx.orm.public.EventRule.where({id: workspace.eventRuleId})
    .select('id', 'source', 'eventType', 'label', 'projectId', 'paused', 'failuresInARow')
    .forUpdate()
    .first();
}

/**
 * Counts a failed workspace of an event rule, which pauses the rule if it is one too many in a row.
 * Returns the event to announce after the commit if this paused it, or else null.
 */
export async function recordEventRuleFailureTx(
  tx: Transaction,
  rule: LockedEventRule,
  failureReason: string,
): Promise<EventRulePausedEvent | null> {
  const failuresInARow = rule.failuresInARow + 1;
  const mustPause = !rule.paused && failuresInARow >= MAX_FAILURES_IN_A_ROW;
  await tx.orm.public.EventRule.where({id: rule.id}).updateAndCount({
    failuresInARow,
    ...(mustPause ? {paused: true} : {}),
  });
  if (!mustPause) {
    return null;
  }

  const project = await tx.orm.public.Project.where({id: rule.projectId}).select('name').first();
  return {
    ruleId: rule.id,
    ruleName: eventRuleName(rule),
    projectName: project?.name ?? '',
    failuresInARow,
    lastFailureReason: failureReason,
    occurredAt: new Date(),
  };
}

/** Forgets the failures of a rule, one of whose workspaces succeeded. One that is paused stays so. */
export async function resetEventRuleFailuresTx(
  tx: Transaction,
  {id}: LockedEventRule,
): Promise<void> {
  await tx.orm.public.EventRule.where({id}).updateAndCount({failuresInARow: 0});
}

/** Logs that an event rule was paused. */
export function logEventRulePause({
  ruleId,
  ruleName,
  projectName,
  failuresInARow,
  lastFailureReason,
}: EventRulePausedEvent): void {
  log.error('Event rule paused', {
    ruleId,
    ruleName,
    projectName,
    failuresInARow,
    lastFailureReason,
  });
}
