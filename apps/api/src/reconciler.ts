import type {WorkspaceState} from '@sofa/contract';
import type {Database} from './database.ts';
import type {
  ClusterContainerStatus,
  ClusterPod,
  ClusterPvc,
  DeleteResourceOptions,
  WorkspaceCluster,
} from './k8s.ts';
import {log} from './log.ts';
import {markWorkspaceFailed, type OnWorkspaceFailed} from './workspace-failure.ts';
import {
  keepsPod,
  keepsVolume,
  listWorkspaceVersions,
  type WorkspaceSnapshot,
} from './workspace-store.ts';

/** The advisory lock of a pass, so that two APIs never run one at the same time. */
const RECONCILE_LOCK_KEY = 63;

/** The time a `running` workspace can seem to lack a pod, as it changed after the pods were listed. */
const RUNNING_GRACE_MS = 5_000;
/** The time a start can take to create a pod: more than its job needs to survive a crash. */
const POD_CREATION_TIMEOUT_MS = 180_000;
/** The time a pod can take to become ready. */
const READY_TIMEOUT_MS = 300_000;
/** The age from which a resource without a workspace is deleted. */
const UNKNOWN_RESOURCE_GRACE_MS = 60_000;
/** The time a deletion can take. The next pass repeats one that failed. */
const DELETE_TIMEOUT_MS = 2_000;

/** The changes of version between the start that creates a pod and each state that keeps it. */
const VERSIONS_SINCE_START = new Map<WorkspaceState, number>([
  ['starting', 0],
  ['running', 1],
  ['sleeping', 2],
]);

/**
 * The reasons for which a container cannot start without a change to its project. `ErrImagePull` is
 * not one: Kubernetes tries again, then says `ImagePullBackOff`.
 */
const START_FAILURES = new Set([
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
]);

type StateWithFailures = 'starting' | 'running';

interface ReconcilerOptions {
  database: Database;
  cluster: WorkspaceCluster;
  /** Called for each workspace that a pass finds failed. */
  onWorkspaceFailed: OnWorkspaceFailed;
  /** Called after a pass that freed slots. */
  onSlotsFreed: () => Promise<void>;
  /** The time between the end of a pass and the next one. */
  intervalMs: number;
}

/**
 * Compares the workspaces with their pods and volumes in the cluster, now and then. Fails the
 * workspaces whose pod crashed, disappeared or is not ready in time, and deletes the pods and volumes
 * that no workspace needs.
 */
export class Reconciler {
  private readonly options: ReconcilerOptions;
  private isStopped = false;
  private timer?: NodeJS.Timeout;
  private currentPass = Promise.resolve();

  constructor(options: ReconcilerOptions) {
    this.options = options;
  }

  /** Starts a first pass, and repeats it until `stop` is called, even if that was before. */
  start(): void {
    if (this.isStopped) {
      return;
    }
    this.currentPass = this.reconcileOnce()
      .catch((error: Error) => {
        log.error('Could not compare the workspaces with the cluster', {error});
      })
      .then(() => {
        if (!this.isStopped) {
          this.timer = setTimeout(() => {
            this.start();
          }, this.options.intervalMs);
        }
      });
  }

  /** Waits for the current pass, which skips the changes it has not begun. */
  async stop(): Promise<void> {
    this.isStopped = true;
    clearTimeout(this.timer);
    await this.currentPass;
  }

  /**
   * Runs one pass, unless another API runs one. Rejects without any change if Kubernetes cannot list
   * all the pods and volumes.
   */
  async reconcileOnce(): Promise<void> {
    await this.options.database.tryWithAdvisoryLock(RECONCILE_LOCK_KEY, () => this.reconcile());
  }

  private async reconcile(): Promise<void> {
    const {database, cluster, onSlotsFreed} = this.options;

    // In this order: a workspace is stored before its pod and volume are created, so those that are
    // listed without one are orphans
    const listedAt = Date.now();
    const [pods, pvcs] = await Promise.all([cluster.listPods(), cluster.listPvcs()]);
    const workspaces = new Map(
      (await listWorkspaceVersions(database)).map(workspace => [workspace.id, workspace]),
    );
    const isUnknownAndRecent = ({workspaceId, createdAt}: ClusterPvc) =>
      !workspaces.has(workspaceId) && listedAt - createdAt.getTime() < UNKNOWN_RESOURCE_GRACE_MS;

    const hasFailures = await this.failWorkspaces(workspaces, pods, listedAt);

    await this.deleteOrphans(
      pods.filter(
        pod => !isPodOf(workspaces.get(pod.workspaceId), pod) && !isUnknownAndRecent(pod),
      ),
      (name, options) => cluster.deletePod(name, options),
    );
    await this.deleteOrphans(
      pvcs.filter(
        pvc => !keepsVolume(workspaces.get(pvc.workspaceId)?.state) && !isUnknownAndRecent(pvc),
      ),
      (name, options) => cluster.deletePvc(name, options),
    );

    if (hasFailures) {
      await onSlotsFreed();
    }
  }

  /** Fails the workspaces that lost their pod, and deletes what is left of it. Returns whether any did. */
  private async failWorkspaces(
    workspaces: Map<string, WorkspaceSnapshot>,
    pods: ClusterPod[],
    listedAt: number,
  ): Promise<boolean> {
    const podsByWorkspace = new Map(pods.map(pod => [pod.workspaceId, pod]));
    let hasFailures = false;

    for (const workspace of workspaces.values()) {
      const {state} = workspace;
      if (this.isStopped) {
        break;
      }
      if (state !== 'starting' && state !== 'running') {
        continue;
      }

      const namesake = podsByWorkspace.get(workspace.id);
      const pod = namesake && isPodOf(workspace, namesake) ? namesake : null;
      const failureReason = pod
        ? findPodFailure(pod, state, listedAt)
        : findMissingPodFailure(state, listedAt - workspace.updatedAt.getTime());
      if (failureReason === null) {
        continue;
      }

      const isFailed = await markWorkspaceFailed(this.options, {
        workspace,
        expectedState: state,
        failureReason,
      });
      hasFailures ||= isFailed;
      if (isFailed && pod) {
        await this.deleteResource(pod, (name, options) =>
          this.options.cluster.deletePod(name, options),
        );
      }
    }
    return hasFailures;
  }

