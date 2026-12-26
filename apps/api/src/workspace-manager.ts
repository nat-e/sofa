import {
  type CreateWorkspaceRequest,
  WORKSPACE_SSH_PORT,
  type Workspace,
  type WorkspaceConnectResponse,
  type WorkspaceMessage,
  type WorkspaceState,
} from '@sofa/contract';
import {type JobWithMetadata, PgBoss} from 'pg-boss';
import type {Database} from './database.ts';
import {
  type ClusterPod,
  ClusterRefusedError,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from './k8s.ts';
import {log} from './log.ts';
import {findProject} from './project-store.ts';
import {
  BootConfigTooLargeError,
  buildPod,
  buildPvc,
  resourceName,
  WORKSPACE_CONTAINER_NAME,
  type WorkspaceRuntime,
} from './workspace-manifests.ts';
import {
  archiveWorkspace,
  authenticateWorkspace,
  createMessage,
  createWorkspace,
  fillSlots,
  findPreparedRun,
  findSshHost,
  findStartingWorkspace,
  findWorkspace,
  issueToken,
  keepsPod,
  keepsVolume,
  markWorkspaceFailed,
  type OnWorkspaceFailed,
  retryWorkspace,
  sleepWorkspace,
  WorkspaceRefusalError,
  type WorkspaceVersion,
  wakeWorkspace,
} from './workspace-store.ts';

/** The queue of the job that gives free slots to queued workspaces. */
const SCHEDULE_QUEUE = 'workspace.schedule';
/** The queue of jobs that create the volume and pod of a workspace that got a slot. */
const START_QUEUE = 'workspace.start';
/** The queue of jobs that delete what Kubernetes did not delete at once. */
const CLEANUP_QUEUE = 'workspace.cleanup';

/** The time a request waits for Kubernetes. A deletion that takes longer is left to `CLEANUP_QUEUE`. */
const INLINE_TIMEOUT_MS = 2_000;

/** The time running jobs get to finish: less than the 30 seconds Kubernetes gives the API to stop. */
const STOP_TIMEOUT_MS = 20_000;

const WORK_OPTIONS = {pollingIntervalSeconds: 0.5};

/** An error thrown when the pod of a running workspace cannot be reached now, or Sofa is restarting. */
export class WorkspaceUnreachableError extends Error {
  override readonly name = 'WorkspaceUnreachableError';
}

interface CleanupJob {
  workspaceId: string;
}

interface WorkspaceManagerOptions {
  database: Database;
  cluster: WorkspaceCluster;
  runtime: WorkspaceRuntime;
  /** The callback invoked when the token of a workspace stops working for good. */
  onWorkspaceRevoked?: (workspaceId: string) => void;
  /** The listener for each workspace that cannot start. */
  onWorkspaceFailed: OnWorkspaceFailed;
  /** The callback invoked when a workspace begins to sleep, or must wake once it has. */
  onSleepActivity?: () => void;
}

/**
 * The manager that creates, starts, wakes, retries and removes workspaces, and puts them to sleep. Slow or repeatable work runs in
 * jobs, which survive a restart of the API.
 */
export class WorkspaceManager {
  private readonly database: Database;
  private readonly cluster: WorkspaceCluster;
  private readonly runtime: WorkspaceRuntime;
  private readonly onWorkspaceRevoked: (workspaceId: string) => void;
  private readonly onWorkspaceFailed: OnWorkspaceFailed;
  private readonly onSleepActivity: () => void;
  private readonly boss: PgBoss;
  private hasStarted = false;

  constructor({
    database,
    cluster,
    runtime,
    onWorkspaceRevoked = () => undefined,
    onWorkspaceFailed,
    onSleepActivity = () => undefined,
  }: WorkspaceManagerOptions) {
    this.database = database;
    this.cluster = cluster;
    this.runtime = runtime;
    this.onWorkspaceRevoked = onWorkspaceRevoked;
    this.onWorkspaceFailed = onWorkspaceFailed;
    this.onSleepActivity = onSleepActivity;

    this.boss = new PgBoss({connectionString: database.url, schema: 'pgboss', max: 4});
    // Without a listener, a lost connection would crash Node
    this.boss.on('error', error => {
      log.error('Job queue failed', {error});
    });
    this.boss.on('warning', warning => {
      log.warn('Job queue', {warning});
    });
  }

  /** Whether jobs run. */
  get isReady(): boolean {
    return this.hasStarted;
  }

  /**
   * Starts to run jobs, once Postgres answers. Until then, new workspaces stay queued. Rejects if
   * `stop` is called first.
   */
  async start(): Promise<void> {
    await this.boss.start({attempts: Number.MAX_SAFE_INTEGER});

    // One job runs and one waits, so that what changes during a run is not missed
    for (const queue of [SCHEDULE_QUEUE, CLEANUP_QUEUE]) {
      await this.boss.createQueue(queue, {policy: 'stately'});
    }
    await this.boss.createQueue(START_QUEUE, {policy: 'exclusive'});

    await this.boss.work(SCHEDULE_QUEUE, {...WORK_OPTIONS, localConcurrency: 1}, () =>
      this.scheduleWorkspaces(),
    );
    await this.boss.work(
      START_QUEUE,
      {...WORK_OPTIONS, includeMetadata: true},
      async (jobs: Array<JobWithMetadata<WorkspaceVersion>>) => {
        for (const {data, retryCount, retryLimit} of jobs) {
          await this.startWorkspace(data, retryCount >= retryLimit);
        }
      },
    );
    await this.boss.work<CleanupJob>(CLEANUP_QUEUE, WORK_OPTIONS, async jobs => {
      for (const {data} of jobs) {
        await this.deleteResources(data.workspaceId);
      }
    });

    // Every minute too, for a limit that was raised or a pause that ended
    await this.boss.schedule(SCHEDULE_QUEUE, '* * * * *', null, {singletonKey: 'tick'});
    await this.requestSchedule();
    this.hasStarted = true;
  }

  /** Waits for the running jobs, then disconnects. */
  async stop(): Promise<void> {
    await this.boss.stop({timeout: STOP_TIMEOUT_MS});
  }

  /**
   * Creates a workspace, which starts when there is a slot for it. Returns null if its project does
   * not exist.
   *
   * @throws {WorkspaceRefusalError} If its name is taken, or Sofa or its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async create(request: CreateWorkspaceRequest): Promise<Workspace | null> {
    const workspace = await createWorkspace(this.database, request);
    if (workspace) {
      await this.requestSchedule();
    }
    return workspace;
  }

  /**
   * Queues a failed workspace again, which then starts on the volume it had. Returns it, or null if
   * there is none with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it has not failed, or Sofa or its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async retry(idOrName: string): Promise<Workspace | null> {
    const workspace = await retryWorkspace(this.database, idOrName);
    if (workspace) {
      await this.requestSchedule();
    }
    return workspace;
  }

  /**
   * Puts a running workspace to sleep: its pod stops, and its volume stays. The reconciler ends the
   * sleep once the pod is gone. Returns the workspace, or null if there is none with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it has no pod to stop.
   * @throws {DatabaseUnavailableError}
   */
  async sleep(idOrName: string): Promise<Workspace | null> {
    const result = await sleepWorkspace(this.database, idOrName);
    if (result?.isChanged) {
      const {id} = result.workspace;
      this.onWorkspaceRevoked(id);
      try {
        await this.cluster.deletePod(resourceName(id), {timeoutMs: INLINE_TIMEOUT_MS});
      } catch (error) {
        log.warn('Pod not deleted yet', {workspaceId: id, error});
      }
      // The next pass also deletes the pod if this did not
      this.onSleepActivity();
    }
    return result?.workspace ?? null;
  }

  /**
   * Wakes a workspace, which then starts on the volume it had. One that is still `sleeping` does so
   * once its pod is gone. Returns it, or null if there is none with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it can no longer or not yet run, or must start while Sofa or
   *     its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async wake(idOrName: string): Promise<Workspace | null> {
    const workspace = await wakeWorkspace(this.database, idOrName);
    if (workspace) {
      await this.continueWaking(workspace.state);
    }
    return workspace;
  }

  /**
   * Stores a message to a workspace's Pi, and wakes the workspace if needed. Returns the message, or
   * null if there is no workspace with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it can no longer or not yet run, or must start while Sofa or
   *     its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async sendMessage(idOrName: string, text: string): Promise<WorkspaceMessage | null> {
    const result = await createMessage(this.database, idOrName, text);
    if (result) {
      await this.continueWaking(result.state);
    }
    return result?.message ?? null;
  }

  /** Triggers what a workspace that must wake waits for in this state. */
  private async continueWaking(state: WorkspaceState): Promise<void> {
    if (state === 'queued') {
      await this.requestSchedule();
    } else if (state === 'sleeping') {
      this.onSleepActivity();
    }
  }

  /**
   * Archives a workspace and deletes its pod and volume. Returns it, or null if there is none with
   * this ID or name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async remove(idOrName: string): Promise<Workspace | null> {
    const result = await archiveWorkspace(this.database, idOrName);
    if (result?.isChanged) {
      this.onWorkspaceRevoked(result.workspace.id);
      try {
        await this.deleteSoon(result.workspace.id);
      } catch (error) {
        // The workspace is archived whatever happens to its pod
        log.error('Workspace not deleted', {workspaceId: result.workspace.id, error});
      }
      await this.requestSchedule();
    }
    return result?.workspace ?? null;
  }

  /**
   * Returns the address and host key of a workspace's SSH server, or null if there is no workspace
   * with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it does not run.
   * @throws {WorkspaceUnreachableError}
   * @throws {DatabaseUnavailableError}
   */
  async connect(idOrName: string): Promise<WorkspaceConnectResponse | null> {
    const host = await findSshHost(this.database, idOrName);
    if (!host) {
      return null;
    }
    const {id, name, state, sshHostPublicKey} = host;
    if (state !== 'running') {
      throw new WorkspaceRefusalError('WORKSPACE_NOT_RUNNING', `Workspace ${name} is ${state}`);
    }

    const podIp = await this.reachablePodIp(id);
    if (podIp === null || sshHostPublicKey === null) {
      throw new WorkspaceUnreachableError(`Workspace ${name} does not accept connections now`);
    }
    return {workspaceId: id, name, state, podIp, sshPort: WORKSPACE_SSH_PORT, sshHostPublicKey};
  }

  /** Returns the address of a workspace's pod, or null unless its own container is known to run. */
  private async reachablePodIp(workspaceId: string): Promise<string | null> {
    try {
      const pod = await this.cluster.getPod(resourceName(workspaceId), {
        timeoutMs: INLINE_TIMEOUT_MS,
      });
      return pod && acceptsConnections(pod) ? pod.podIp : null;
    } catch (error) {
      log.warn('Could not read a pod', {workspaceId, error});
      return null;
    }
  }

  /** Makes a job look for free slots. Never fails, as another job looks for them within a minute. */
  async requestSchedule(): Promise<void> {
    try {
      await this.boss.send(SCHEDULE_QUEUE, null, {singletonKey: 'tick'});
    } catch (error) {
      log.warn('Could not request a schedule', {error});
    }
  }

  private async scheduleWorkspaces(): Promise<void> {
    await fillSlots(this.database, async (transaction, workspace) => {
      await this.boss.send(START_QUEUE, workspace, {
        db: transaction,
        // A job of an earlier version, which may still wait to try again, must not hold this one back
        singletonKey: `${workspace.id}:${workspace.version}`,
        // At least 75 seconds of retries, as an old pod can take 30 to stop
        retryLimit: 4,
        retryDelay: 5,
        retryBackoff: true,
        // More than an attempt can take, so that two never overlap
        expireInSeconds: 60,
      });
    });
  }

  /**
   * Creates the volume and pod of a `starting` workspace. An error makes the job try again, unless
   * this is its last attempt or Kubernetes would refuse again: the workspace then fails.
   */
  private async startWorkspace(version: WorkspaceVersion, isLastAttempt: boolean): Promise<void> {
    try {
      await this.createResources(version);
    } catch (error) {
      const isPermanent =
        error instanceof ClusterRefusedError || error instanceof BootConfigTooLargeError;
      if (!(error instanceof Error) || !(isPermanent || isLastAttempt)) {
        throw error;
      }
      log.warn('Workspace could not start', {workspaceId: version.id, error});
      const isFailed = await markWorkspaceFailed(
        this.database,
        {...version, state: 'starting'},
        error.message,
        this.onWorkspaceFailed,
      );
      if (isFailed) {
        this.onWorkspaceRevoked(version.id);
        await this.requestSchedule();
      }
    }
    await this.deleteIfStopped(version.id);
  }

  private async createResources(version: WorkspaceVersion): Promise<void> {
    const workspace = await findStartingWorkspace(this.database, version);
    const project = workspace && (await findProject(this.database, workspace.project));
    if (!project) {
      return;
    }
    // The pod of an earlier attempt then has a token that no longer works
    const token = await issueToken(this.database, version);
    if (token === null) {
      return;
    }
    const preparedRunId = await findPreparedRun(this.database, version.id);
    const start = {version: version.version, token, preparedRunId};
    const pod = buildPod(workspace, project, start, this.runtime);
    await this.cluster.createPvc(buildPvc(workspace, this.runtime));
    try {
      await this.cluster.createPod(pod);
    } catch (error) {
      if (error instanceof PodAlreadyExistsError) {
        const existing = await this.cluster.getPod(pod.metadata.name);
        // This attempt may be so late that another one replaced it, whose pod must stay. That one
        // changed the token before it created its pod, so check the token after reading the pod
        const current = await authenticateWorkspace(this.database, token);
        if (current?.state !== 'starting' || current.version !== version.version) {
          return;
        }
        // A later attempt succeeds once the old pod has stopped: two must never share a volume
        if (
          existing &&
          (existing.startVersion === null || existing.startVersion <= version.version)
        ) {
          await this.cluster.deletePod(pod.metadata.name, {uid: existing.uid});
        }
      }
      throw error;
    }
  }

  /** Deletes what a start created for a workspace that failed, or was removed meanwhile. */
  private async deleteIfStopped(workspaceId: string): Promise<void> {
    const workspace = await findWorkspace(this.database, workspaceId);
    if (!keepsPod(workspace?.state)) {
      await this.deleteSoon(workspaceId);
    }
  }

  /** Deletes what a workspace no longer needs now, or in a job if Kubernetes does not answer. */
  private async deleteSoon(workspaceId: string): Promise<void> {
    try {
      await this.deleteResources(workspaceId, INLINE_TIMEOUT_MS);
    } catch (error) {
      log.warn('Workspace not deleted yet', {workspaceId, error});
      const job: CleanupJob = {workspaceId};
      await this.boss.send(CLEANUP_QUEUE, job, {
        singletonKey: workspaceId,
        retryLimit: 20,
        retryDelay: 5,
        retryBackoff: true,
        retryDelayMax: 600,
      });
    }
  }

  /**
   * Deletes the pod and volume of a workspace, except for what it needs now: a job can run after a
   * retry.
   */
  private async deleteResources(workspaceId: string, timeoutMs?: number): Promise<void> {
    const workspace = await findWorkspace(this.database, workspaceId);
    const name = resourceName(workspaceId);
    const deletions: Array<Promise<void>> = [];
    if (!keepsPod(workspace?.state)) {
      deletions.push(this.cluster.deletePod(name, {timeoutMs}));
    }
    if (!keepsVolume(workspace?.state)) {
      deletions.push(this.cluster.deletePvc(name, {timeoutMs}));
    }
    await Promise.all(deletions);
  }
}

/** Returns whether a pod stays and its workspace container runs, whatever its services do. */
function acceptsConnections({phase, deletionTimestamp, containers}: ClusterPod): boolean {
  const main = containers.find(({name}) => name === WORKSPACE_CONTAINER_NAME);
  return (
    phase === 'Running' &&
    deletionTimestamp === null &&
    main !== undefined &&
    main.waitingReason === null &&
    main.terminatedExitCode === null
  );
}
