import type {EventSource, WorkspaceLink} from '@sofa/contract';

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