  private async deleteOrphans(resources: ClusterPvc[], deleteByName: DeleteByName): Promise<void> {
    for (const resource of resources) {
      if (this.isStopped) {
        return;
      }
      if (resource.deletionTimestamp === null) {
        log.info('Deleting an orphan', {name: resource.name, uid: resource.uid});
        await this.deleteResource(resource, deleteByName);
      }
    }
  }

  /** Deletes this very resource, never one that replaced it. Only logs a failure. */
  private async deleteResource({name, uid}: ClusterPvc, deleteByName: DeleteByName): Promise<void> {
    try {
      await deleteByName(name, {uid, timeoutMs: DELETE_TIMEOUT_MS});
    } catch (error) {
      log.warn('Resource not deleted yet', {name, uid, error});
    }
  }
}

type DeleteByName = (name: string, options: DeleteResourceOptions) => Promise<void>;

/**
 * Returns whether a pod is the one a workspace needs now. One of an earlier start is not, even if the
 * workspace has another pod to come. One that does not say its start is.
 */
function isPodOf(workspace: WorkspaceSnapshot | undefined, {startVersion}: ClusterPod): boolean {
  if (!workspace || !keepsPod(workspace.state)) {
    return false;
  }
  const versionsSinceStart = VERSIONS_SINCE_START.get(workspace.state) ?? 0;
  return startVersion === null || startVersion === workspace.version - versionsSinceStart;
}

/** Returns why a workspace without a pod failed, or null if its pod can still appear. */
function findMissingPodFailure(state: StateWithFailures, unchangedMs: number): string | null {
  if (state === 'running') {
    return unchangedMs > RUNNING_GRACE_MS ? 'Pod disappeared' : null;
  }
  return unchangedMs > POD_CREATION_TIMEOUT_MS ? 'Workspace pod was not created' : null;
}

/** Returns why a workspace with this pod failed, or null if it runs or can still become ready. */
function findPodFailure(
  pod: ClusterPod,
  state: StateWithFailures,
  listedAt: number,
): string | null {
  const isLate =
    state === 'starting' &&
    pod.deletionTimestamp === null &&
    listedAt - pod.createdAt.getTime() > READY_TIMEOUT_MS;
  return (
    classifyPodFailure(pod, state) ??
    (isLate ? 'Workspace did not become ready within 5 minutes' : null)
  );
}

/**
 * Returns why the pod of a workspace in this state failed, or null if it has not. A service can
 * crash without failing the workspace, as Kubernetes restarts it, unless it ran out of the memory
 * that it shares with the others.
 */
export function classifyPodFailure(pod: ClusterPod, state: StateWithFailures): string | null {
  // A start stopped it, and creates another one once it is gone
  if (state === 'starting' && pod.deletionTimestamp !== null) {
    return null;
  }

  const containers = [...pod.initContainers, ...pod.containers];
  const init = pod.initContainers.find(({name}) => name === 'init-workspace');
  const main = pod.containers.find(({name}) => name === 'workspace');

  const outOfMemory = containers.find(
    ({terminatedReason, lastTerminatedReason}) =>
      terminatedReason === 'OOMKilled' || lastTerminatedReason === 'OOMKilled',
  );
  if (outOfMemory) {
    return `Out of memory (container: ${outOfMemory.name})`;
  }

  if (pod.phase === 'Failed') {
    const failure =
      pod.reason === 'Evicted' ? 'Pod evicted' : `Pod failed (${pod.reason ?? 'Failed'})`;
    return pod.message ? `${failure}: ${pod.message}` : failure;
  }
  if (pod.phase === 'Succeeded') {
    return 'Pod exited unexpectedly';
  }
  if (pod.deletionTimestamp !== null) {
    return 'Pod was deleted';
  }

  const crashing = [init, main].find(container => container?.waitingReason === 'CrashLoopBackOff');
  if (crashing) {
    return `Container ${crashing.name} crashed repeatedly (CrashLoopBackOff)`;
  }
  const blocked = containers.find(({waitingReason}) => START_FAILURES.has(waitingReason ?? ''));
  if (state === 'starting' && blocked) {
    return `Container ${blocked.name} failed to start (${blocked.waitingReason})`;
  }

  // An exit code of 0 is the success of the init container
  const initExitCode = init && (init.terminatedExitCode || init.lastTerminatedExitCode);
  if (initExitCode) {
    return `Container init-workspace failed (exit code ${initExitCode})`;
  }
  if (main && hasExited(main)) {
    const reason = main.terminatedReason ?? main.lastTerminatedReason ?? 'unknown';
    const exitCode = main.terminatedExitCode ?? main.lastTerminatedExitCode ?? 'unknown';
    return `Workspace container exited (${reason}, exit code ${exitCode})`;
  }
  return null;
}

/** Returns whether a container has stopped, even if Kubernetes restarted it since. */
function hasExited(container: ClusterContainerStatus): boolean {
  return (
    container.restartCount > 0 ||
    container.terminatedExitCode !== null ||
    container.lastTerminatedExitCode !== null ||
    container.terminatedReason !== null ||
    container.lastTerminatedReason !== null
  );
}
