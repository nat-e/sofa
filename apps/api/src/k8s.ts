import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import type {IncomingMessage} from 'node:http';
import {request} from 'node:https';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import {z} from 'zod';
import type {PodManifest, PvcManifest} from './workspace-manifests.ts';

const REQUEST_TIMEOUT_MS = 10_000;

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

interface DeleteOptions {
  timeoutMs?: number;
}

/**
 * The volumes and pods of workspaces in the cluster, by name. Creating a volume that exists and
 * deleting what is missing both succeed. Every method throws an `Error` when Kubernetes does not
 * answer or fails.
 */
export interface WorkspaceCluster {
  /** @throws {ClusterRefusedError} If the volume is not valid or not allowed. */
  createPvc(manifest: PvcManifest): Promise<void>;
  deletePvc(name: string, options?: DeleteOptions): Promise<void>;
  /**
   * @throws {ClusterRefusedError} If the pod is not valid or not allowed.
   * @throws {PodAlreadyExistsError}
   */
  createPod(manifest: PodManifest): Promise<void>;
  /** Asks the pod's containers to stop. The pod exists until they have, for up to 30 seconds. */
  deletePod(name: string, options?: DeleteOptions): Promise<void>;
}

interface KubernetesOptions {
  /** The namespace of the workspaces. */
  namespace: string;
  /** The API server's address, `KUBERNETES_SERVICE_HOST` in a pod. Every request fails without it. */
  host?: string;
  port?: string;
  serviceAccountPath?: string;
}

/** Returns the workspaces' part of the Kubernetes cluster this process runs in. */
export function createKubernetesCluster({
  namespace,
  host,
  port = '443',
  serviceAccountPath = SERVICE_ACCOUNT_PATH,
}: KubernetesOptions): WorkspaceCluster {
  let ca: string | undefined;

  /** Sends a request and returns its status. Throws unless it succeeds or is `expectedStatus`. */
  async function send(
    method: 'POST' | 'DELETE',
    path: string,
    body: unknown,
    expectedStatus: number,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<number> {
    if (!host) {
      throw new Error('Sofa does not run in Kubernetes: KUBERNETES_SERVICE_HOST is missing');
    }
    ca ??= readFileSync(join(serviceAccountPath, 'ca.crt'), 'utf8');
    // Kubernetes replaces the token before it expires
    const token = readFileSync(join(serviceAccountPath, 'token'), 'utf8').trim();

    const payload = JSON.stringify(body);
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
    const {statusCode} = response;
    const answer: unknown = await json(response).catch(() => undefined);

    if ((statusCode >= 200 && statusCode < 300) || statusCode === expectedStatus) {
      return statusCode;
    }
    const message = `Kubernetes refused to ${method} ${path}: ${describeFailure(statusCode, answer)}`;
    throw isPermanent(statusCode) ? new ClusterRefusedError(message) : new Error(message);
  }

  return {
    async createPvc(manifest) {
      await send('POST', 'persistentvolumeclaims', manifest, /* expectedStatus= */ 409);
    },
    async deletePvc(name, {timeoutMs} = {}) {
      const path = `persistentvolumeclaims/${name}`;
      await send('DELETE', path, {}, /* expectedStatus= */ 404, timeoutMs);
    },
    async createPod(manifest) {
      const status = await send('POST', 'pods', manifest, /* expectedStatus= */ 409);
      if (status === 409) {
        throw new PodAlreadyExistsError(`Pod ${manifest.metadata.name} already exists`);
      }
    },
    async deletePod(name, {timeoutMs} = {}) {
      await send('DELETE', `pods/${name}`, {}, /* expectedStatus= */ 404, timeoutMs);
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
