import {type AutonomousKind, isAutonomousKind, type WorkspaceKind} from '@sofa/contract';
import {ADVISORY_LOCKS, type Database} from './database.ts';
import {pruneExpiredCooldowns} from './event-cooldown-store.ts';
import {pruneReceivedEvents} from './event-store.ts';
import {
  type ClusterContainerStatus,
  type ClusterPod,
  type ClusterPreparePod,
  type ClusterPreparePvc,
  type ClusterPvc,
  type ClusterResource,
  cannotStart,
  type DeleteResourceOptions,
  ranOutOfMemory,
  type WorkspaceCluster,
} from './k8s.ts';
import {log} from './log.ts';
import {judgePrepare} from './prepare-outcome.ts';
import {
  completePrepare,
  failPrepare,
  listPrepares,
  type OnPrepareFailed,
  type ProjectPrepares,
} from './prepare-store.ts';
import {
  INIT_CONTAINER_NAME,
  prepareResourceName,
  WORKSPACE_CONTAINER_NAME,
} from './workspace-manifests.ts';
import {
  archiveFailedJob,
  completeSleepingWorkspace,
  type FailableWorkspace,
  type FailureListeners,
  isIdle,
  isPodOfWorkspace,
  keepsVolume,
  listWorkspaceVersions,
  markWorkspaceFailed,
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
/** The time that the copies of all prepares stay after a new one has replaced another. */
const REPLACED_COPY_GRACE_MS = 60_000;
/** The longest time between two passes while a workspace is `sleeping`. */
const SLEEP_POLL_INTERVAL_MS = 3_000;
/** The time a `sleeping` workspace must not have changed for the lack of a pod to end its sleep. */
const SLEEPING_GRACE_MS = 2_000;
/** The time a deletion can take. The next pass repeats one that failed. */
const DELETE_TIMEOUT_MS = 2_000;

/** The time that the volume of a failed job or triage stays, for the user to find out why it failed. */
const FAILED_JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** The time that an event is remembered: longer than its sender repeats it. */
const RECEIVED_EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** The time between two deletions of old events and cooldowns. */
const PRUNE_INTERVAL_MS = 60 * 60_000;

type FailableState = FailableWorkspace['state'];

interface ReconcilerOptions extends FailureListeners {
  database: Database;
  cluster: WorkspaceCluster;
  /** The callback invoked when the token of a workspace that falls asleep stops working. */
  onWorkspaceRevoked: (workspaceId: string) => void;
  /** The callback invoked when the token of a prepare that ended stops working. */
  onPrepareRevoked: (runId: string) => void;
  /** The listener for each prepare that a pass finds failed. */
  onPrepareFailed: OnPrepareFailed;
  /** The listener for each pass that freed slots, or that queued a workspace. */
  onSlotsFreed: () => Promise<void>;
  /** The time between the end of a pass and the next one, unless a workspace is `sleeping`. */
  intervalMs: number;
  /** The time without work or key presses after which a workspace falls asleep. */
  idleSleepMs: number;
  /** The time that a scheduled job or a triage can take, from the creation of its pod. */
  jobTimeoutMs: number;
}

/**
 * A loop that compares the workspaces and prepares with their pods and volumes in the cluster. It
 * fails the workspaces whose pod crashed, disappeared or is not ready in time, puts idle ones to
 * sleep, and ends their sleep once their pod is gone. It ends each prepare, whose copy new workspaces
 * then clone if it succeeded. It archives failed jobs and triages after 7 days, and deletes the pods and
 * volumes that nothing needs. Each hour, it also forgets the events of more than 30 days ago, and the
 * cooldowns that have ended.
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
  /** The time of the last deletion of old events and cooldowns, in milliseconds since 1970. */
  private lastPrunedAt = 0;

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
    const [pods, pvcs, preparePods, preparePvcs] = await Promise.all([
      cluster.listPods(),
      cluster.listPvcs(),
      cluster.listPreparePods(),
      cluster.listPreparePvcs(),
    ]);
    const workspaces = new Map(
      (await listWorkspaceVersions(database)).map(workspace => [workspace.id, workspace]),
    );
    const isUnknownAndRecent = ({workspaceId, createdAt}: ClusterPod | ClusterPvc) =>
      !workspaces.has(workspaceId) && listedAt - createdAt.getTime() < UNKNOWN_RESOURCE_GRACE_MS;

    const hasStoppedWorkspaces = await this.updateWorkspaces(workspaces, pods, listedAt);
    const endedPrepares = await this.updatePrepares(preparePods, preparePvcs, listedAt);

    await this.deleteOrphans(
      pods.filter(
        pod =>
          !isPodOfWorkspace(workspaces.get(pod.workspaceId), pod.startVersion) &&
          !isUnknownAndRecent(pod),
      ),
      ({name}, options) => cluster.deletePod(name, options),
    );
    await this.deleteOrphans(
      pvcs.filter(
        pvc => !keepsVolume(workspaces.get(pvc.workspaceId)?.state) && !isUnknownAndRecent(pvc),
      ),
      ({name}, options) => cluster.deletePvc(name, options),
    );
    // This pass has asked for the deletion of what the ended ones leave
    const hasEnded = ({runId}: {runId: string}) =>
      endedPrepares.some(prepare => prepare.runId === runId);
    await this.deleteUnusedPrepares({
      preparePods: preparePods.filter(pod => !hasEnded(pod)),
      preparePvcs: preparePvcs.filter(pvc => !hasEnded(pvc)),
      usedClaims: new Set([...pods, ...preparePods].flatMap(({pvcClaimNames}) => pvcClaimNames)),
      replacedRunIds: endedPrepares.map(({replacedRunId}) => replacedRunId),
      listedAt,
    });

    if (hasStoppedWorkspaces || endedPrepares.length > 0) {
      await onSlotsFreed();
    }
    await this.prune(listedAt);
  }

  /**
   * Deletes the old events and the cooldowns that have ended, at most once an hour. The next pass tries
   * again after a failure.
   */
  private async prune(now: number): Promise<void> {
    if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) {
      return;
    }
    const cutoff = new Date(now - RECEIVED_EVENT_RETENTION_MS);
    try {
      await pruneReceivedEvents(this.options.database, cutoff);
      await pruneExpiredCooldowns(this.options.database, new Date(now));
      this.lastPrunedAt = now;
    } catch (error) {
      log.warn('Old events and cooldowns not deleted yet', {error});
    }
  }

  /**
   * Brings the state of each workspace that should have a pod in line with that pod, and archives the
   * jobs and triages that failed long ago, also in `workspaces`. Returns whether any freed its slot.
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
      } else if (isExpiredJob(workspace, listedAt)) {
        if (await archiveFailedJob(this.options.database, workspace)) {
          log.info('Failed job archived', {workspaceId: workspace.id, kind: workspace.kind});
          workspaces.set(workspace.id, {
            ...workspace,
            state: 'archived',
            version: workspace.version + 1,
          });
        }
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
    const {database, onWorkspaceRevoked, idleSleepMs, jobTimeoutMs} = this.options;
    const {id, version, state} = workspace;
    const pod = namesake && isPodOfWorkspace(workspace, namesake.startVersion) ? namesake : null;
    const failureReason = pod
      ? findPodFailure(pod, workspace, listedAt, jobTimeoutMs)
      : findMissingPodFailure(state, listedAt - workspace.updatedAt.getTime());

    if (failureReason !== null) {
      const isFailed = await markWorkspaceFailed(
        database,
        {id, version, state},
        failureReason,
        this.options,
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

  /**
   * Ends the prepares that succeeded or failed, and deletes what is no longer needed of them. Returns
   * those that it ended.
   */
  private async updatePrepares(
    pods: ClusterPreparePod[],
    pvcs: ClusterPreparePvc[],
    listedAt: number,
  ): Promise<EndedPrepare[]> {
    const {database, cluster, onPrepareFailed, onPrepareRevoked} = this.options;
    const endedPrepares: EndedPrepare[] = [];

    for (const {projectId, preparing} of await listPrepares(database)) {
      if (this.isStopped) {
        break;
      }
      if (!preparing) {
        continue;
      }
      const {runId, startedAt} = preparing;
      const run = {projectId, runId};
      const pod = pods.find(candidate => candidate.runId === runId) ?? null;
      const outcome = judgePrepare(pod, listedAt - startedAt.getTime());
      if (outcome.state === 'running') {
        continue;
      }

      const ended =
        outcome.state === 'succeeded'
          ? await completePrepare(database, run)
          : (await failPrepare(database, run, outcome.reason, onPrepareFailed)) && {
              replacedRunId: null,
            };
      // The project may have been edited meanwhile, which ends the prepare too
      if (!ended) {
        continue;
      }

      endedPrepares.push({runId, replacedRunId: ended.replacedRunId});
      onPrepareRevoked(runId);
      if (pod) {
        await this.deleteResource(pod, (_pod, options) => cluster.deletePreparePod(runId, options));
      }
      const pvc = pvcs.find(candidate => candidate.runId === runId);
      if (pvc && outcome.state === 'failed') {
        await this.deleteResource(pvc, (_pvc, options) => cluster.deletePreparePvc(runId, options));
      }
    }
    return endedPrepares;
  }

  /** Deletes the pods of prepares that ended, and the copies that nothing clones or uses anymore. */
  private async deleteUnusedPrepares({
    preparePods,
    preparePvcs,
    usedClaims,
    replacedRunIds,
    listedAt,
  }: PrepareResources): Promise<void> {
    const {database, cluster} = this.options;
    // Read again, for the copies that this pass replaced
    const prepares = await listPrepares(database);
    const isOld = ({createdAt}: ClusterResource) =>
      listedAt - createdAt.getTime() >= UNKNOWN_RESOURCE_GRACE_MS;

    const runningIds = new Set(prepares.map(({preparing}) => preparing?.runId));
    await this.deleteOrphans(
      preparePods.filter(pod => !runningIds.has(pod.runId) && isOld(pod)),
      ({runId}, options) => cluster.deletePreparePod(runId, options),
    );

    // A start may have read which copy to clone just before another one replaced it, and only then
    // create its pod
    if (prepares.some(project => wasReplacedSince(project, listedAt - REPLACED_COPY_GRACE_MS))) {
      return;
    }
    const neededRunIds = [
      ...prepares.flatMap(({preparedRunId, preparing}) => [preparedRunId, preparing?.runId]),
      ...replacedRunIds,
    ];
    const neededClaims = new Set([
      ...usedClaims,
      ...neededRunIds.flatMap(runId => (runId ? [prepareResourceName(runId)] : [])),
    ]);
    await this.deleteOrphans(
      preparePvcs.filter(pvc => !neededClaims.has(pvc.name) && isOld(pvc)),
      ({runId}, options) => cluster.deletePreparePvc(runId, options),
    );
  }

  private async deletePod(pod: ClusterPod): Promise<void> {
    await this.deleteResource(pod, ({name}, options) =>
      this.options.cluster.deletePod(name, options),
    );
  }

  private async deleteOrphans<Resource extends ClusterResource>(
    resources: Resource[],
    requestDeletion: RequestDeletion<Resource>,
  ): Promise<void> {
    for (const resource of resources) {
      if (this.isStopped) {
        return;
      }
      if (resource.deletionTimestamp === null) {
        log.info('Deleting an orphan', {name: resource.name, uid: resource.uid});
        await this.deleteResource(resource, requestDeletion);
      }
    }
  }

  /** Deletes this very resource, never one that replaced it. Only logs a failure. */
  private async deleteResource<Resource extends ClusterResource>(
    resource: Resource,
    requestDeletion: RequestDeletion<Resource>,
  ): Promise<void> {
    const {name, uid} = resource;
    try {
      await requestDeletion(resource, {uid, timeoutMs: DELETE_TIMEOUT_MS});
    } catch (error) {
      log.warn('Resource not deleted yet', {name, uid, error});
    }
  }
}

