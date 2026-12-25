import {param} from '@prisma/orm-postgres/runtime';
import type {CreateWorkspaceRequest, Workspace} from '@sofa/contract';
import {type Db, type JobWithMetadata, PgBoss, type SendOptions} from 'pg-boss';
import type {Database} from './database.ts';
import {ClusterRefusedError, type WorkspaceCluster} from './k8s.ts';
import {log} from './log.ts';
import {findProject} from './project-store.ts';
import {
  BootConfigTooLargeError,
  buildPod,
  buildPvc,
  type WorkspaceRuntime,
} from './workspace-manifests.ts';
import {
  archiveWorkspace,
  createWorkspace,
  failStartingWorkspace,
  fillSlots,
  findStartingWorkspace,
  findWorkspace,
  issueToken,
  type Transaction,
  type WorkspaceVersion,
} from './workspace-store.ts';

/** Gives free slots to queued workspaces. */
const SCHEDULE_QUEUE = 'workspace.schedule';
/** Creates the volume and pod of a workspace that got a slot. */
const START_QUEUE = 'workspace.start';
/** Fails a workspace whose pod did not become ready. */
const START_TIMEOUT_QUEUE = 'workspace.start-timeout';
/** Deletes the pod and volume of a workspace, when Kubernetes could not do it at once. */
const CLEANUP_QUEUE = 'workspace.cleanup';

const START_TIMEOUT_MINUTES = 5;

/** How long a request waits for Kubernetes before it leaves the deletion to `CLEANUP_QUEUE`. */
const INLINE_DELETE_TIMEOUT_MS = 2_000;

/** Below the 30 seconds that Kubernetes gives the API to stop. */
const STOP_TIMEOUT_MS = 20_000;

const WORK_OPTIONS = {pollingIntervalSeconds: 0.5};

interface CleanupJob {
  workspaceId: string;
}

interface WorkspaceManagerOptions {
  database: Database;
  /** The Postgres of `database`, where the jobs are in the `pgboss` schema. */
  databaseUrl: string;
  cluster: WorkspaceCluster;
  runtime: WorkspaceRuntime;
}

/**
 * Creates, starts and removes workspaces. Slow or repeatable work runs in jobs, which survive a
 * restart of the API.
 */
export class WorkspaceManager {
  private readonly database: Database;
  private readonly cluster: WorkspaceCluster;
  private readonly runtime: WorkspaceRuntime;
  private readonly boss: PgBoss;

  constructor({database, databaseUrl, cluster, runtime}: WorkspaceManagerOptions) {
    this.database = database;
    this.cluster = cluster;
    this.runtime = runtime;

    this.boss = new PgBoss({connectionString: databaseUrl, schema: 'pgboss', max: 4});
    // Without a listener, a lost connection would crash Node
    this.boss.on('error', error => {
      log.error('Job queue failed', {error});
    });
    this.boss.on('warning', warning => {
      log.warn('Job queue', {warning});
    });
  }

  /**
   * Starts to run jobs, once Postgres answers. Until then, new workspaces stay queued. Rejects if
   * `stop` is called first.
   */
  async start(): Promise<void> {
    await this.boss.start({attempts: Number.MAX_SAFE_INTEGER});

    // One job runs and one waits, so that a slot freed during a run is not missed
    await this.boss.createQueue(SCHEDULE_QUEUE, {policy: 'stately'});
    for (const queue of [START_QUEUE, START_TIMEOUT_QUEUE, CLEANUP_QUEUE]) {
      await this.boss.createQueue(queue, {policy: 'exclusive'});
    }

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
    await this.boss.work<WorkspaceVersion>(START_TIMEOUT_QUEUE, WORK_OPTIONS, async jobs => {
      for (const {data} of jobs) {
        await this.failWorkspace(
          data,
          `Workspace did not become ready within ${START_TIMEOUT_MINUTES} minutes`,
        );
        await this.deleteIfStopped(data.id);
      }
    });
    await this.boss.work<CleanupJob>(CLEANUP_QUEUE, WORK_OPTIONS, async jobs => {
      for (const {data} of jobs) {
        await this.deleteResources(data.workspaceId);
      }
    });

    // Every minute too, for a limit that was raised or a pause that ended
    await this.boss.schedule(SCHEDULE_QUEUE, '* * * * *', null, {singletonKey: 'tick'});
    await this.requestSchedule();
  }

