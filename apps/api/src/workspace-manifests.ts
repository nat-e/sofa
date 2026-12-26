import {type BootConfig, type Project, WORKSPACE_SSH_PORT, type Workspace} from '@sofa/contract';
import {buildPreviewUrls} from './preview-url.ts';

/** The most bytes of a boot config: half of what Linux allows a variable, for the escaping. */
const MAX_BOOT_CONFIG_BYTES = 64 * 1024;

/**
 * The script that creates every folder it is given. The volume's group makes new folders `2775`,
 * which s6-overlay refuses for `/run`, so those outside the workspace's volume become `0755`.
 */
const INIT_SCRIPT = `mkdir -p -- "$@"
find /runtime -mindepth 1 -type d -exec chmod 00755 -- {} +`;

/** The label that marks what Sofa manages. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
/** The label with the ID of the workspace that a pod or volume claim belongs to. */
export const WORKSPACE_ID_LABEL = 'sofa.k-labs.io/workspace-id';
/** The label with the version of the workspace that a pod was created for. */
export const START_VERSION_LABEL = 'sofa.k-labs.io/start-version';

/** The name of the container that prepares a pod's volumes. */
export const INIT_CONTAINER_NAME = 'init-workspace';
/** The name of the container that Pi runs in. */
export const WORKSPACE_CONTAINER_NAME = 'workspace';

const CONTAINER_SECURITY = {
  allowPrivilegeEscalation: false,
  capabilities: {drop: ['ALL']},
};

/** An error thrown when a workspace's repos, commands and texts are too long for its pod. */
export class BootConfigTooLargeError extends Error {
  override readonly name = 'BootConfigTooLargeError';
}

/** The settings that the pods and volumes of all workspaces share. */
export interface WorkspaceRuntime {
  /** The image of the workspace's own container. */
  image: string;
  storageClass: string;
  priorityClass: string;
  /** The volume's size for each size of project. */
  volumeSizes: Record<Project['size'], string>;
  /** The URL at which pods reach the internal listener. */
  internalApiUrl: string;
  /** The dotfiles repo to apply, for chezmoi. */
  chezmoiRepo?: string;
  /** The key the gateway connects to pods with. Without it, pods run no SSH server. */
  gatewaySshPublicKey?: string;
  /** The domain that previews are under. Without it, pods do not know their previews' URLs. */
  previewDomain?: string;
}

interface EnvironmentVariable {
  name: string;
  value: string;
}

interface VolumeMount {
  name: string;
  mountPath: string;
  subPath?: string;
}

interface Container {
  name: string;
  image: string;
  imagePullPolicy?: 'Always';
  command?: string[];
  env?: EnvironmentVariable[];
  envFrom?: Array<{secretRef: {name: string}}>;
  ports?: Array<{name: string; containerPort: number}>;
  volumeMounts: VolumeMount[];
  securityContext: typeof CONTAINER_SECURITY;
}

interface Metadata {
  name: string;
  labels: Record<string, string>;
}

/** One start of a workspace, which has a pod of its own. */
interface WorkspaceStart {
  /** The version of the workspace while it is `starting`. */
  version: number;
  /** The token that the pod authenticates with. */
  token: string;
  /** The token in the URLs of the workspace's previews, the same for all its starts. */
  previewToken: string;
}

/** The volume claim of a workspace, as the Kubernetes API takes it. */
export type PvcManifest = ReturnType<typeof buildPvc>;

/** The pod of a workspace, as the Kubernetes API takes it. */
export type PodManifest = ReturnType<typeof buildPod>;

/** Returns the name of a workspace's pod and volume claim. */
export function resourceName(workspaceId: string): string {
  return `ws-${workspaceId}`;
}