/** The method of the cluster that deletes a kind of resource. */
type RequestDeletion<Resource> = (
  resource: Resource,
  options: DeleteResourceOptions,
) => Promise<void>;

/** A prepare that a pass ended. */
interface EndedPrepare {
  runId: string;
  /** The prepare whose copy it replaced, or null if it failed or there was none. */
  replacedRunId: string | null;
}

/** The pods and copies of prepares, as a pass sees them. */
interface PrepareResources {
  preparePods: ClusterPreparePod[];
  preparePvcs: ClusterPreparePvc[];
  /** The names of the volume claims that any pod uses. */
  usedClaims: Set<string>;
  /** The prepares whose copies this pass replaced. */
  replacedRunIds: Array<string | null>;
  listedAt: number;
}

/** Returns whether a project got a new copy since `cutoff`, in milliseconds since 1970. */
function wasReplacedSince({preparedAt}: ProjectPrepares, cutoff: number): boolean {
  return preparedAt !== null && preparedAt.getTime() > cutoff;
}

/** Returns whether a workspace is a job or a triage that failed so long ago that its volume can go. */
function isExpiredJob({kind, state, endedAt}: WorkspaceSnapshot, listedAt: number): boolean {
  return (
    isAutonomousKind(kind) &&
    state === 'failed' &&
    endedAt !== null &&
    listedAt - endedAt.getTime() >= FAILED_JOB_RETENTION_MS
  );
}