  /** Waits for the running jobs, then disconnects. */
  async stop(): Promise<void> {
    await this.boss.stop({timeout: STOP_TIMEOUT_MS});
  }

  /**
   * Creates a workspace, which starts when there is a slot for it. Returns null if its project does
   * not exist.
   *
   * @throws {WorkspaceRefusedError} If its name is taken, or Sofa or its project is paused.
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
   * Archives a workspace and deletes its pod and volume. Returns it, or null if there is none with
   * this ID or name.
   *
   * @throws {DatabaseUnavailableError}
   */
  async remove(idOrName: string): Promise<Workspace | null> {
    const result = await archiveWorkspace(this.database, idOrName);
    if (result?.isChanged) {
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

  /** Makes a job look for free slots. Never fails, as another job looks for them within a minute. */
  private async requestSchedule(): Promise<void> {
    try {
      await this.boss.send(SCHEDULE_QUEUE, null, {singletonKey: 'tick'});
    } catch (error) {
      log.warn('Could not request a schedule', {error});
    }
  }

  private async scheduleWorkspaces(): Promise<void> {
    await fillSlots(this.database, async (tx, workspace) => {
      const options: SendOptions = {singletonKey: workspace.id, db: jobsIn(tx)};
      await this.boss.send(START_QUEUE, workspace, {
        ...options,
        retryLimit: 2,
        retryDelay: 5,
        // More than an attempt can take, so that two never overlap
        expireInSeconds: 60,
      });
      await this.boss.send(START_TIMEOUT_QUEUE, workspace, {
        ...options,
        startAfter: START_TIMEOUT_MINUTES * 60,
        retryLimit: 10,
        retryDelay: 5,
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
      log.error('Workspace could not start', {workspaceId: version.id, error});
      await this.failWorkspace(version, error.message);
    }
    await this.deleteIfStopped(version.id);
  }

  private async createResources(version: WorkspaceVersion): Promise<void> {
    const starting = await findStartingWorkspace(this.database, version);
    const project = starting && (await findProject(this.database, starting.workspace.project));
    if (!project) {
      return;
    }
    const {workspace, hasToken} = starting;

    // An earlier attempt may have created the pod, whose token stops working below
    if (hasToken) {
      await this.cluster.deletePod(workspace.id, {force: true});
    }
    const token = await issueToken(this.database, version);
    if (token === null) {
      return;
    }
    const pod = buildPod(workspace, project, token, this.runtime);
    await this.cluster.createPvc(buildPvc(workspace, this.runtime));
    await this.cluster.createPod(pod);
  }

  /** Fails a workspace that is still `starting` in this version, and frees its slot. */
  private async failWorkspace(version: WorkspaceVersion, reason: string): Promise<void> {
    if (await failStartingWorkspace(this.database, version, reason)) {
      log.warn('Workspace failed', {workspaceId: version.id, reason});
      await this.requestSchedule();
    }
  }

  /** Deletes what a start created for a workspace that failed, or was removed meanwhile. */
  private async deleteIfStopped(workspaceId: string): Promise<void> {
    const workspace = await findWorkspace(this.database, workspaceId);
    if (workspace?.state === 'failed' || workspace?.state === 'archived') {
      await this.deleteSoon(workspaceId);
    }
  }

  /** Deletes the pod and volume of a workspace now, or in a job if Kubernetes does not answer. */
  private async deleteSoon(workspaceId: string): Promise<void> {
    try {
      await this.deleteResources(workspaceId, INLINE_DELETE_TIMEOUT_MS);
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

  private async deleteResources(workspaceId: string, timeoutMs?: number): Promise<void> {
    await Promise.all([
      this.cluster.deletePod(workspaceId, {timeoutMs}),
      this.cluster.deletePvc(workspaceId, {timeoutMs}),
    ]);
  }
}

/** Returns the database that makes pg-boss send jobs in a Prisma transaction. */
function jobsIn(tx: Transaction): Db {
  return {
    async executeSql(text, values = []) {
      // Prisma takes the parts of the text around `$1`, `$2`…, and a value for each
      const parts = text.split(/\$\d+/);
      const strings = Object.assign(parts, {raw: parts});
      const params = [...text.matchAll(/\$(\d+)/g)].map(([, index]) =>
        param(values[Number(index) - 1], {codecId: 'pg/text@1'}),
      );
      const plan = tx.raw.sql(strings, ...params).returnsRow({id: 'pg/uuid@1'});
      return {rows: await tx.query(plan.build())};
    },
  };
}
