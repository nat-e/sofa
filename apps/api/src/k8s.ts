import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import type {IncomingMessage} from 'node:http';
import {request} from 'node:https';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import {z} from 'zod';
import {
  MANAGED_BY_LABEL,
  type PodManifest,
  PREPARE_RUN_ID_LABEL,
  type PvcManifest,
  prepareResourceName,
  resourceName,
  START_VERSION_LABEL,
  WORKSPACE_ID_LABEL,
} from './workspace-manifests.ts';

const REQUEST_TIMEOUT_MS = 10_000;

/** The most resources Kubernetes returns at once. */
const LIST_PAGE_SIZE = 500;

/** The folder where Kubernetes puts the credentials of a pod's service account. */
const SERVICE_ACCOUNT_PATH = '/var/run/secrets/kubernetes.io/serviceaccount';

/** An error thrown when Kubernetes refuses a request that would fail again. */
export class ClusterRefusedError extends Error {
  override readonly name = 'ClusterRefusedError';
}

/** An error thrown when a pod has the name of another one, which may still be stopping. */
export class PodAlreadyExistsError extends Error {
  override readonly name = 'PodAlreadyExistsError';
}

interface RequestOptions {
  timeoutMs?: number;
}

/** The options of a deletion. */
export interface DeleteResourceOptions extends RequestOptions {
  /** The only resource to delete. One that has replaced it under the same name stays. */
  uid?: string;
}

/** A pod or volume claim, as it is in the cluster. */
export interface ClusterResource {
  /** The ID that Kubernetes gave it, which no other resource ever has. */
  uid: string;
  name: string;
  createdAt: Date;
  /** The time at which Kubernetes was asked to delete it, or null. */
  deletionTimestamp: Date | null;
}

/** The state of a pod, whatever it is for. */
export interface PodStatus {
  phase: PodPhase;
  podIp: string | null;
  /** Kubernetes's word for the failure of the whole pod, such as `Evicted`. */
  reason: string | null;
  message: string | null;
  /** The reason why no server has room for it, or null if it is on one or not yet known to fit none. */
  unschedulableMessage: string | null;
  initContainers: ClusterContainerStatus[];
  containers: ClusterContainerStatus[];
  /** The names of all the volume claims it uses, which must not be deleted before it is gone. */
  pvcClaimNames: string[];
}

/** The volume claim of a workspace, as it is in the cluster. */
export interface ClusterPvc extends ClusterResource {
  workspaceId: string;
}

/** The pod of a workspace, as it is in the cluster. */
export interface ClusterPod extends ClusterResource, PodStatus {
  workspaceId: string;
  /** The version of the workspace it was created for, or null if it does not say. */
  startVersion: number | null;
}

/** The volume claim that a prepare fills or has filled, as it is in the cluster. */
export interface ClusterPreparePvc extends ClusterResource {
  /** The ID of the prepare. */
  runId: string;
}

/** The pod of a prepare, as it is in the cluster. */
export interface ClusterPreparePod extends ClusterResource, PodStatus {
  /** The ID of the prepare. */
  runId: string;
}

/** The state of a container, and how it last stopped if Kubernetes restarted it since. */
export interface ClusterContainerStatus {
  name: string;
  restartCount: number;
  waitingReason: string | null;
  waitingMessage: string | null;
  terminatedReason: string | null;
  terminatedExitCode: number | null;
  lastTerminatedReason: string | null;
  lastTerminatedExitCode: number | null;
}

/** Returns whether Kubernetes ever killed a container because its pod ran out of memory. */
export function ranOutOfMemory(container: ClusterContainerStatus): boolean {
  return [container.terminatedReason, container.lastTerminatedReason].includes('OOMKilled');
}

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

/** Returns whether a container cannot start, which Kubernetes says as its `waitingReason`. */
export function cannotStart({waitingReason}: ClusterContainerStatus): boolean {
  return START_FAILURES.has(waitingReason ?? '');
}

/**
 * The volumes and pods of workspaces and prepares in the cluster. Those of a workspace go by their
 * name, and those of a prepare by its ID, so that neither is taken for the other. Creating a volume that exists and
 * deleting what is missing both succeed. Every method throws an `Error` when Kubernetes does not
 * answer or fails.
 */
