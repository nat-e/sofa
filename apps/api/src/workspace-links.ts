import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {EventSource, WorkspaceLink, WorkspaceLinkInput} from '@sofa/contract';
import {type Transaction, UNIQUE_VIOLATION} from './database.ts';
import {WorkspaceRefusalError} from './refusal.ts';

/**
 * Stores the open links of a workspace, and returns them. The caller must have locked the workspace, or
 * just created it: all transactions lock a workspace before its links, so that none waits for another
 * in a circle.
 *
 * @throws {WorkspaceRefusalError} If there is an open link to the same thing. The transaction can then
 *     only be undone.
 */
export async function insertLinksTx(
  tx: Transaction,
  workspaceId: string,
  links: readonly WorkspaceLinkInput[],
): Promise<WorkspaceLink[]> {
  const inserted: WorkspaceLink[] = [];
  // In the same order everywhere, as two transactions with the same links could wait for each other
  const sortedLinks = links.toSorted((a, b) => (refOf(a) < refOf(b) ? -1 : 1));
  for (const {source, externalId} of sortedLinks) {
    try {
      const row = await tx.orm.public.WorkspaceLink.create({workspaceId, source, externalId});
      inserted.push(toWorkspaceLink(row));
    } catch (error) {
      if (!isLinkConflict(error)) {
        throw error;
      }
      throw new WorkspaceRefusalError(
        'WORKSPACE_LINK_ALREADY_OPEN',
        `A workspace already has an open link to ${refOf({source, externalId})}`,
        {cause: error},
      );
    }
  }
  return inserted;
}

/**
 * Links a workspace to a thing, unless a workspace has an open link to it. The caller must have locked
 * the workspace, as for `insertLinksTx`.
 */
export async function insertLinkIfOpenTx(
  tx: Transaction,
  workspaceId: string,
  {source, externalId}: WorkspaceLinkInput,
): Promise<void> {
  await tx.orm.public.WorkspaceLink.createAndCount([{workspaceId, source, externalId}], {
    onConflict: 'skip',
  });
}

/** Returns the IDs of the open link to a thing and of its workspace, or null if there is none. */
export function findOpenLinkTx(
  tx: Transaction,
  {source, externalId}: WorkspaceLinkInput,
): Promise<{id: string; workspaceId: string} | null> {
  return tx.orm.public.WorkspaceLink.where({source, externalId, closedAt: null})
    .select('id', 'workspaceId')
    .first();
}

/** Closes a link of a workspace that the caller has locked. Returns it, or null if there is none. */
export async function closeLinkTx(
  tx: Transaction,
  workspaceId: string,
  linkId: string,
): Promise<WorkspaceLink | null> {
  const row = await tx.orm.public.WorkspaceLink.where({id: linkId, workspaceId}).updateFirst(
    ({closedAt}, {fns}) => ({
      closedAt: fns.raw`COALESCE(${closedAt}, now())`.returns('pg/timestamptz-date@1'),
    }),
  );
  return row && toWorkspaceLink(row);
}

/** Closes the links of a workspace that the caller has just archived. */
export async function closeLinksOfTx(tx: Transaction, workspaceId: string): Promise<void> {
  await tx.orm.public.WorkspaceLink.where({workspaceId, closedAt: null}).updateAndCount({
    closedAt: new Date(),
  });
}

/** Returns whether a query failed because a link to the same thing is open. */
function isLinkConflict(error: unknown): boolean {
  return (
    SqlQueryError.is(error) &&
    error.sqlState === UNIQUE_VIOLATION &&
    // Prisma adds a hash to the name of the index
    error.constraint?.startsWith('workspace_link_open_') === true
  );
}

function refOf({source, externalId}: WorkspaceLinkInput): string {
  return `${source}:${externalId}`;
}

interface WorkspaceLinkRow {
  id: string;
  workspaceId: string;
  source: EventSource;
  externalId: string;
  closedAt: Date | null;
  createdAt: Date;
}

/** Returns a link as the API shows it. */
export function toWorkspaceLink({
  id,
  workspaceId,
  source,
  externalId,
  closedAt,
  createdAt,
}: WorkspaceLinkRow): WorkspaceLink {
  return {
    id,
    workspaceId,
    source,
    externalId,
    closedAt: closedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
  };
}
