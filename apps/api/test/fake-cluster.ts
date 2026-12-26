import type {PgBoss} from 'pg-boss';
import type {Database} from '../src/database.ts';
import {EventRouter} from '../src/event-router.ts';
import type {OnEventRulePaused} from '../src/event-rule-failures.ts';
import {createJobQueue, startJobQueue, stopJobQueue} from '../src/job-queue.ts';
import {
  type ClusterContainerStatus,
  type ClusterPod,
  type ClusterPreparePod,
  type ClusterPreparePvc,
  type ClusterPvc,
  type DeleteResourceOptions,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from '../src/k8s.ts';
import type {OnPrepareFailed} from '../src/prepare-store.ts';
import type {OnSchedulePaused} from '../src/schedule-failures.ts';
import {ScheduleManager} from '../src/schedule-manager.ts';
import {WorkspaceManager} from '../src/workspace-manager.ts';
import {
  type PodManifest,
  PREPARE_RUN_ID_LABEL,
  type PvcManifest,
  prepareResourceName,
  START_VERSION_LABEL,
  WORKSPACE_ID_LABEL,
} from '../src/workspace-manifests.ts';
import type {OnWorkspaceFailed, OnWorkspaceWakeLimit} from '../src/workspace-store.ts';
import {RUNTIME, SELF} from './fixtures.ts';

type Method = keyof WorkspaceCluster;

/** A pod of a workspace, whose `runId` is empty, or of a prepare, whose `workspaceId` is. */
type FakePod = ClusterPod & ClusterPreparePod;
/** A volume claim of a workspace or of a prepare, like `FakePod`. */
type FakePvc = ClusterPvc & ClusterPreparePvc;

/** Returns the status of a container that runs, except for `changes`. */
export function containerStatus(
  name: string,
  changes: Partial<ClusterContainerStatus> = {},
): ClusterContainerStatus {
  return {
    name,
    restartCount: 0,
    waitingReason: null,
    waitingMessage: null,
    terminatedReason: null,
    terminatedExitCode: null,
    lastTerminatedReason: null,
    lastTerminatedExitCode: null,
    ...changes,
  };
}

/** A cluster in memory, whose methods can be made to fail or wait. */
export class FakeCluster implements WorkspaceCluster {
  readonly pods = new Map<string, PodManifest>();
  readonly pvcs = new Map<string, PvcManifest>();
  /** The calls so far, in order. */
  readonly calls: Method[] = [];
  /** The deletions asked for so far, in order, with the `uid` they were limited to. */
  readonly deletions: Array<{method: Method; name: string; uid?: string}> = [];
  /** Runs before a method does its work, and makes it fail by throwing. */
  before: (method: Method) => Promise<void> | void = () => undefined;
  /** Whether a deleted pod is only stopping until `losePod`, instead of gone at once. */
  stopsSlowly = false;

  private readonly podStates = new Map<string, FakePod>();
  private readonly pvcStates = new Map<string, FakePvc>();
  private uidCount = 0;

  /** Adds a pod, which runs except for `changes`, whether or not what it is for exists. */
  addPod(manifest: PodManifest, changes: Partial<FakePod> = {}): FakePod {
    const {name, labels} = manifest.metadata;
    const startVersion = Number(labels[START_VERSION_LABEL]);
    const pod: FakePod = {
      ...this.newResource(name, labels),
      startVersion: Number.isNaN(startVersion) ? null : startVersion,
      phase: 'Running',
      podIp: '10.0.0.1',
      reason: null,
      message: null,
      unschedulableMessage: null,
      initContainers: manifest.spec.initContainers.map(container =>
        containerStatus(
          container.name,
          container.restartPolicy === 'Always'
            ? {}
            : {terminatedReason: 'Completed', terminatedExitCode: 0},
        ),
      ),
      containers: manifest.spec.containers.map(container => containerStatus(container.name)),
      pvcClaimNames: manifest.spec.volumes.flatMap(
        ({persistentVolumeClaim}) => persistentVolumeClaim?.claimName ?? [],
      ),
      ...changes,
    };
    this.pods.set(name, manifest);
    this.podStates.set(name, pod);
    return pod;
  }

  /** Adds a volume claim, whether or not what it is for exists. */
  addPvc(manifest: PvcManifest, changes: Partial<FakePvc> = {}): FakePvc {
    const {name, labels} = manifest.metadata;
    const pvc: FakePvc = {...this.newResource(name, labels), ...changes};
    this.pvcs.set(name, manifest);
    this.pvcStates.set(name, pvc);
    return pvc;
  }

  /** Changes the state of a pod that exists. */
  changePod(name: string, changes: Partial<FakePod>): void {
    const pod = this.podStates.get(name);
    if (!pod) {
      throw new Error(`Pod ${name} is missing`);
    }
    this.podStates.set(name, {...pod, ...changes});
  }

  /** Makes a pod disappear, as when its server is lost. */
  losePod(name: string): void {
    this.pods.delete(name);
    this.podStates.delete(name);
  }

  async createPvc(manifest: PvcManifest): Promise<void> {
    await this.record('createPvc');
    if (!this.pvcs.has(manifest.metadata.name)) {
      this.addPvc(manifest);
    }
  }

  deletePvc(name: string, options?: DeleteResourceOptions): Promise<void> {
    return this.removePvc('deletePvc', name, options);
  }

  deletePreparePvc(runId: string, options?: DeleteResourceOptions): Promise<void> {
    return this.removePvc('deletePreparePvc', prepareResourceName(runId), options);
  }

  async createPod(manifest: PodManifest): Promise<void> {
    await this.record('createPod');
    const {name} = manifest.metadata;
    if (this.pods.has(name)) {
      throw new PodAlreadyExistsError(`Pod ${name} already exists`);
    }
    this.addPod(manifest);
  }

  deletePod(name: string, options?: DeleteResourceOptions): Promise<void> {
    return this.removePod('deletePod', name, options);
  }

  deletePreparePod(runId: string, options?: DeleteResourceOptions): Promise<void> {
    return this.removePod('deletePreparePod', prepareResourceName(runId), options);
  }

  async getPod(name: string): Promise<ClusterPod | null> {
    await this.record('getPod');
    return this.podStates.get(name) ?? null;
  }

  async getPreparePod(runId: string): Promise<ClusterPreparePod | null> {
    await this.record('getPreparePod');
    return this.podStates.get(prepareResourceName(runId)) ?? null;
  }

  async listPods(): Promise<ClusterPod[]> {
    await this.record('listPods');
    return [...this.podStates.values()].filter(({workspaceId}) => workspaceId !== '');
  }

  async listPvcs(): Promise<ClusterPvc[]> {
    await this.record('listPvcs');
    return [...this.pvcStates.values()].filter(({workspaceId}) => workspaceId !== '');
  }

  async listPreparePods(): Promise<ClusterPreparePod[]> {
    await this.record('listPreparePods');
    return [...this.podStates.values()].filter(({runId}) => runId !== '');
  }

  async listPreparePvcs(): Promise<ClusterPreparePvc[]> {
    await this.record('listPreparePvcs');
    return [...this.pvcStates.values()].filter(({runId}) => runId !== '');
  }

  private async removePvc(
    method: Method,
    name: string,
    {uid}: DeleteResourceOptions = {},
  ): Promise<void> {
    this.deletions.push({method, name, uid});
    await this.record(method);
    if (uid === undefined || uid === this.pvcStates.get(name)?.uid) {
      this.pvcs.delete(name);
      this.pvcStates.delete(name);
    }
  }

  private async removePod(
    method: Method,
    name: string,
    {uid}: DeleteResourceOptions = {},
  ): Promise<void> {
    this.deletions.push({method, name, uid});
    await this.record(method);
    const pod = this.podStates.get(name);
    if (!pod || (uid !== undefined && uid !== pod.uid)) {
      return;
    }
    if (this.stopsSlowly) {
      this.changePod(name, {deletionTimestamp: pod.deletionTimestamp ?? new Date()});
    } else {
      this.losePod(name);
    }
  }

  private newResource(name: string, labels: Record<string, string>): FakePvc {
    this.uidCount++;
    return {
      uid: `uid-${this.uidCount}`,
      name,
      workspaceId: labels[WORKSPACE_ID_LABEL] ?? '',
      runId: labels[PREPARE_RUN_ID_LABEL] ?? '',
      createdAt: new Date(),
      deletionTimestamp: null,
    };
  }

  private async record(method: Method): Promise<void> {
    this.calls.push(method);
    await this.before(method);
  }
}

interface ManagerListeners {
  onWorkspaceRevoked?: (workspaceId: string) => void;
  onWorkspaceFailed?: OnWorkspaceFailed;
  onSchedulePaused?: OnSchedulePaused;
  onEventRulePaused?: OnEventRulePaused;
  onSleepActivity?: () => void;
  onWorkspaceWakeLimit?: OnWorkspaceWakeLimit;
  onPrepareRevoked?: (runId: string) => void;
  onPrepareFailed?: OnPrepareFailed;
}

/** A manager of workspaces with queues, schedules and a router of events of its own, which start and stop with it. */
export class TestManager extends WorkspaceManager {
  readonly schedules: ScheduleManager;
  readonly events: EventRouter;
  readonly queues: PgBoss;

  constructor(options: ConstructorParameters<typeof WorkspaceManager>[0]) {
    super(options);
    const {database, boss} = options;
    this.queues = boss;
    this.schedules = new ScheduleManager({
      database,
      boss,
      onWorkspaceQueued: () => this.requestSchedule(),
    });
    this.events = new EventRouter({database, workspaces: this, self: SELF});
  }

  override async start(): Promise<void> {
    await startJobQueue(this.queues);
    await super.start();
    await this.schedules.start();
  }

  stop(): Promise<void> {
    return stopJobQueue(this.queues);
  }
}

/** Returns a manager of workspaces in a fake cluster, which runs no jobs until it is started. */
export function createTestManager(
  database: Database,
  cluster: WorkspaceCluster,
  {
    onWorkspaceRevoked,
    onWorkspaceFailed = () => undefined,
    onSchedulePaused = () => undefined,
    onEventRulePaused = () => undefined,
    onSleepActivity,
    onWorkspaceWakeLimit = () => undefined,
    onPrepareRevoked,
    onPrepareFailed = () => undefined,
  }: ManagerListeners = {},
): TestManager {
  return new TestManager({
    database,
    boss: createJobQueue(database.url),
    cluster,
    runtime: RUNTIME,
    onWorkspaceRevoked,
    onWorkspaceFailed,
    onSchedulePaused,
    onEventRulePaused,
    onSleepActivity,
    onWorkspaceWakeLimit,
    prepareSchedule: {cron: '0 3 * * *', timezone: 'UTC'},
    onPrepareRevoked,
    onPrepareFailed,
  });
}