/** Returns the volume claim of a workspace, which holds its repos, home and services' data. */
export function buildPvc(workspace: Workspace, runtime: WorkspaceRuntime) {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: buildMetadata(workspace),
    spec: {
      storageClassName: runtime.storageClass,
      accessModes: ['ReadWriteOnce'],
      resources: {requests: {storage: runtime.volumeSizes[workspace.size]}},
    },
  };
}

/**
 * Returns the pod of a workspace: its own container, and one for each of the project's services.
 *
 * @throws {BootConfigTooLargeError}
 */
export function buildPod(
  workspace: Workspace,
  project: Project,
  {version, token, previewToken}: WorkspaceStart,
  runtime: WorkspaceRuntime,
) {
  const mounts = project.services.flatMap(service =>
    service.mounts.map(({path, folder}, index) => ({service: service.name, path, folder, index})),
  );
  const folders = mounts.map(({service, folder, index}) =>
    folder === null ? `/runtime/${service}/${index}` : `/workspace/${folder}`,
  );

  const initContainer: Container = {
    name: INIT_CONTAINER_NAME,
    image: runtime.image,
    imagePullPolicy: 'Always',
    command: [
      '/bin/sh',
      '-ec',
      INIT_SCRIPT,
      INIT_CONTAINER_NAME,
      '/workspace/home',
      '/workspace/repos',
      ...folders,
    ].map(argument => escapeExpansions(argument)),
    volumeMounts: [
      {name: 'workspace', mountPath: '/workspace'},
      {name: 'runtime', mountPath: '/runtime'},
    ],
    securityContext: CONTAINER_SECURITY,
  };

  const workspaceContainer: Container = {
    name: WORKSPACE_CONTAINER_NAME,
    image: runtime.image,
    // Its tag moves with each update of Pi. A pull only downloads the layers that changed
    imagePullPolicy: 'Always',
    env: buildEnv({
      HOME: '/workspace/home',
      // Git fails without a credential, instead of waiting for someone to type one
      GIT_TERMINAL_PROMPT: '0',
      SOFA_WORKSPACE: '1',
      SOFA_WORKSPACE_ID: workspace.id,
      SOFA_WORKSPACE_NAME: workspace.name,
      SOFA_PROJECT_NAME: project.name,
      SOFA_API_INTERNAL_URL: runtime.internalApiUrl,
      SOFA_WORKSPACE_TOKEN: token,
      SOFA_BOOT_CONFIG: buildBootConfig(workspace, project),
      ...(runtime.chezmoiRepo ? {SOFA_CHEZMOI_REPO: runtime.chezmoiRepo} : {}),
      ...(runtime.gatewaySshPublicKey
        ? {SOFA_GATEWAY_SSH_PUBLIC_KEY: runtime.gatewaySshPublicKey}
        : {}),
      ...(runtime.previewDomain
        ? buildPreviewVariables(project, previewToken, runtime.previewDomain)
        : {}),
    }),
    ports: [{name: 'ssh', containerPort: WORKSPACE_SSH_PORT}],
    ...(project.secretName ? {envFrom: [{secretRef: {name: project.secretName}}]} : {}),
    volumeMounts: [
      {name: 'workspace', mountPath: '/workspace'},
      {name: 'dshm', mountPath: '/dev/shm'},
    ],
    securityContext: CONTAINER_SECURITY,
  };

  const serviceContainers = project.services.map(
    ({name, image, variables}): Container => ({
      name,
      image,
      env: buildEnv(variables),
      volumeMounts: [
        {name: 'dshm', mountPath: '/dev/shm'},
        ...mounts
          .filter(({service}) => service === name)
          .map(({path, folder, index}) =>
            folder === null
              ? {name: 'runtime', mountPath: path, subPath: `${name}/${index}`}
              : {name: 'workspace', mountPath: path, subPath: folder},
          ),
      ],
      securityContext: CONTAINER_SECURITY,
    }),
  );

  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: buildMetadata(workspace, {[START_VERSION_LABEL]: `${version}`}),
    spec: {
      nodeSelector: {nodepool: 'kflix'},
      tolerations: [{key: 'dedicated', operator: 'Equal', value: 'kflix', effect: 'NoSchedule'}],
      priorityClassName: runtime.priorityClass,
      restartPolicy: 'Always',
      // For Pi to store its session, and for databases to shut down
      terminationGracePeriodSeconds: 30,
      // Root in the pod is nobody on the server. Without it, a pod could lift its own disk limit
      hostUsers: false,
      shareProcessNamespace: false,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        fsGroupChangePolicy: 'OnRootMismatch',
        seccompProfile: {type: 'RuntimeDefault'},
      },
      // Shared by all the containers
      resources:
        workspace.size === 'large'
          ? {requests: {cpu: '250m', memory: '256Mi'}, limits: {memory: '8Gi'}}
          : {requests: {cpu: '100m', memory: '128Mi'}, limits: {memory: '1Gi'}},
      initContainers: [initContainer],
      containers: [workspaceContainer, ...serviceContainers],
      volumes: [
        {name: 'workspace', persistentVolumeClaim: {claimName: resourceName(workspace.id)}},
        {name: 'runtime', emptyDir: {medium: 'Memory', sizeLimit: '64Mi'}},
        {name: 'dshm', emptyDir: {medium: 'Memory', sizeLimit: '512Mi'}},
      ],
    },
  };
}

