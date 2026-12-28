import {randomUUID} from 'node:crypto';
import type {PodCommand, PodCommandResult} from '@sofa/contract';
import {WorkspaceRefusalError} from './refusal.ts';
import {WorkspaceUnreachableError} from './workspace-manager.ts';

interface CommandTimeouts {
  /** The time a pod has to send the source of a build, once it is asked for. */
  sourceMs?: number;
  /** The time a pod's request for a command stays open. */
  holdMs?: number;
}

/** A command without a result. */
interface PendingCommand {
  workspaceName: string;
  command: PodCommand;
  outcome: PromiseWithResolvers<PodCommandResult>;
  resultTimer: NodeJS.Timeout;
}

/**
 * The meeting point of those who ask the pods for something, and of the pods, which wait for commands with
 * a long request. A pod runs one command after the other. Only keeps them in memory: one that the API's
 * end interrupts can be asked for again.
 */
export class PodCommandCoordinator {
  private readonly timeouts: Required<CommandTimeouts>;
  /** The commands without a result, by workspace, in order. The pod gets the first one. */
  private readonly pending = new Map<string, PendingCommand[]>();
  /** The functions that answer the pod that waits for a command, by workspace. */
  private readonly waiters = new Map<string, (command: PodCommand | null) => void>();
  private hasClosed = false;

  constructor({sourceMs = 120_000, holdMs = 25_000}: CommandTimeouts = {}) {
    this.timeouts = {sourceMs, holdMs};
  }

  /** Whether `close` was called, after which pods should connect to another API. */
  get isClosed(): boolean {
    return this.hasClosed;
  }

  /**
   * Makes a workspace's pod send the files of a repo for a build, and waits until it has.
   *
   * @throws {Error} If it does not. The message is for the agent.
   */
  async requestSource(
    workspaceId: string,
    workspaceName: string,
    source: {buildId: string; repo: string},
  ): Promise<void> {
    if (this.hasClosed) {
      throw new WorkspaceUnreachableError('Sofa is restarting. Try again');
    }
    const command: PodCommand = {id: randomUUID(), type: 'send-source', ...source};
    const queue = this.pending.get(workspaceId) ?? [];
    const pending: PendingCommand = {
      workspaceName,
      command,
      outcome: Promise.withResolvers(),
      resultTimer: setTimeout(() => {
        const error = new Error('The workspace did not send its files in time');
        this.fail(workspaceId, pending, error);
      }, this.timeouts.sourceMs),
    };
    this.pending.set(workspaceId, [...queue, pending]);
    // A pod that waits has done all the others
    this.waiters.get(workspaceId)?.(command);

    const result = await pending.outcome.promise;
    if (!result.ok) {
      throw new Error(result.error);
    }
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
    const [next] = this.pending.get(workspaceId) ?? [];
    if (next) {
      return next.command;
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

  /** Ends a command with its pod's result. Returns false if this workspace has no such command. */
  settle(workspaceId: string, commandId: string, result: PodCommandResult): boolean {
    const pending = this.pending.get(workspaceId)?.find(({command}) => command.id === commandId);
    if (!pending) {
      return false;
    }
    this.forget(workspaceId, pending);
    pending.outcome.resolve(result);
    return true;
  }

  /** Ends the commands and the wait of a workspace whose pod may no longer ask for any. */
  revokeWorkspace(workspaceId: string): void {
    this.waiters.get(workspaceId)?.(null);
    for (const pending of this.pending.get(workspaceId) ?? []) {
      this.fail(
        workspaceId,
        pending,
        new WorkspaceRefusalError(
          'WORKSPACE_NOT_RUNNING',
          `Workspace ${pending.workspaceName} stopped`,
        ),
      );
    }
  }

  /** Ends all commands and waits, and refuses new ones for good, so that the API's servers can close. */
  close(): void {
    this.hasClosed = true;
    for (const answerPod of this.waiters.values()) {
      answerPod(null);
    }
    for (const [workspaceId, queue] of this.pending) {
      for (const pending of queue) {
        this.fail(
          workspaceId,
          pending,
          new WorkspaceUnreachableError('Sofa is restarting. Try again'),
        );
      }
    }
  }

  private fail(workspaceId: string, pending: PendingCommand, error: Error): void {
    this.forget(workspaceId, pending);
    pending.outcome.reject(error);
  }

  private forget(workspaceId: string, pending: PendingCommand): void {
    clearTimeout(pending.resultTimer);
    const others = (this.pending.get(workspaceId) ?? []).filter(other => other !== pending);
    if (others.length > 0) {
      this.pending.set(workspaceId, others);
    } else {
      this.pending.delete(workspaceId);
    }
  }
}