/** Returns why a workspace without a pod failed, or null if its pod can still appear. */
function findMissingPodFailure(state: FailableState, unchangedMs: number): string | null {
  if (state === 'running') {
    return unchangedMs > RUNNING_GRACE_MS ? 'Pod disappeared' : null;
  }
  return unchangedMs > POD_CREATION_TIMEOUT_MS ? 'Workspace pod was not created' : null;
}

/** Returns why a workspace with this pod failed, or null if it runs or can still become ready. */
function findPodFailure(
  pod: ClusterPod,
  {kind, state}: {kind: WorkspaceKind; state: FailableState},
  listedAt: number,
  jobTimeoutMs: number,
): string | null {
  const timeoutReason = isAutonomousKind(kind)
    ? autonomousTimeoutMessage(kind, jobTimeoutMs)
    : null;
  // Kubernetes stops the pod at the same limit as this API, which may have been down meanwhile
  if (timeoutReason !== null && pod.phase === 'Failed' && pod.reason === 'DeadlineExceeded') {
    return timeoutReason;
  }
  const failure = classifyPodFailure(pod, state);
  if (failure !== null) {
    return failure;
  }

  if (state === 'starting') {
    // A start waits for an old pod to stop, however long that one ran
    const waitingSince = pod.deletionTimestamp ?? pod.createdAt;
    if (listedAt - waitingSince.getTime() <= READY_TIMEOUT_MS) {
      return null;
    }
    // Short, as the inbox cuts long reasons
    return pod.unschedulableMessage === null
      ? 'Workspace did not become ready within 5 minutes'
      : `Not scheduled within 5 minutes: ${pod.unschedulableMessage}`;
  }
  return listedAt - pod.createdAt.getTime() > jobTimeoutMs ? timeoutReason : null;
}