export interface WorkspaceCluster {
  /** @throws {ClusterRefusedError} If the volume is not valid or not allowed. */
  createPvc(manifest: PvcManifest): Promise<void>;
  deletePvc(name: string, options?: DeleteResourceOptions): Promise<void>;
  /**
   * @throws {ClusterRefusedError} If the pod is not valid or not allowed.
   * @throws {PodAlreadyExistsError}
   */
  createPod(manifest: PodManifest): Promise<void>;
  /** Asks the pod's containers to stop. The pod exists until they have, for up to 30 seconds. */
  deletePod(name: string, options?: DeleteResourceOptions): Promise<void>;
  /** Returns the pod, or null if there is none. */
  getPod(name: string, options?: RequestOptions): Promise<ClusterPod | null>;
  /** Returns the pods of all workspaces, and nothing else that is in the namespace. */
  listPods(): Promise<ClusterPod[]>;
  /** Returns the volume claims of all workspaces, and nothing else that is in the namespace. */
  listPvcs(): Promise<ClusterPvc[]>;

  /** Returns the pod of a prepare, or null if there is none. */
  getPreparePod(runId: string, options?: RequestOptions): Promise<ClusterPreparePod | null>;
  /** Asks the containers of a prepare's pod to stop. It exists until they have, for up to 2 minutes. */
  deletePreparePod(runId: string, options?: DeleteResourceOptions): Promise<void>;
  /** Deletes the volume claim of a prepare, whose copy is then lost. */
  deletePreparePvc(runId: string, options?: DeleteResourceOptions): Promise<void>;
  /** Returns the pods of all prepares, and nothing else that is in the namespace. */
  listPreparePods(): Promise<ClusterPreparePod[]>;
  /** Returns the volume claims of all prepares, and nothing else that is in the namespace. */
  listPreparePvcs(): Promise<ClusterPreparePvc[]>;
}

interface KubernetesOptions {
  /** The namespace of the workspaces. */
  namespace: string;
  /** The API server's address, `KUBERNETES_SERVICE_HOST` in a pod. Every request fails without it. */
  host?: string;
  port?: string;
  serviceAccountPath?: string;
}

interface SendOptions extends RequestOptions {
  /** The value to send as JSON. */
  body?: unknown;
  /** The statuses that are not failures, besides the successful ones. */
  expectedStatuses?: number[];
}

