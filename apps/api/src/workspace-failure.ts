import type {Database} from './database.ts';
import {log} from './log.ts';
import {STOPPED_AGENT, type WorkspaceVersion} from './workspace-store.ts';

const MAX_REASON_LENGTH = 500;

/** The failure of a workspace that was `starting` or `running`. */
export interface WorkspaceFailedEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
  failureReason: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a failure. Called once for each. */
export type OnWorkspaceFailed = (event: WorkspaceFailedEvent) => Promise<void> | void;

interface FailureDependencies {
  database: Database;
  onWorkspaceFailed: OnWorkspaceFailed;
}

interface WorkspaceFailure {
  /** The workspace, in the version that failed. */
  workspace: WorkspaceVersion;
  expectedState: 'starting' | 'running';
  failureReason: string;
}

/**
 * Marks a workspace as failed, which frees its slot and revokes its token, and tells
 * `onWorkspaceFailed`. Its volume stays, for a retry. Returns false, and does nothing, if its state
 * or version has changed. An error of `onWorkspaceFailed` is only logged.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function markWorkspaceFailed(
  {database, onWorkspaceFailed}: FailureDependencies,
  {workspace: {id, version}, expectedState, failureReason}: WorkspaceFailure,
): Promise<boolean> {
  const reason = toSingleLine(failureReason);
  const failed = await database.run(client =>
    client.transaction(async tx => {
      const count = await tx.orm.public.Workspace.where({
        id,
        version,
        state: expectedState,
      }).updateAndCount({
        ...STOPPED_AGENT,
        state: 'failed',
        failureReason: reason,
        version: version + 1,
      });
      return count > 0
        ? tx.orm.public.Workspace.where({id}).select('name').include('project').first()
        : null;
    }),
  );
  if (!failed) {
    return false;
  }

  try {
    await onWorkspaceFailed({
      workspaceId: id,
      workspaceName: failed.name,
      projectName: failed.project.name,
      failureReason: reason,
      occurredAt: new Date(),
    });
  } catch (error) {
    log.error('Workspace failure not announced', {workspaceId: id, error});
  }
  return true;
}

/** Logs the failure of a workspace. */
export function logWorkspaceFailure({
  workspaceId,
  workspaceName,
  projectName,
  failureReason,
}: WorkspaceFailedEvent): void {
  log.error('Workspace failed', {workspaceId, workspaceName, projectName, failureReason});
}

/** Returns a reason that fits a line of a terminal, which control characters could command. */
function toSingleLine(reason: string): string {
  return reason
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_REASON_LENGTH);
}