/** Returns the failure of a job or a triage that took longer than its limit, such as 2 hours. */
function autonomousTimeoutMessage(kind: AutonomousKind, timeoutMs: number): string {
  const hours = new Intl.NumberFormat('en', {
    style: 'unit',
    unit: 'hour',
    unitDisplay: 'long',
    maximumSignificantDigits: 2,
  });
  const subject = kind === 'job' ? 'Job' : 'Triage';
  return `${subject} timed out after ${hours.format(timeoutMs / 3_600_000)}`;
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

  const outOfMemory = containers.find(container => ranOutOfMemory(container));
  if (outOfMemory) {
    return `Out of memory (container: ${outOfMemory.name})`;
  }

  if (pod.phase === 'Failed') {
    const failure =
      pod.reason === 'Evicted' ? 'Pod evicted' : `Pod failed (${pod.reason ?? 'Failed'})`;
    if (pod.message) {
      return `${failure}: ${pod.message}`;
    }
    // The pod of a job fails with its container, and does not say more
    return (pod.reason === null ? describeExit(init, main) : null) ?? failure;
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
  const blocked = containers.find(container => cannotStart(container));
  if (state === 'starting' && blocked) {
    return `Container ${blocked.name} failed to start (${blocked.waitingReason})`;
  }

  return describeExit(init, main);
}

/** Returns why the first or the main container of a workspace has stopped, or null if neither has. */
function describeExit(init?: ClusterContainerStatus, main?: ClusterContainerStatus): string | null {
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
