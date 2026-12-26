import {randomUUID} from 'node:crypto';
import type {PodCommand, PodCommandResult, WorkspaceSyncResponse} from '@sofa/contract';
import {WorkspaceUnreachableError} from './workspace-manager.ts';
import {WorkspaceRefusalError} from './workspace-store.ts';

/** An error thrown when a pod takes a sync, but does not say in time how it went. */
export class WorkspaceSyncTimeoutError extends Error {
  override readonly name = 'WorkspaceSyncTimeoutError';
}

/** An error thrown when a pod could not apply the dotfiles. */
export class WorkspaceSyncFailedError extends Error {
  override readonly name = 'WorkspaceSyncFailedError';
}

interface SyncTimeouts {
  /** The time a pod that does not wait for commands has to ask for one. */
  connectMs?: number;
  /** The time a sync can take: more than the 25 seconds a pod gives itself, less than the CLI waits. */
  resultMs?: number;
  /** The time a pod's request for a command stays open. */
  holdMs?: number;
}

interface PendingSync {
  workspaceName: string;
  command: PodCommand;
  outcome: PromiseWithResolvers<WorkspaceSyncResponse>;
  connectTimer: NodeJS.Timeout;
  resultTimer: NodeJS.Timeout;
}

/**
 * The meeting point of the CLI, which asks for syncs, and of the pods, which wait for them with a long
 * request. Only keeps them in memory: a sync that the API's end interrupts can be asked for again.
 */
export class WorkspaceSyncCoordinator {
  private readonly timeouts: Required<SyncTimeouts>;
  /** The syncs without a result, by workspace. */
  private readonly pending = new Map<string, PendingSync>();
  /** The functions that answer the pod that waits for a command, by workspace. */
  private readonly waiters = new Map<string, (command: PodCommand | null) => void>();
  private hasClosed = false;

  constructor({connectMs = 3_000, resultMs = 30_000, holdMs = 25_000}: SyncTimeouts = {}) {
    this.timeouts = {connectMs, resultMs, holdMs};
  }

  /** Whether `close` was called, after which pods should connect to another API. */
  get isClosed(): boolean {
    return this.hasClosed;
  }

  /**
   * Makes a workspace's pod apply the latest dotfiles, and returns how it went. Joins the sync that
   * already runs, if there is one.
   *
   * @throws {WorkspaceUnreachableError} If the pod does not ask for commands, or the API stops.
   * @throws {WorkspaceSyncTimeoutError}
   * @throws {WorkspaceSyncFailedError}
   * @throws {WorkspaceRefusalError} If the workspace stops meanwhile.
   */
  async requestSync(workspaceId: string, workspaceName: string): Promise<WorkspaceSyncResponse> {
    if (this.hasClosed) {
      throw new WorkspaceUnreachableError('Sofa is restarting. Try again');
    }
    const running = this.pending.get(workspaceId);
    if (running) {
      return running.outcome.promise;
    }

    const {connectMs, resultMs} = this.timeouts;
    const sync: PendingSync = {
      workspaceName,
      command: {id: randomUUID(), type: 'sync'},
      outcome: Promise.withResolvers(),
      connectTimer: setTimeout(() => {
        this.fail(
          workspaceId,
          new WorkspaceUnreachableError(`Workspace ${workspaceName} does not answer now`),
        );
      }, connectMs),
      resultTimer: setTimeout(() => {
        this.fail(
          workspaceId,
          new WorkspaceSyncTimeoutError(`Workspace ${workspaceName} did not sync in time`),
        );
      }, resultMs),
    };
    this.pending.set(workspaceId, sync);
    const answerPod = this.waiters.get(workspaceId);
    if (answerPod) {
      clearTimeout(sync.connectTimer);
      answerPod(sync.command);
    }
    return sync.outcome.promise;
  }

  /**
   * Returns the next command for a workspace's pod, or null if there is none for a while, the pod
   * disconnects, which aborts `signal`, or asks again. A command without a result is returned again:
   * a pod runs one at a time, so one that asks did not get it or could not send its result.
   */
  async nextCommand(workspaceId: string, signal: AbortSignal): Promise<PodCommand | null> {
    this.waiters.get(workspaceId)?.(null);
    if (this.hasClosed || signal.aborted) {
      return null;
    }
    const sync = this.pending.get(workspaceId);
    if (sync) {
      clearTimeout(sync.connectTimer);
      return sync.command;
    }

    const {promise, resolve} = Promise.withResolvers<PodCommand | null>();
    const leave = () => {
      resolve(null);
    };
    const holdTimer = setTimeout(leave, this.timeouts.holdMs);
    signal.addEventListener('abort', leave);
    this.waiters.set(workspaceId, resolve);
    try {
      return await promise;
    } finally {
      clearTimeout(holdTimer);
      signal.removeEventListener('abort', leave);
      // A newer request may have taken its place
      if (this.waiters.get(workspaceId) === resolve) {
        this.waiters.delete(workspaceId);
      }
    }
  }

  /** Ends a sync with its pod's result. Returns false if this workspace has no such command. */
  settle(workspaceId: string, commandId: string, result: PodCommandResult): boolean {
    const sync = this.pending.get(workspaceId);
    if (sync?.command.id !== commandId) {
      return false;
    }
    const {workspaceName: name} = sync;
    if (result.ok) {
      const {chezmoi, tmux, tmuxError, piTabs} = result;
      this.take(workspaceId)?.resolve({workspaceId, name, chezmoi, tmux, tmuxError, piTabs});
    } else {
      const reason = result.error.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();
      this.fail(
        workspaceId,
        new WorkspaceSyncFailedError(`Workspace ${name} could not sync: ${reason}`),
      );
    }
    return true;
  }

  /** Ends the sync and the wait of a workspace whose pod may no longer ask for commands. */
  revokeWorkspace(workspaceId: string): void {
    this.waiters.get(workspaceId)?.(null);
    const sync = this.pending.get(workspaceId);
    if (sync) {
      this.fail(
        workspaceId,
        new WorkspaceRefusalError(
          'WORKSPACE_NOT_RUNNING',
          `Workspace ${sync.workspaceName} stopped`,
        ),
      );
    }
  }

  /** Ends all syncs and waits, and refuses new ones for good, so that the API's servers can close. */
  close(): void {
    this.hasClosed = true;
    for (const answerPod of this.waiters.values()) {
      answerPod(null);
    }
    for (const workspaceId of this.pending.keys()) {
      this.fail(workspaceId, new WorkspaceUnreachableError('Sofa is restarting. Try again'));
    }
  }

  private fail(workspaceId: string, error: Error): void {
    this.take(workspaceId)?.reject(error);
  }

  /** Forgets the sync of a workspace, and returns what tells its callers how it ended. */
  private take(workspaceId: string): PendingSync['outcome'] | undefined {
    const sync = this.pending.get(workspaceId);
    if (sync) {
      this.pending.delete(workspaceId);
      clearTimeout(sync.connectTimer);
      clearTimeout(sync.resultTimer);
    }
    return sync?.outcome;
  }
}