function buildMetadata(
  {id, name, project, size}: Workspace,
  labels: Record<string, string> = {},
): Metadata {
  return {
    name: resourceName(id),
    labels: {
      [MANAGED_BY_LABEL]: 'sofa',
      [WORKSPACE_ID_LABEL]: id,
      'sofa.k-labs.io/workspace-name': name,
      'sofa.k-labs.io/project': project,
      'sofa.k-labs.io/size': size,
      ...labels,
    },
  };
}

/** Returns what the pod sets itself up from, as JSON. */
function buildBootConfig(workspace: Workspace, project: Project): string {
  const branches = new Map(workspace.branches.map(({repo, branch}) => [repo, branch]));
  const config: BootConfig = {
    // A repo added to the project since then has no branch in this workspace
    repos: project.repos.flatMap(({name, url, defaultBranch, access}) => {
      const branch = branches.get(name);
      return branch === undefined ? [] : [{name, url, defaultBranch, branch, access}];
    }),
    setupCommand: project.setupCommand,
    devCommand: project.devCommand,
    instructions: project.instructions,
    prompt: workspace.prompt,
  };

  const json = JSON.stringify(config);
  const size = Buffer.byteLength(json);
  if (size > MAX_BOOT_CONFIG_BYTES) {
    throw new BootConfigTooLargeError(
      `The prompt and the project's instructions, commands and repos are too long: ${size} bytes, more than ${MAX_BOOT_CONFIG_BYTES}`,
    );
  }
  return json;
}

/** Returns the variables that tell a workspace the URLs of its previews. */
function buildPreviewVariables(
  {previews}: Project,
  previewToken: string,
  previewDomain: string,
): Record<string, string> {
  return Object.fromEntries(
    buildPreviewUrls(previews, previewToken, previewDomain).map(({name, url}) => [
      previewEnvName(name),
      url,
    ]),
  );
}

/** Returns the name of the variable with the URL of a preview, such as `SOFA_PREVIEW_URL_WEB`. */
function previewEnvName(previewName: string): string {
  return `SOFA_PREVIEW_URL_${previewName.toUpperCase().replaceAll('-', '_')}`;
}

function buildEnv(variables: Record<string, string>): EnvironmentVariable[] {
  return Object.entries(variables).map(([name, value]) => ({name, value: escapeExpansions(value)}));
}

/**
 * Escapes text for Kubernetes, which replaces `$(NAME)` in variables and commands: a prompt could
 * otherwise contain the workspace's token.
 */
function escapeExpansions(text: string): string {
  return text.replaceAll('$', '$$$$');
}