/** Returns the workspaces' part of the Kubernetes cluster this process runs in. */
export function createKubernetesCluster({
  namespace,
  host,
  port = '443',
  serviceAccountPath = SERVICE_ACCOUNT_PATH,
}: KubernetesOptions): WorkspaceCluster {
  let ca: string | undefined;

  /**
   * Sends a request, and returns the answer and its status. Throws unless it succeeds or has one of
   * the `expectedStatuses`.
   */
  async function send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    {body, expectedStatuses = [], timeoutMs = REQUEST_TIMEOUT_MS}: SendOptions = {},
  ): Promise<{status: number; answer: unknown}> {
    if (!host) {
      throw new Error('Sofa does not run in Kubernetes: KUBERNETES_SERVICE_HOST is missing');
    }
    ca ??= readFileSync(join(serviceAccountPath, 'ca.crt'), 'utf8');
    // Kubernetes replaces the token before it expires
    const token = readFileSync(join(serviceAccountPath, 'token'), 'utf8').trim();

    const payload = body === undefined ? '' : JSON.stringify(body);
    const url = `https://${host.includes(':') ? `[${host}]` : host}:${port}/api/v1/namespaces/${namespace}/${path}`;
    const outgoing = request(url, {
      method,
      ca,
      headers: {
        'authorization': `Bearer ${token}`,
        'content-type': 'application/json',
        // Node would send the body of a DELETE without its length
        'content-length': Buffer.byteLength(payload),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A timeout can fail the request again after `once` stops listening, which would crash Node
    outgoing.on('error', () => undefined);
    outgoing.end(payload);
    const [response]: IncomingMessage[] = await once(outgoing, 'response');
    if (!response?.statusCode) {
      throw new Error('Kubernetes answered without a status');
    }
    const {statusCode: status} = response;
    const answer: unknown = await json(response).catch(() => undefined);

    if ((status >= 200 && status < 300) || expectedStatuses.includes(status)) {
      return {status, answer};
    }
    const message = `Kubernetes refused to ${method} ${path}: ${describeFailure(status, answer)}`;
    throw isPermanent(status) ? new ClusterRefusedError(message) : new Error(message);
  }

  /** Deletes a resource, unless it is gone or `uid` is that of an older one. */
  async function deleteResource(
    path: string,
    {timeoutMs, uid}: DeleteResourceOptions = {},
  ): Promise<void> {
    await send('DELETE', path, {
      body: uid === undefined ? {} : {preconditions: {uid}},
      // Kubernetes answers 409 when the resource has another `uid`
      expectedStatuses: uid === undefined ? [404] : [404, 409],
      timeoutMs,
    });
  }

  /** Returns a pod, or null if there is none. */
  async function getPod<Pod>(
    name: string,
    schema: z.ZodType<Pod>,
    {timeoutMs}: RequestOptions = {},
  ): Promise<Pod | null> {
    const {status, answer} = await send('GET', `pods/${name}`, {
      expectedStatuses: [404],
      timeoutMs,
    });
    return status === 404 ? null : schema.parse(answer);
  }

  /** Returns all the resources of a collection that have a label, and the name `nameOf` expects. */
  async function listResources<Resource extends ClusterResource>(
    collection: 'pods' | 'persistentvolumeclaims',
    label: string,
    itemSchema: z.ZodType<Resource>,
    nameOf: (resource: Resource) => string,
  ): Promise<Resource[]> {
    const pageSchema = z.object({
      metadata: z.object({continue: z.string().optional()}),
      items: z.array(itemSchema),
    });
    const query = new URLSearchParams({
      labelSelector: `${MANAGED_BY_LABEL}=sofa,${label}`,
      limit: `${LIST_PAGE_SIZE}`,
    });

    const resources: Resource[] = [];
    let next: string | undefined;
    do {
      const {answer} = await send('GET', `${collection}?${query}`);
      // Throws on an answer that is cut off: what it lacks would seem to be gone
      const page = pageSchema.parse(answer);
      resources.push(...page.items);
      next = page.metadata.continue;
      query.set('continue', next ?? '');
    } while (next);
    return resources.filter(resource => resource.name === nameOf(resource));
  }

  return {
    async createPvc(manifest) {
      await send('POST', 'persistentvolumeclaims', {body: manifest, expectedStatuses: [409]});
    },
    async deletePvc(name, options) {
      await deleteResource(`persistentvolumeclaims/${name}`, options);
    },
    async createPod(manifest) {
      const {status} = await send('POST', 'pods', {body: manifest, expectedStatuses: [409]});
      if (status === 409) {
        throw new PodAlreadyExistsError(`Pod ${manifest.metadata.name} already exists`);
      }
    },
    async deletePod(name, options) {
      await deleteResource(`pods/${name}`, options);
    },
    getPod(name, options) {
      return getPod(name, PodSchema, options);
    },
    listPods() {
      return listResources('pods', WORKSPACE_ID_LABEL, PodSchema, ({workspaceId}) =>
        resourceName(workspaceId),
      );
    },
    listPvcs() {
      return listResources(
        'persistentvolumeclaims',
        WORKSPACE_ID_LABEL,
        PvcSchema,
        ({workspaceId}) => resourceName(workspaceId),
      );
    },

    getPreparePod(runId, options) {
      return getPod(prepareResourceName(runId), PreparePodSchema, options);
    },
    async deletePreparePod(runId, options) {
      await deleteResource(`pods/${prepareResourceName(runId)}`, options);
    },
    async deletePreparePvc(runId, options) {
      await deleteResource(`persistentvolumeclaims/${prepareResourceName(runId)}`, options);
    },
    listPreparePods() {
      return listResources('pods', PREPARE_RUN_ID_LABEL, PreparePodSchema, ({runId}) =>
        prepareResourceName(runId),
      );
    },
    listPreparePvcs() {
      return listResources(
        'persistentvolumeclaims',
        PREPARE_RUN_ID_LABEL,
        PreparePvcSchema,
        ({runId}) => prepareResourceName(runId),
      );
    },
  };
}

/** Returns whether the same request would fail again: not after a timeout, conflict or overload. */
function isPermanent(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 408, 409, 429].includes(status);
}

const StatusSchema = z.object({message: z.string()});

function describeFailure(status: number, answer: unknown): string {
  const {data} = StatusSchema.safeParse(answer);
  // A 400 can quote the request, which has the workspace's token
  return data && status !== 400 ? data.message : `HTTP ${status}`;
}

const TimestampSchema = z.iso.datetime().transform(timestamp => new Date(timestamp));

const MetadataSchema = z.object({
  uid: z.string(),
  name: z.string(),
  labels: z.record(z.string(), z.string()).default({}),
  creationTimestamp: TimestampSchema,
  deletionTimestamp: TimestampSchema.optional(),
});

function toClusterResource(metadata: z.infer<typeof MetadataSchema>): ClusterResource {
  return {
    uid: metadata.uid,
    name: metadata.name,
    createdAt: metadata.creationTimestamp,
    deletionTimestamp: metadata.deletionTimestamp ?? null,
  };
}

const PvcSchema = z.object({metadata: MetadataSchema}).transform(
  ({metadata}): ClusterPvc => ({
    ...toClusterResource(metadata),
    workspaceId: metadata.labels[WORKSPACE_ID_LABEL] ?? '',
  }),
);

const PreparePvcSchema = z.object({metadata: MetadataSchema}).transform(
  ({metadata}): ClusterPreparePvc => ({
    ...toClusterResource(metadata),
    runId: metadata.labels[PREPARE_RUN_ID_LABEL] ?? '',
  }),
);

const ContainerStateSchema = z.object({
  waiting: z.object({reason: z.string().optional(), message: z.string().optional()}).optional(),
  terminated: z.object({reason: z.string().optional(), exitCode: z.number()}).optional(),
});

const ContainerStatusSchema = z
  .object({
    name: z.string(),
    restartCount: z.number(),
    state: ContainerStateSchema.default({}),
    lastState: ContainerStateSchema.default({}),
  })
  .transform(
    ({name, restartCount, state, lastState}): ClusterContainerStatus => ({
      name,
      restartCount,
      waitingReason: state.waiting?.reason ?? null,
      waitingMessage: state.waiting?.message ?? null,
      terminatedReason: state.terminated?.reason ?? null,
      terminatedExitCode: state.terminated?.exitCode ?? null,
      lastTerminatedReason: lastState.terminated?.reason ?? null,
      lastTerminatedExitCode: lastState.terminated?.exitCode ?? null,
    }),
  );

const PodPhaseSchema = z.enum(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown']);
type PodPhase = z.infer<typeof PodPhaseSchema>;

const VolumeSchema = z.object({
  persistentVolumeClaim: z.object({claimName: z.string()}).optional(),
});

const PodConditionSchema = z.object({
  type: z.string(),
  status: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
});

const RawPodSchema = z.object({
  metadata: MetadataSchema,
  // Required, as a volume claim that seems unused could be deleted
  spec: z.object({volumes: z.array(VolumeSchema).default([])}),
  status: z.object({
    phase: PodPhaseSchema,
    podIP: z.string().optional(),
    reason: z.string().optional(),
    message: z.string().optional(),
    conditions: z.array(PodConditionSchema).default([]),
    initContainerStatuses: z.array(ContainerStatusSchema).default([]),
    containerStatuses: z.array(ContainerStatusSchema).default([]),
  }),
});

function toPodStatus({spec, status}: z.infer<typeof RawPodSchema>): PodStatus {
  return {
    phase: status.phase,
    podIp: status.podIP ?? null,
    reason: status.reason ?? null,
    message: status.message ?? null,
    unschedulableMessage: findUnschedulableMessage(status),
    initContainers: status.initContainerStatuses,
    containers: status.containerStatuses,
    pvcClaimNames: spec.volumes.flatMap(({persistentVolumeClaim}) =>
      persistentVolumeClaim ? [persistentVolumeClaim.claimName] : [],
    ),
  };
}

/** Returns the scheduler's reason why a pod fits on no server, or null if it does not say so. */
function findUnschedulableMessage({
  phase,
  conditions,
}: z.infer<typeof RawPodSchema>['status']): string | null {
  const refusal = conditions.find(
    ({type, status, reason}) =>
      type === 'PodScheduled' && status === 'False' && reason === 'Unschedulable',
  );
  return phase === 'Pending' && refusal ? (refusal.message ?? 'Unschedulable') : null;
}

const PodSchema = RawPodSchema.transform((pod): ClusterPod => {
  const {labels} = pod.metadata;
  const startVersion = labels[START_VERSION_LABEL] ?? '';
  return {
    ...toClusterResource(pod.metadata),
    ...toPodStatus(pod),
    workspaceId: labels[WORKSPACE_ID_LABEL] ?? '',
    startVersion: /^\d+$/.test(startVersion) ? Number(startVersion) : null,
  };
});

const PreparePodSchema = RawPodSchema.transform(
  (pod): ClusterPreparePod => ({
    ...toClusterResource(pod.metadata),
    ...toPodStatus(pod),
    runId: pod.metadata.labels[PREPARE_RUN_ID_LABEL] ?? '',
  }),
);
