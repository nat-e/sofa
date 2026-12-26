import type {Database} from '../src/database.ts';
import {
  type ClusterContainerStatus,
  type ClusterPod,
  type ClusterPvc,
  type ClusterResource,
  type DeleteResourceOptions,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from '../src/k8s.ts';
import {WorkspaceManager} from '../src/workspace-manager.ts';
import {
  type PodManifest,
  type PvcManifest,
  START_VERSION_LABEL,
  WORKSPACE_ID_LABEL,
} from '../src/workspace-manifests.ts';
import type {OnWorkspaceFailed} from '../src/workspace-store.ts';
import {RUNTIME} from './fixtures.ts';

type Method = keyof WorkspaceCluster;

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

  private readonly podStates = new Map<string, ClusterPod>();
  private readonly pvcStates = new Map<string, ClusterPvc>();
  private uidCount = 0;

  /** Adds a pod, which runs except for `changes`, whether or not its workspace exists. */
  addPod(manifest: PodManifest, changes: Partial<ClusterPod> = {}): ClusterPod {
    const {name, labels} = manifest.metadata;
    const startVersion = Number(labels[START_VERSION_LABEL]);
    const pod: ClusterPod = {
      ...this.newResource(name, labels),
      startVersion: Number.isNaN(startVersion) ? null : startVersion,
      phase: 'Running',
      podIp: '10.0.0.1',
      reason: null,
      message: null,
      initContainers: manifest.spec.initContainers.map(container =>
        containerStatus(container.name, {terminatedReason: 'Completed', terminatedExitCode: 0}),
      ),
      containers: manifest.spec.containers.map(container => containerStatus(container.name)),
      ...changes,
    };
    this.pods.set(name, manifest);
    this.podStates.set(name, pod);
    return pod;
  }

  /** Adds a volume claim, whether or not its workspace exists. */
  addPvc(manifest: PvcManifest, changes: Partial<ClusterPvc> = {}): ClusterPvc {
    const {name, labels} = manifest.metadata;
    const pvc: ClusterPvc = {...this.newResource(name, labels), ...changes};
    this.pvcs.set(name, manifest);
    this.pvcStates.set(name, pvc);
    return pvc;
  }

  /** Changes the state of a pod that exists. */
  changePod(name: string, changes: Partial<ClusterPod>): void {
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

  async deletePvc(name: string, {uid}: DeleteResourceOptions = {}): Promise<void> {
    this.deletions.push({method: 'deletePvc', name, uid});
    await this.record('deletePvc');
    if (uid === undefined || uid === this.pvcStates.get(name)?.uid) {
      this.pvcs.delete(name);
      this.pvcStates.delete(name);
    }
  }

  async createPod(manifest: PodManifest): Promise<void> {
    await this.record('createPod');
    const {name} = manifest.metadata;
    if (this.pods.has(name)) {
      throw new PodAlreadyExistsError(`Pod ${name} already exists`);
    }
    this.addPod(manifest);
  }

  async deletePod(name: string, {uid}: DeleteResourceOptions = {}): Promise<void> {
    this.deletions.push({method: 'deletePod', name, uid});
    await this.record('deletePod');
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

  async getPod(name: string): Promise<ClusterPod | null> {
    await this.record('getPod');
    return this.podStates.get(name) ?? null;
  }

  async listPods(): Promise<ClusterPod[]> {
    await this.record('listPods');
    return [...this.podStates.values()];
  }

  async listPvcs(): Promise<ClusterPvc[]> {
    await this.record('listPvcs');
    return [...this.pvcStates.values()];
  }

  private newResource(name: string, labels: Record<string, string>): ClusterResource {
    this.uidCount++;
    return {
      uid: `uid-${this.uidCount}`,
      name,
      workspaceId: labels[WORKSPACE_ID_LABEL] ?? '',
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
  onSleepActivity?: () => void;
}

/** Returns a manager of workspaces in a fake cluster, which runs no jobs until it is started. */
export function createTestManager(
  database: Database,
  cluster: WorkspaceCluster,
  {onWorkspaceRevoked, onWorkspaceFailed = () => undefined, onSleepActivity}: ManagerListeners = {},
): WorkspaceManager {
  return new WorkspaceManager({
    database,
    cluster,
    runtime: RUNTIME,
    onWorkspaceRevoked,
    onWorkspaceFailed,
    onSleepActivity,
  });
}
