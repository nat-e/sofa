import {param} from '@prisma/orm-postgres/runtime';
import type {WorkspaceLinkInput} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {inLockOrder} from './workspace-links.ts';

/** The time that the events of an issue start no triage, after a triage or the user dismissed it. */
export const EVENT_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

/** Returns whether the events of a project about any of these things must start no triage at `now`. */
export async function hasActiveCooldownTx(
  tx: Transaction,
  projectId: string,
  links: readonly WorkspaceLinkInput[],
  now: Date,
): Promise<boolean> {
  for (const {source, externalId} of links) {
    const cooldown = await tx.orm.public.EventCooldown.where({projectId, source, externalId})
      .where(({expiresAt}) => expiresAt.gt(now))
      .select('id')
      .first();
    if (cooldown) {
      return true;
    }
  }
  return false;
}

/**
 * Makes the events of a project about these things start no triage for `EVENT_COOLDOWN_MS` from `now`.
 * Never shortens a cooldown. Must come after all other locks, see `lockTriggerOfWorkspaceTx`.
 */
export async function recordCooldownsTx(
  tx: Transaction,
  projectId: string,
  links: readonly WorkspaceLinkInput[],
  now: Date,
): Promise<void> {
  const text = (value: string) => param(value, {codecId: 'pg/text@1'});
  const time = (value: Date) => param(value, {codecId: 'pg/timestamptz-date@1'});
  const expiresAt = new Date(now.getTime() + EVENT_COOLDOWN_MS);
  for (const {source, externalId} of inLockOrder(links)) {
    await tx.execute(
      tx.raw.sql`
        INSERT INTO "EventCooldown"
          (id, "projectId", source, "externalId", "expiresAt", "createdAt", "updatedAt")
        VALUES (
          uuidv7(), ${param(projectId, {codecId: 'pg/uuid@1'})}, ${text(source)},
          ${text(externalId)}, ${time(expiresAt)}, ${time(now)}, ${time(now)}
        )
        ON CONFLICT ("projectId", source, "externalId") DO UPDATE SET
          "expiresAt" = GREATEST("EventCooldown"."expiresAt", EXCLUDED."expiresAt"),
          "updatedAt" = EXCLUDED."updatedAt"`
        .affectedCount()
        .build(),
    );
  }
}

/**
 * Deletes the cooldowns that have ended at `now`.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function pruneExpiredCooldowns(database: Database, now: Date): Promise<void> {
  await database.run(client =>
    client.orm.public.EventCooldown.where(({expiresAt}) => expiresAt.lte(now)).deleteAndCount(),
  );
}
