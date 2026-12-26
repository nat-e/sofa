import {ADVISORY_LOCKS, type Database} from './database.ts';
import type {
  ClusterContainerStatus,
  ClusterPod,
  ClusterResource,
  DeleteResourceOptions,
  WorkspaceCluster,
} from './k8s.ts';
import {log} from './log.ts';
import {INIT_CONTAINER_NAME, WORKSPACE_CONTAINER_NAME} from './workspace-manifests.ts';
import {
  completeSleepingWorkspace,
  type FailableWorkspace,
  isIdle,
  isPodOfWorkspace,
  keepsVolume,
  listWorkspaceVersions,
  markWorkspaceFailed,
  type OnWorkspaceFailed,
  sleepIfIdle,
  type WorkspaceSnapshot,
} from './workspace-store.ts';

/** The time a `running` workspace can seem to lack a pod, as it changed after the pods were listed. */
const RUNNING_GRACE_MS = 5_000;
/** The time a start can take to create a pod: more than its job needs to survive a crash. */
const POD_CREATION_TIMEOUT_MS = 180_000;
/** The time a pod can take to become ready, or to stop before a start replaces it. */
const READY_TIMEOUT_MS = 300_000;
/** The age from which a resource without a workspace is deleted. */
const UNKNOWN_RESOURCE_GRACE_MS = 60_000;
/** The longest time between two passes while a workspace is `sleeping`. */
const SLEEP_POLL_INTERVAL_MS = 3_000;
/** The time a `sleeping` workspace must not have changed for the lack of a pod to end its sleep. */
const SLEEPING_GRACE_MS = 2_000;
/** The time a deletion can take. The next pass repeats one that failed. */
const DELETE_TIMEOUT_MS = 2_000;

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

type FailableState = FailableWorkspace['state'];

interface ReconcilerOptions {
  database: Database;
  cluster: WorkspaceCluster;
  /** The listener for each workspace that a pass finds failed. */
  onWorkspaceFailed: OnWorkspaceFailed;
  /** The callback invoked when the token of a workspace that falls asleep stops working. */
  onWorkspaceRevoked: (workspaceId: string) => void;
  /** The listener for each pass that freed slots, or that queued a workspace. */
  onSlotsFreed: () => Promise<void>;
  /** The time between the end of a pass and the next one, unless a workspace is `sleeping`. */
  intervalMs: number;
  /** The time without work or key presses after which a workspace falls asleep. */
  idleSleepMs: number;
}

/**
 * A loop that compares the workspaces with their pods and volumes in the cluster. It fails the
 * workspaces whose pod crashed, disappeared or is not ready in time, puts idle ones to sleep, ends
 * their sleep once their pod is gone, and deletes the pods and volumes that no workspace needs.
 */
export class Reconciler {
  private readonly options: ReconcilerOptions;
  private isStarted = false;
  private isStopped = false;
  /** The timer of the next pass, or undefined while one runs. */
  private timer?: NodeJS.Timeout;
  /** Whether the next pass must come soon, for a workspace that is `sleeping`. */
  private fastPollRequested = false;
  private currentPass = Promise.resolve();

  constructor(options: ReconcilerOptions) {
    this.options = options;
  }

  /**
   * Starts a first pass, and repeats it until `stop` is called. Does nothing if either was called
   * before.
   */
  start(): void {
    if (this.isStarted || this.isStopped) {
      return;
    }
    this.isStarted = true;
    this.runPass();
  }

  /** Makes the next pass come soon, as a workspace is now `sleeping`, or must wake after that. */
  onSleepActivity(): void {
    const isAlreadySoon = this.fastPollRequested;
    this.fastPollRequested = true;
    // Without a timer, the pass that runs plans the next one when it ends
    if (this.timer && !isAlreadySoon) {
      clearTimeout(this.timer);
      this.planPass();
    }
  }

  /** Runs a pass in the background, then plans the next one. */
  private runPass(): void {
    this.timer = undefined;
    this.currentPass = this.reconcileOnce()
      .catch((error: Error) => {
        log.error('Could not compare the workspaces with the cluster', {error});
      })
      .then(() => {
        this.planPass();
      });
  }

  private planPass(): void {
    if (this.isStopped) {
      return;
    }
    const {intervalMs} = this.options;
    this.timer = setTimeout(
      () => {
        this.runPass();
      },
      this.fastPollRequested ? Math.min(SLEEP_POLL_INTERVAL_MS, intervalMs) : intervalMs,
    );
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
    const wasRequested = this.fastPollRequested;
    // First, so that a request during the pass, which may miss its reason, counts for the next one
    this.fastPollRequested = false;
    let hasRun = false;
    try {
      hasRun = await this.options.database.tryWithAdvisoryLock(ADVISORY_LOCKS.reconcile, () =>
        this.reconcile(),
      );
    } finally {
      if (wasRequested && !hasRun) {
        this.fastPollRequested = true;
      }
    }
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
    const isUnknownAndRecent = ({workspaceId, createdAt}: ClusterResource) =>
      !workspaces.has(workspaceId) && listedAt - createdAt.getTime() < UNKNOWN_RESOURCE_GRACE_MS;

    const hasFreedSlots = await this.updateWorkspaces(workspaces, pods, listedAt);

    await this.deleteOrphans(
      pods.filter(
        pod =>
          !isPodOfWorkspace(workspaces.get(pod.workspaceId), pod.startVersion) &&
          !isUnknownAndRecent(pod),
      ),
      (name, options) => cluster.deletePod(name, options),
    );
    await this.deleteOrphans(
      pvcs.filter(
        pvc => !keepsVolume(workspaces.get(pvc.workspaceId)?.state) && !isUnknownAndRecent(pvc),
      ),
      (name, options) => cluster.deletePvc(name, options),
    );

    if (hasFreedSlots) {
      await onSlotsFreed();
    }
  }

