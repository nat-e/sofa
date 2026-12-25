import type {Database} from '../src/database.ts';
import {type ClusterPod, PodAlreadyExistsError, type WorkspaceCluster} from '../src/k8s.ts';
import {WorkspaceManager} from '../src/workspace-manager.ts';
import type {PodManifest, PvcManifest} from '../src/workspace-manifests.ts';
import {RUNTIME} from './fixtures.ts';

type Method = keyof WorkspaceCluster;

/** A cluster in memory, whose methods can be made to fail or wait. */
export class FakeCluster implements WorkspaceCluster {
  readonly pods = new Map<string, PodManifest>();
  readonly pvcs = new Map<string, PvcManifest>();
  /** The status of every pod. */
  podStatus: ClusterPod = {
    phase: 'Running',
    podIp: '10.42.0.17',
    deletionTimestamp: null,
    workspaceRunning: true,
  };
  /** The calls so far, in order. */
  readonly calls: Method[] = [];
  /** Runs before a method does its work, and makes it fail by throwing. */
  before: (method: Method) => Promise<void> | void = () => undefined;

  async createPvc(manifest: PvcManifest): Promise<void> {
    await this.record('createPvc');
    if (!this.pvcs.has(manifest.metadata.name)) {
      this.pvcs.set(manifest.metadata.name, manifest);
    }
  }

  async deletePvc(name: string): Promise<void> {
    await this.record('deletePvc');
    this.pvcs.delete(name);
  }

  async createPod(manifest: PodManifest): Promise<void> {
    await this.record('createPod');
    const {name} = manifest.metadata;
    if (this.pods.has(name)) {
      throw new PodAlreadyExistsError(`Pod ${name} already exists`);
    }
    this.pods.set(name, manifest);
  }

  async deletePod(name: string): Promise<void> {
    await this.record('deletePod');
    this.pods.delete(name);
  }

  async getPod(name: string): Promise<ClusterPod | null> {
    await this.record('getPod');
    return this.pods.has(name) ? this.podStatus : null;
  }

  private async record(method: Method): Promise<void> {
    this.calls.push(method);
    await this.before(method);
  }
}

/** Returns a manager of workspaces in a fake cluster, which runs no jobs until it is started. */
export function createTestManager(database: Database, cluster: WorkspaceCluster): WorkspaceManager {
  return new WorkspaceManager({database, cluster, runtime: RUNTIME});
}
