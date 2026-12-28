import {
  type CreateWorkspaceRequest,
  isAutonomousKind,
  type JobResult,
  type PrepareProjectRequest,
  type Project,
  type ProjectConfig,
  WORKSPACE_SSH_PORT,
  type Workspace,
  type WorkspaceConnectResponse,
  type WorkspaceMessage,
  type WorkspaceState,
} from '@sofa/contract';
import type {JobWithMetadata, PgBoss} from 'pg-boss';
import type {Database, SqlExecutor} from './database.ts';
import {WORK_OPTIONS} from './job-queue.ts';
import {
  type ClusterPod,
  ClusterRefusedError,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from './k8s.ts';
import {log} from './log.ts';
import {
  authenticatePrepare,
  failPrepare,
  findPrepareInput,
  issuePrepareToken,
  type OnPrepareFailed,
  type PrepareRun,
  requestNightlyPrepares,
  requestPrepare,
  type StartingPrepare,
} from './prepare-store.ts';
import {findProject, replaceProject, setProjectPaused} from './project-store.ts';
import {describeAutonomousKind, WorkspaceRefusalError} from './refusal.ts';
import {findWorkspaceSettings, listDevTools} from './user-store.ts';
import {
  BootConfigTooLargeError,
  buildPod,
  buildPreparePod,
  buildPreparePvc,
  buildPvc,
  resourceName,
  TriageToolsNotConfiguredError,
  WORKSPACE_CONTAINER_NAME,
  type WorkspaceRuntime,
} from './workspace-manifests.ts';
import {
  type AuthenticatedWorkspace,
  approveWorkspace,
  archiveWorkspace,
  authenticateWorkspace,
  type CreateWorkspaceOptions,
  completeAutonomousWorkspace,
  createMessage,
  createWorkspace,
  type FailureListeners,
  failJob,
  fillSlots,
  findSshHost,
  findStartingWorkspace,
  findWorkspace,
  issueToken,
  keepsPod,
  keepsVolume,
  type MessageDelivery,
  type MessageOptions,
  markWorkspaceFailed,
  type OnWorkspaceWakeLimit,
  openDesk,
  recordConnection,
  retryWorkspace,
  sleepWorkspace,
  type WorkspaceScope,
  type WorkspaceVersion,
  wakeWorkspace,
} from './workspace-store.ts';

/** The queue of the job that gives free slots to queued workspaces. */
const SCHEDULE_QUEUE = 'workspace.schedule';
/** The queue of jobs that create the volume and pod of a workspace that got a slot. */
const START_QUEUE = 'workspace.start';
/** The queue of jobs that delete what Kubernetes did not delete at once. */
const CLEANUP_QUEUE = 'workspace.cleanup';
/** The queue of the job that requests a prepare of every project, each night. */
const NIGHTLY_PREPARE_QUEUE = 'project.prepare-nightly';
/** The queue of jobs that create the volume and pod of a prepare that got a slot. */
const PREPARE_START_QUEUE = 'project.prepare-start';

/** The time a request waits for Kubernetes. A deletion that takes longer is left to `CLEANUP_QUEUE`. */
const INLINE_TIMEOUT_MS = 2_000;

/** The retries of a job that starts a pod. */
const START_OPTIONS = {
  // At least 75 seconds of retries, as an old pod can take 30 to stop
  retryLimit: 4,
  retryDelay: 5,
  retryBackoff: true,
  // More than an attempt can take, so that two never overlap
  expireInSeconds: 60,
};

/** An error thrown when the pod of a running workspace cannot be reached now. */
export class WorkspaceUnreachableError extends Error {
  override readonly name = 'WorkspaceUnreachableError';
}

interface CleanupJob {
  workspaceId: string;
}

/** The time at which all projects are prepared. */
interface PrepareSchedule {
  /** A cron expression, such as `0 3 * * *`. */
  cron: string;
  /** The IANA name of its time zone, such as `UTC`. */
  timezone: string;
}

interface WorkspaceManagerOptions extends FailureListeners {
  database: Database;
  /** The queues, which must have started before the manager does. */
  boss: PgBoss;
  cluster: WorkspaceCluster;
  runtime: WorkspaceRuntime;
  /** The callback invoked when the token of a workspace stops working for good. */
  onWorkspaceRevoked?: (workspaceId: string) => void;
  /** The callback invoked when a workspace begins to sleep, or must wake once it has. */
  onSleepActivity?: () => void;
  /** The listener for each workspace that events woke too often, and that now stays asleep. */
  onWorkspaceWakeLimit: OnWorkspaceWakeLimit;
  prepareSchedule: PrepareSchedule;
  /** The callback invoked when the token of a prepare stops working. */
  onPrepareRevoked?: (runId: string) => void;
  /** The listener for each prepare that cannot start. */
  onPrepareFailed: OnPrepareFailed;
}

/**
 * The manager that creates, starts, wakes, retries and removes workspaces, puts them to sleep, and
 * starts the prepares of the copies they clone. Slow or repeatable work runs in jobs, which survive a
 * restart of the API.
 */
export class WorkspaceManager {
  private readonly database: Database;
  private readonly cluster: WorkspaceCluster;
  private readonly runtime: WorkspaceRuntime;
  private readonly onWorkspaceRevoked: (workspaceId: string) => void;
  private readonly failureListeners: FailureListeners;
  private readonly onSleepActivity: () => void;
  private readonly onWorkspaceWakeLimit: OnWorkspaceWakeLimit;
  private readonly prepareSchedule: PrepareSchedule;
  private readonly onPrepareRevoked: (runId: string) => void;
  private readonly onPrepareFailed: OnPrepareFailed;
  private readonly boss: PgBoss;
  private hasStarted = false;

  constructor({
    database,
    boss,
    cluster,
    runtime,
    onWorkspaceRevoked = () => undefined,
    onWorkspaceFailed,
    onTriggerPaused,
    onSleepActivity = () => undefined,
    onWorkspaceWakeLimit,
    prepareSchedule,
    onPrepareRevoked = () => undefined,
    onPrepareFailed,
  }: WorkspaceManagerOptions) {
    this.database = database;
    this.boss = boss;
    this.cluster = cluster;
    this.runtime = runtime;
    this.onWorkspaceRevoked = onWorkspaceRevoked;
    this.failureListeners = {onWorkspaceFailed, onTriggerPaused};
    this.onSleepActivity = onSleepActivity;
    this.onWorkspaceWakeLimit = onWorkspaceWakeLimit;
    this.prepareSchedule = prepareSchedule;
    this.onPrepareRevoked = onPrepareRevoked;
    this.onPrepareFailed = onPrepareFailed;
  }

  /** Whether jobs run. */
  get isReady(): boolean {
    return this.hasStarted;
  }

  /** Starts to run jobs. Until then, new workspaces stay queued. */
  async start(): Promise<void> {
    // One job runs and one waits, so that what changes during a run is not missed
    for (const queue of [SCHEDULE_QUEUE, CLEANUP_QUEUE]) {
      await this.boss.createQueue(queue, {policy: 'stately'});
    }
    for (const queue of [START_QUEUE, PREPARE_START_QUEUE]) {
      await this.boss.createQueue(queue, {policy: 'exclusive'});
    }
    await this.boss.createQueue(NIGHTLY_PREPARE_QUEUE, {policy: 'singleton'});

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
    await this.boss.work(NIGHTLY_PREPARE_QUEUE, WORK_OPTIONS, async () => {
      await requestNightlyPrepares(this.database);
      await this.requestSchedule();
    });
    await this.boss.work(
      PREPARE_START_QUEUE,
      {...WORK_OPTIONS, includeMetadata: true},
      async (jobs: Array<JobWithMetadata<StartingPrepare>>) => {
        for (const {data, retryCount, retryLimit} of jobs) {
          await this.startPrepare(data, retryCount >= retryLimit);
        }
      },
    );

    // Every minute too, in case a request was lost
    await this.boss.schedule(SCHEDULE_QUEUE, '* * * * *', null, {singletonKey: 'tick'});
    const {cron, timezone} = this.prepareSchedule;
    await this.boss.schedule(NIGHTLY_PREPARE_QUEUE, cron, null, {
      tz: timezone,
      singletonKey: 'nightly',
    });
    await this.requestSchedule();
    this.hasStarted = true;
  }

  /**
   * Creates a workspace, which starts when there is a slot for it. Returns null if its project does
   * not exist.
   *
   * @throws {WorkspaceRefusalError} If its name is taken, or its project is paused or has too many open
   *     tasks.
   * @throws {DatabaseUnavailableError}
   */
  async create(
    request: CreateWorkspaceRequest,
    options?: CreateWorkspaceOptions,
  ): Promise<Workspace | null> {
    const workspace = await createWorkspace(this.database, request, options);
    if (workspace) {
      await this.requestSchedule();
    }
    return workspace;
  }

  /**
   * Opens the desk of a project: creates it for this user if there is none, or wakes it if it sleeps.
   * Returns it and whether this call created it, or null if there is no project with this name. A desk
   * that failed stays so, as only the user can tell whether to retry or remove it.
   *
   * @throws {WorkspaceRefusalError} If the desk must start while the project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async openDesk(
    projectName: string,
    userId: string | null,
  ): Promise<{workspace: Workspace; isCreated: boolean} | null> {
    const desk = await openDesk(this.database, projectName, userId);
    if (desk) {
      await this.continueWaking(desk.workspace.state);
    }
    return desk;
  }

  /**
   * Approves a proposed workspace for this user, which then starts when there is a slot for it. Returns
   * it, or null if there is none with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it is not proposed, or its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async approve(idOrName: string, userId: string | null): Promise<Workspace | null> {
    const workspace = await approveWorkspace(this.database, idOrName, userId);
    if (workspace) {
      await this.requestSchedule();
    }
    return workspace;
  }

  /**
   * Queues a failed workspace again, which then starts on the volume it had. Returns it, or null if
   * there is none with this ID or name.
   *
   * @throws {WorkspaceRefusalError} If it is a job or a triage, or has not failed, or its project is
   *     paused.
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
   * @throws {WorkspaceRefusalError} If it is a job or a triage, or has no pod to stop.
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
   * @throws {WorkspaceRefusalError} If it is a job or a triage, can no longer or not yet run, or must
   *     start while its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async wake(idOrName: string, scope?: WorkspaceScope): Promise<Workspace | null> {
    const workspace = await wakeWorkspace(this.database, idOrName, scope);
    if (workspace) {
      await this.continueWaking(workspace.state);
    }
    return workspace;
  }

  /**
   * Stores a message to a workspace's Pi, and wakes the workspace if needed. Returns the message, or
   * null if there is no workspace with this ID or name.
   *
   * After 5 wakes in a row by events, the message of another event waits until the user wakes the
   * workspace, and the first such message tells `onWorkspaceWakeLimit`. Its errors are only logged.
   *
   * @throws {WorkspaceRefusalError} If it is the sender, a job or a triage, can no longer or not yet
   *     run, or must start while its project is paused.
   * @throws {DatabaseUnavailableError}
   */
  async sendMessage(
    idOrName: string,
    text: string,
    options: MessageOptions,
  ): Promise<WorkspaceMessage | null> {
    const delivery = await createMessage(this.database, idOrName, text, options);
    if (delivery) {
      await this.finishDelivery(delivery);
    }
    return delivery?.message ?? null;
  }

  /**
   * Does what must follow the commit of a message that `createMessageTx` stored: triggers the wake of the
   * workspace, or tells `onWorkspaceWakeLimit` that it stays asleep. Its errors are only logged.
   */
  async finishDelivery({message, wakeState, wakeLimit}: MessageDelivery): Promise<void> {
    if (wakeLimit) {
      try {
        await this.onWorkspaceWakeLimit(wakeLimit);
      } catch (error) {
        log.error('Wake limit not announced', {workspaceId: message.workspaceId, error});
      }
    }
    if (wakeState !== null) {
      await this.continueWaking(wakeState);
    }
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
      await this.releaseResources(result.workspace.id);
    }
    return result?.workspace ?? null;
  }

  /**
   * Ends a job or a triage with the result that its pod reported, and deletes its pod. Archives one that
   * succeeded and deletes its volume too. One that failed counts for what started it, and keeps its
   * volume. Returns false, and does nothing, if the token of the pod was revoked.
   *
   * @throws {DatabaseUnavailableError}
   */
  async finishJob(job: AuthenticatedWorkspace, result: JobResult): Promise<boolean> {
    const hasEnded =
      result.status === 'succeeded'
        ? await completeAutonomousWorkspace(this.database, job)
        : await failJob(this.database, job, result.reason, this.failureListeners);
    if (hasEnded) {
      await this.releaseResources(job.id);
    }
    return hasEnded;
  }

  /** Gives up what a workspace that ended no longer needs: its credentials, resources and slot. */
  private async releaseResources(workspaceId: string): Promise<void> {
    this.onWorkspaceRevoked(workspaceId);
    try {
      await this.deleteSoon(workspaceId);
    } catch (error) {
      // The workspace has ended whatever happens to its pod
      log.error('Workspace not deleted', {workspaceId, error});
    }
    await this.requestSchedule();
  }

  /**
   * Requests a prepare of a project's copy, which starts when there is a slot for it. Returns the
   * project, or null if there is none with this name.
   *
   * @throws {WorkspaceRefusalError} If the project is paused.
   * @throws {ProjectNotPreparableError} If a copy of the project would be empty.
   * @throws {DatabaseUnavailableError}
   */
  async prepareProject(name: string, request: PrepareProjectRequest): Promise<Project | null> {
    const project = await requestPrepare(this.database, name, request);
    if (project) {
      await this.requestSchedule();
    }
    return project;
  }

  /**
   * Replaces the config of the project with the same name, and ends a prepare that uses the old one.
   * The reconciler deletes its volume. Returns the project, or null if there is none with this name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async replaceProject(config: ProjectConfig): Promise<Project | null> {
    const result = await replaceProject(this.database, config);
    if (result && result.endedRunId !== null) {
      const runId = result.endedRunId;
      this.onPrepareRevoked(runId);
      try {
        // Now, as its slot may go to another prepare at once
        await this.cluster.deletePreparePod(runId, {timeoutMs: INLINE_TIMEOUT_MS});
      } catch (error) {
        log.warn('Prepare pod not deleted yet', {runId, error});
      }
    }
    // The new config can also end a pause or raise a limit
    if (result && (result.endedRunId !== null || !result.project.paused)) {
      await this.requestSchedule();
    }
    return result?.project ?? null;
  }

  /**
   * Pauses a project, or ends its pause, after which what waited can start. Returns the project, or
   * null if there is none with this name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async setProjectPaused(name: string, paused: boolean): Promise<Project | null> {
    const result = await setProjectPaused(this.database, name, paused);
    if (result?.wasPaused && !paused) {
      await this.requestSchedule();
    }
    return result?.project ?? null;
  }

  /**
   * Returns the address and host key of a workspace's SSH server, or null if there is no workspace
   * with this ID or name. Events can then wake the workspace again, as the user is about to use it.
   *
   * @throws {WorkspaceRefusalError} If it is a job or a triage, or does not run.
   * @throws {WorkspaceUnreachableError}
   * @throws {DatabaseUnavailableError}
   */
  async connect(idOrName: string): Promise<WorkspaceConnectResponse | null> {
    const host = await findSshHost(this.database, idOrName);
    if (!host) {
      return null;
    }
    const {id, name, kind, state, sshHostPublicKey} = host;
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_ATTACHABLE',
        `Workspace ${name} is ${describeAutonomousKind(kind)}, which nobody can attach to`,
      );
    }
    if (state !== 'running') {
      throw new WorkspaceRefusalError('WORKSPACE_NOT_RUNNING', `Workspace ${name} is ${state}`);
    }

    const podIp = await this.findPodIp(id);
    if (podIp === null || sshHostPublicKey === null) {
      throw new WorkspaceUnreachableError(`Workspace ${name} does not accept connections now`);
    }
    await recordConnection(this.database, id);
    return {workspaceId: id, name, state, podIp, sshPort: WORKSPACE_SSH_PORT, sshHostPublicKey};
  }

  /** Returns the address of a workspace's pod, or null unless its own container is known to run. */
  async findPodIp(workspaceId: string): Promise<string | null> {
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
    const onStarting = async (transaction: SqlExecutor, workspace: WorkspaceVersion) => {
      await this.boss.send(START_QUEUE, workspace, {
        db: transaction,
        // A job of an earlier version, which may still wait to try again, must not hold this one back
        singletonKey: `${workspace.id}:${workspace.version}`,
        ...START_OPTIONS,
      });
    };
    const onPreparing = async (transaction: SqlExecutor, prepare: StartingPrepare) => {
      await this.boss.send(PREPARE_START_QUEUE, prepare, {
        db: transaction,
        singletonKey: prepare.runId,
        ...START_OPTIONS,
      });
    };
    await fillSlots(this.database, onStarting, onPreparing);
  }

  /**
   * Creates the volume and pod of a `starting` workspace. An error makes the job try again, unless
   * this is its last attempt or Kubernetes would refuse again: the workspace then fails.
   */
  private async startWorkspace(version: WorkspaceVersion, isLastAttempt: boolean): Promise<void> {
    try {
      await this.createResources(version);
    } catch (error) {
      if (!(error instanceof Error) || !(isPermanent(error) || isLastAttempt)) {
        throw error;
      }
      log.warn('Workspace could not start', {workspaceId: version.id, error});
      const isFailed = await markWorkspaceFailed(
        this.database,
        {...version, state: 'starting'},
        error.message,
        this.failureListeners,
      );
      if (isFailed) {
        this.onWorkspaceRevoked(version.id);
        await this.requestSchedule();
      }
    }
    await this.deleteIfStopped(version.id);
  }

  private async createResources(version: WorkspaceVersion): Promise<void> {
    const starting = await findStartingWorkspace(this.database, version);
    const project = starting && (await findProject(this.database, starting.workspace.project));
    if (!project) {
      return;
    }
    const {workspace, userId, previewToken, preparedRunId} = starting;
    const settings =
      userId === null ? undefined : await findWorkspaceSettings(this.database, userId);
    // The pod of an earlier attempt then has a token that no longer works
    const token = await issueToken(this.database, version);
    if (token === null) {
      return;
    }
    const start = {version: version.version, token, previewToken, preparedRunId, settings};
    const pod = buildPod(workspace, project, start, this.runtime);
    await this.cluster.createPvc(buildPvc(workspace, project, this.runtime));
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

  /**
   * Creates the volume and pod of a prepare. An error makes the job try again, unless this is its last
   * attempt or Kubernetes would refuse again: the prepare then fails.
   */
  private async startPrepare(prepare: StartingPrepare, isLastAttempt: boolean): Promise<void> {
    const {projectId, runId} = prepare;
    try {
      await this.createPrepareResources(prepare);
    } catch (error) {
      if (!(error instanceof Error) || !(isPermanent(error) || isLastAttempt)) {
        throw error;
      }
      log.warn('Prepare could not start', {projectId, runId, error});
      const {database, onPrepareFailed} = this;
      if (await failPrepare(database, prepare, error.message, onPrepareFailed)) {
        this.onPrepareRevoked(runId);
        await this.deletePrepareResources(runId);
        await this.requestSchedule();
      }
    }
  }

  private async createPrepareResources(prepare: StartingPrepare): Promise<void> {
    const {runId, fresh} = prepare;
    const input = await findPrepareInput(this.database, prepare);
    if (!input) {
      return;
    }
    if (input.hasToken) {
      // A pod that an earlier attempt created works, as nothing has replaced its token
      const pod = await this.cluster.getPreparePod(runId);
      if (pod?.deletionTimestamp === null) {
        return;
      }
    }
    const token = await issuePrepareToken(this.database, prepare);
    if (token === null) {
      return;
    }

    const {project} = input;
    const start = {
      runId,
      token,
      preparedRunId: fresh ? null : input.preparedRunId,
      devTools: await listDevTools(this.database),
    };
    const pod = buildPreparePod(project, start, this.runtime);
    await this.cluster.createPvc(buildPreparePvc(project, runId, this.runtime));
    try {
      await this.cluster.createPod(pod);
    } catch (error) {
      if (error instanceof PodAlreadyExistsError) {
        await this.deleteOutdatedPreparePod(prepare, token);
      }
      throw error;
    }
  }

  /**
   * Deletes the pod of a prepare that has another token than this one, for the next attempt to
   * replace it. Kubernetes may create a pod after the request for it has timed out.
   */
  private async deleteOutdatedPreparePod({runId}: PrepareRun, token: string): Promise<void> {
    const pod = await this.cluster.getPreparePod(runId);
    // Read after the pod: if the token still works, no other attempt has created that pod since
    const current = await authenticatePrepare(this.database, token);
    if (pod && current) {
      await this.cluster.deletePreparePod(runId, {uid: pod.uid});
    }
  }

  /** Deletes what a prepare that failed created. The reconciler does it later if this fails. */
  private async deletePrepareResources(runId: string): Promise<void> {
    const options = {timeoutMs: INLINE_TIMEOUT_MS};
    try {
      await Promise.all([
        this.cluster.deletePreparePod(runId, options),
        this.cluster.deletePreparePvc(runId, options),
      ]);
    } catch (error) {
      log.warn('Prepare not deleted yet', {runId, error});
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

/** Returns whether another attempt to create a pod would fail with the same error. */
function isPermanent(error: Error): boolean {
  return (
    error instanceof ClusterRefusedError ||
    error instanceof BootConfigTooLargeError ||
    error instanceof TriageToolsNotConfiguredError
  );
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