  /**
   * Brings the state of each workspace that should have a pod in line with that pod. Returns whether
   * any freed its slot.
   */
  private async updateWorkspaces(
    workspaces: Map<string, WorkspaceSnapshot>,
    pods: ClusterPod[],
    listedAt: number,
  ): Promise<boolean> {
    const podsByWorkspace = new Map(pods.map(pod => [pod.workspaceId, pod]));
    let hasFreedSlots = false;

    for (const workspace of workspaces.values()) {
      if (this.isStopped) {
        break;
      }
      const {state} = workspace;
      const pod = podsByWorkspace.get(workspace.id) ?? null;
      let hasFreedSlot = false;
      if (state === 'sleeping') {
        hasFreedSlot = await this.continueSleep(workspace, pod, listedAt);
      } else if (state === 'starting' || state === 'running') {
        hasFreedSlot = await this.checkHealth({...workspace, state}, pod, listedAt);
      }
      hasFreedSlots ||= hasFreedSlot;
    }
    return hasFreedSlots;
  }

  /**
   * Fails a workspace that lost its pod, and deletes what is left of it, or puts the workspace to
   * sleep if it is healthy but idle. Returns whether it failed.
   */
  private async checkHealth(
    workspace: WorkspaceSnapshot & FailableWorkspace,
    namesake: ClusterPod | null,
    listedAt: number,
  ): Promise<boolean> {
    const {database, onWorkspaceFailed, onWorkspaceRevoked, idleSleepMs} = this.options;
    const {id, version, state} = workspace;
    const pod = namesake && isPodOfWorkspace(workspace, namesake.startVersion) ? namesake : null;
    const failureReason = pod
      ? findPodFailure(pod, state, listedAt)
      : findMissingPodFailure(state, listedAt - workspace.updatedAt.getTime());

    if (failureReason !== null) {
      const isFailed = await markWorkspaceFailed(
        database,
        {id, version, state},
        failureReason,
        onWorkspaceFailed,
      );
      if (isFailed && pod) {
        await this.deletePod(pod);
      }
      return isFailed;
    }

    const idleCutoff = new Date(listedAt - idleSleepMs);
    if (pod && isIdle(workspace, idleCutoff) && (await sleepIfIdle(database, id, idleCutoff))) {
      log.info('Idle workspace falls asleep', {workspaceId: id});
      this.fastPollRequested = true;
      onWorkspaceRevoked(id);
      await this.deletePod(pod);
    }
    return false;
  }

  /**
   * Ends the sleep of a `sleeping` workspace if its pod is gone, or else makes sure that the pod
   * stops. Returns whether the sleep ended.
   */
  private async continueSleep(
    workspace: WorkspaceSnapshot,
    pod: ClusterPod | null,
    listedAt: number,
  ): Promise<boolean> {
    const isGone = !pod && listedAt - workspace.updatedAt.getTime() > SLEEPING_GRACE_MS;
    if (isGone && (await completeSleepingWorkspace(this.options.database, workspace))) {
      return true;
    }
    this.fastPollRequested = true;
    // One of an earlier start is an orphan, which this pass deletes later
    if (pod?.deletionTimestamp === null && isPodOfWorkspace(workspace, pod.startVersion)) {
      await this.deletePod(pod);
    }
    return false;
  }

  private async deletePod(pod: ClusterPod): Promise<void> {
    await this.deleteResource(pod, (name, options) =>
      this.options.cluster.deletePod(name, options),
    );
  }

  private async deleteOrphans(
    resources: ClusterResource[],
    deleteByName: DeleteByName,
  ): Promise<void> {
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
  private async deleteResource(
    {name, uid}: ClusterResource,
    deleteByName: DeleteByName,
  ): Promise<void> {
    try {
      await deleteByName(name, {uid, timeoutMs: DELETE_TIMEOUT_MS});
    } catch (error) {
      log.warn('Resource not deleted yet', {name, uid, error});
    }
  }
}

type DeleteByName = (name: string, options: DeleteResourceOptions) => Promise<void>;

/** Returns why a workspace without a pod failed, or null if its pod can still appear. */
function findMissingPodFailure(state: FailableState, unchangedMs: number): string | null {
  if (state === 'running') {
    return unchangedMs > RUNNING_GRACE_MS ? 'Pod disappeared' : null;
  }
  return unchangedMs > POD_CREATION_TIMEOUT_MS ? 'Workspace pod was not created' : null;
}

/** Returns why a workspace with this pod failed, or null if it runs or can still become ready. */
function findPodFailure(pod: ClusterPod, state: FailableState, listedAt: number): string | null {
  // A start waits for an old pod to stop, however long that one ran
  const waitingSince = pod.deletionTimestamp ?? pod.createdAt;
  const isLate = state === 'starting' && listedAt - waitingSince.getTime() > READY_TIMEOUT_MS;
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
export function classifyPodFailure(pod: ClusterPod, state: FailableState): string | null {
  // A start stopped it, and creates another one once it is gone
  if (state === 'starting' && pod.deletionTimestamp !== null) {
    return null;
  }

  const containers = [...pod.initContainers, ...pod.containers];
  const init = pod.initContainers.find(({name}) => name === INIT_CONTAINER_NAME);
  const main = pod.containers.find(({name}) => name === WORKSPACE_CONTAINER_NAME);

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
    return `Container ${INIT_CONTAINER_NAME} failed (exit code ${initExitCode})`;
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
