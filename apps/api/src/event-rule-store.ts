import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import {
  type CreateEventRuleRequest,
  type EventRule,
  EventRuleIdSchema,
  type EventSource,
  type UpdateEventRuleRequest,
} from '@sofa/contract';
import {
  type Database,
  FOREIGN_KEY_VIOLATION,
  type Transaction,
  UNIQUE_VIOLATION,
} from './database.ts';
import {WorkspaceRefusalError} from './refusal.ts';

/** The event rules that a caller can see and change. All others are missing for it. */
export interface EventRuleScope {
  /** The only project whose rules to consider. Without it, those of all projects. */
  projectId?: string;
}

/**
 * Returns the event rules, ordered by project, source, event type, then label. Those of only one
 * project if `project` names it.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listEventRules(
  database: Database,
  {project, projectId}: EventRuleScope & {project?: string} = {},
): Promise<EventRule[]> {
  const projects = await database.run(async client =>
    client.orm.public.Project.where({
      ...(project === undefined ? {} : {name: project}),
      ...(projectId === undefined ? {} : {id: projectId}),
    })
      .select('name')
      .include('eventRules', rules =>
        rules.orderBy([
          rule => rule.source.asc(),
          rule => rule.eventType.asc(),
          rule => rule.label.asc(),
          rule => rule.id.asc(),
        ]),
      )
      .orderBy(({name}) => name.asc())
      .all(),
  );
  return projects.flatMap(({name, eventRules}) =>
    eventRules.map(rule => toEventRule({...rule, project: {name}})),
  );
}

/**
 * Returns the event rule with this ID, or null if there is none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findEventRule(
  database: Database,
  id: string,
  scope: EventRuleScope = {},
): Promise<EventRule | null> {
  return isEventRuleId(id)
    ? database.run(client => client.transaction(tx => readEventRule(tx, id, scope)))
    : null;
}

/**
 * Stores a new event rule and returns it, or null if its project does not exist.
 *
 * @throws {WorkspaceRefusalError} If its project has another one for the same events and label.
 * @throws {DatabaseUnavailableError}
 */
export async function createEventRule(
  database: Database,
  {project: projectName, ...fields}: CreateEventRuleRequest,
  {projectId}: EventRuleScope = {},
): Promise<EventRule | null> {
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
        const {id} = await tx.orm.public.EventRule.select('id').create({
          projectId: project.id,
          ...fields,
        });
        return readEventRule(tx, id);
      }),
    );
  } catch (error) {
    // The project was deleted meanwhile
    if (SqlQueryError.is(error) && error.sqlState === FOREIGN_KEY_VIOLATION) {
      return null;
    }
    throw toDuplicateRefusal(error);
  }
}

/**
 * Changes an event rule and returns it, or null if there is none with this ID.
 *
 * @throws {WorkspaceRefusalError} If its project has another one for the same events and label.
 * @throws {DatabaseUnavailableError}
 */
export async function updateEventRule(
  database: Database,
  id: string,
  changes: UpdateEventRuleRequest,
  scope: EventRuleScope = {},
): Promise<EventRule | null> {
  try {
    return await changeEventRule(database, id, changes, scope);
  } catch (error) {
    throw toDuplicateRefusal(error);
  }
}

/**
 * Pauses an event rule, or ends its pause and forgets its failures. Returns it, or null if there is none
 * with this ID.
 *
 * @throws {DatabaseUnavailableError}
 */
export function setEventRulePaused(
  database: Database,
  id: string,
  paused: boolean,
  scope: EventRuleScope = {},
): Promise<EventRule | null> {
  const changes = paused ? {paused} : {paused, failuresInARow: 0};
  return changeEventRule(database, id, changes, scope);
}

/**
 * Deletes an event rule and returns it, or null if there is none with this ID. The workspaces that it
 * started go on.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function deleteEventRule(
  database: Database,
  id: string,
  scope: EventRuleScope = {},
): Promise<EventRule | null> {
  if (!isEventRuleId(id)) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      const locked = await tx.orm.public.EventRule.where(ruleKey(id, scope))
        .select('id')
        .forUpdate()
        .first();
      const rule = locked && (await readEventRule(tx, id));
      await tx.orm.public.EventRule.where(ruleKey(id, scope)).deleteAndCount();
      return rule;
    }),
  );
}

async function changeEventRule(
  database: Database,
  id: string,
  changes: UpdateEventRuleRequest & {paused?: boolean; failuresInARow?: number},
  scope: EventRuleScope,
): Promise<EventRule | null> {
  if (!isEventRuleId(id)) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      await tx.orm.public.EventRule.where(ruleKey(id, scope)).updateAndCount(changes);
      return readEventRule(tx, id, scope);
    }),
  );
}

/** Returns whether an ID can be that of a rule. Postgres refuses to compare others. */
function isEventRuleId(id: string): boolean {
  return EventRuleIdSchema.safeParse(id).success;
}

function ruleKey(id: string, {projectId}: EventRuleScope): {id: string; projectId?: string} {
  return {id, ...(projectId === undefined ? {} : {projectId})};
}

/** Returns the refusal of a rule that its project already has, or else the same error. */
function toDuplicateRefusal(error: unknown): unknown {
  const isDuplicate =
    SqlQueryError.is(error) &&
    error.sqlState === UNIQUE_VIOLATION &&
    // Prisma adds a hash to the name of the index
    error.constraint?.startsWith('event_rule_unique_') === true;
  return isDuplicate
    ? new WorkspaceRefusalError(
        'EVENT_RULE_ALREADY_EXISTS',
        'The project already has a rule for these events and this label',
        {cause: error},
      )
    : error;
}

async function readEventRule(
  tx: Transaction,
  id: string,
  scope: EventRuleScope = {},
): Promise<EventRule | null> {
  const row = await tx.orm.public.EventRule.where(ruleKey(id, scope))
    .include('project', project => project.select('name'))
    .first();
  return row && toEventRule(row);
}

interface EventRuleRow {
  id: string;
  /** The project, which Postgres does not allow to be null, though the types cannot tell. */
  project: {name: string} | null;
  source: EventSource;
  eventType: string;
  label: string | null;
  prompt: string;
  paused: boolean;
  failuresInARow: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Returns an event rule as the API shows it. */
function toEventRule(row: EventRuleRow): EventRule {
  return {
    id: row.id,
    project: row.project?.name ?? '',
    source: row.source,
    eventType: row.eventType,
    label: row.label,
    prompt: row.prompt,
    paused: row.paused,
    failuresInARow: row.failuresInARow,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
