import {type Project, type Resources, WORKSPACE_SSH_PORT, type Workspace} from '@sofa/contract';

/** The time a prepare can take, from the start of its pod. */
const PREPARE_DEADLINE_SECONDS = 1_800;

/** The folder where a pod sees the prepared copy to clone. */
const PREPARED_PATH = '/prepared';

/** The label that marks what Sofa manages. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
/** The label with the ID of the workspace that a pod or volume claim belongs to. */
export const WORKSPACE_ID_LABEL = 'sofa.k-labs.io/workspace-id';
/** The label with the version of the workspace that a pod was created for. */
export const START_VERSION_LABEL = 'sofa.k-labs.io/start-version';

/** The label with the ID of the prepare that a pod or volume claim belongs to. */
export const PREPARE_RUN_ID_LABEL = 'sofa.k-labs.io/prepare-run-id';

/** The name of the container that fills a workspace's volume. */
export const INIT_CONTAINER_NAME = 'init-workspace';
/** The name of the container that Pi runs in. */
export const WORKSPACE_CONTAINER_NAME = 'workspace';
/** The name of the container that fills the volume of a prepare. */
export const PREPARE_INIT_CONTAINER_NAME = 'init-prepare';
/** The name of the container that prepares a project's copy. No service can have it. */
export const PREPARE_CONTAINER_NAME = 'sofa-prepare';

const CONTAINER_SECURITY = {
  allowPrivilegeEscalation: false,
  capabilities: {drop: ['ALL']},
};

/** The volumes that the container which runs the project's commands sees. */
const MAIN_VOLUME_MOUNTS: VolumeMount[] = [
  {name: 'workspace', mountPath: '/workspace'},
  {name: 'dshm', mountPath: '/dev/shm'},
];

/** The settings that the pods and volumes of all workspaces share. */
export interface WorkspaceRuntime {
  /** The image of the workspace's own container. */
  image: string;
  storageClass: string;
  priorityClass: string;
  /** The URL at which pods reach the internal listener. */
  internalApiUrl: string;
}

interface EnvironmentVariable {
  name: string;
  value: string;
}

interface VolumeMount {
  name: string;
  mountPath: string;
  subPath?: string;
  readOnly?: true;
}

interface Volume {
  name: string;
  persistentVolumeClaim?: {claimName: string; readOnly?: true};
  emptyDir?: {medium: 'Memory'; sizeLimit: string};
}

/** The variables that a container gets from secrets. */
interface SecretEnv {
  envFrom?: Array<{secretRef: {name: string}}>;
}

interface Container extends SecretEnv {
  name: string;
  image: string;
  imagePullPolicy?: 'Always';
  /** The policy of a sidecar, an init container that runs next to the containers and stops last. */
  restartPolicy?: 'Always';
  command?: string[];
  env?: EnvironmentVariable[];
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
  /** The prepare whose copy fills the volume first, or null for an empty one. */
  preparedRunId: string | null;
}

/** One prepare of a project's copy. */
interface PrepareStart {
  /** The ID of the prepare, and of the copy it makes. */
  runId: string;
  /** The token that the pod authenticates with. */
  token: string;
  /** The prepare whose copy to start from, or null to start from nothing. */
  preparedRunId: string | null;
}

/** The volume claim of a workspace or a prepare, as the Kubernetes API takes it. */
export type PvcManifest = ReturnType<typeof buildVolumeClaim>;

/** The pod of a workspace or a prepare, as the Kubernetes API takes it. */
export type PodManifest = ReturnType<typeof assemblePod>;

/** Returns the name of a workspace's pod and volume claim. */
export function resourceName(workspaceId: string): string {
  return `ws-${workspaceId}`;
}

/** Returns the name of a prepare's pod and volume claim. */
export function prepareResourceName(runId: string): string {
  return `prep-${runId}`;
}

/** Returns the volume claim of a workspace, which holds its repos, home and services' data. */
export function buildPvc(
  workspace: Workspace,
  project: Project,
  runtime: WorkspaceRuntime,
): PvcManifest {
  return buildVolumeClaim(buildMetadata(workspace), project.resources, runtime);
}

/** Returns the volume claim that a prepare fills, and that new workspaces then clone. */
export function buildPreparePvc(
  project: Project,
  runId: string,
  runtime: WorkspaceRuntime,
): PvcManifest {
  return buildVolumeClaim(buildPrepareMetadata(project, runId), project.resources, runtime);
}

function buildVolumeClaim(metadata: Metadata, {storage}: Resources, runtime: WorkspaceRuntime) {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata,
    spec: {
      storageClassName: runtime.storageClass,
      accessModes: ['ReadWriteOnce'],
      resources: {requests: {storage}},
    },
  };
}

/**
 * Returns the pod of a workspace: its own container, and one for each of the project's services. Its
 * volume starts as a clone of the prepared copy, if there is one.
 */
export function buildPod(
  workspace: Workspace,
  project: Project,
  {version, token, preparedRunId}: WorkspaceStart,
  runtime: WorkspaceRuntime,
): PodManifest {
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
      SOFA_API_INTERNAL_URL: runtime.internalApiUrl,
      SOFA_WORKSPACE_TOKEN: token,
    }),
    ports: [{name: 'ssh', containerPort: WORKSPACE_SSH_PORT}],
    ...buildSecretEnv(project),
    volumeMounts: MAIN_VOLUME_MOUNTS,
    securityContext: CONTAINER_SECURITY,
  };

  return assemblePod({
    metadata: buildMetadata(workspace, {[START_VERSION_LABEL]: `${version}`}),
    resources: project.resources,
    preparedRunId,
    lifecycle: {
      restartPolicy: 'Always',
      // For Pi to store its session, and for databases to shut down
      terminationGracePeriodSeconds: 30,
    },
    initContainers: [
      buildInitContainer(INIT_CONTAINER_NAME, 'workspace', project, preparedRunId, runtime),
    ],
    containers: [workspaceContainer, ...buildServiceContainers(project)],
    runtime,
  });
}

/**
 * Returns the pod that prepares a project's copy. It runs the project's setup command next to its
 * services, and succeeds once the command has and the services have stopped.
 */
export function buildPreparePod(
  project: Project,
  {runId, token, preparedRunId}: PrepareStart,
  runtime: WorkspaceRuntime,
): PodManifest {
  const prepareContainer: Container = {
    name: PREPARE_CONTAINER_NAME,
    image: runtime.image,
    imagePullPolicy: 'Always',
    command: ['tini', '--', 'node', '/opt/sofa/prepare.js'],
    env: buildEnv({
      HOME: '/workspace/home',
      GIT_TERMINAL_PROMPT: '0',
      SOFA_WORKSPACE: '1',
      SOFA_PREPARE: '1',
      SOFA_API_INTERNAL_URL: runtime.internalApiUrl,
      SOFA_PREPARE_TOKEN: token,
    }),
    ...buildSecretEnv(project),
    volumeMounts: MAIN_VOLUME_MOUNTS,
    securityContext: CONTAINER_SECURITY,
  };

  return assemblePod({
    metadata: buildPrepareMetadata(project, runId),
    resources: project.resources,
    preparedRunId,
    lifecycle: {
      restartPolicy: 'Never',
      activeDeadlineSeconds: PREPARE_DEADLINE_SECONDS,
      // A service that is killed leaves data that is not safe to copy
      terminationGracePeriodSeconds: 120,
    },
    initContainers: [
      buildInitContainer(PREPARE_INIT_CONTAINER_NAME, 'prepare', project, preparedRunId, runtime),
      ...buildServiceSidecars(project),
    ],
    containers: [prepareContainer],
    runtime,
  });
}

interface PodParts {
  /** Its name is also that of the volume claim the pod works in. */
  metadata: Metadata;
  resources: Resources;
  preparedRunId: string | null;
  lifecycle: {
    restartPolicy: 'Always' | 'Never';
    activeDeadlineSeconds?: number;
    terminationGracePeriodSeconds: number;
  };
  initContainers: Container[];
  containers: Container[];
  runtime: WorkspaceRuntime;
}

/** Returns a pod with everything that those of workspaces and prepares share, such as its isolation. */
function assemblePod({
  metadata,
  resources,
  preparedRunId,
  lifecycle,
  initContainers,
  containers,
  runtime,
}: PodParts) {
  const {requests, limits} = resources;
  const volumes: Volume[] = [
    {name: 'workspace', persistentVolumeClaim: {claimName: metadata.name}},
    ...(preparedRunId === null
      ? []
      : [
          {
            name: 'prepared',
            persistentVolumeClaim: {
              claimName: prepareResourceName(preparedRunId),
              readOnly: true as const,
            },
          },
        ]),
    {name: 'runtime', emptyDir: {medium: 'Memory', sizeLimit: '64Mi'}},
    {name: 'dshm', emptyDir: {medium: 'Memory', sizeLimit: '512Mi'}},
  ];

  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata,
    spec: {
      nodeSelector: {nodepool: 'kflix'},
      tolerations: [{key: 'dedicated', operator: 'Equal', value: 'kflix', effect: 'NoSchedule'}],
      priorityClassName: runtime.priorityClass,
      ...lifecycle,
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
      resources: {
        requests: {cpu: requests.cpu, memory: requests.memory},
        limits: {memory: limits.memory, ...(limits.cpu === null ? {} : {cpu: limits.cpu})},
      },
      initContainers,
      containers,
      volumes,
    },
  };
}

/**
 * Returns the container that clones the prepared copy into the volume, if there is one, and creates
 * the folders that the services mount. Only this container sees the copy.
 */
function buildInitContainer(
  name: string,
  mode: 'workspace' | 'prepare',
  project: Project,
  preparedRunId: string | null,
  runtime: WorkspaceRuntime,
): Container {
  const folders = ['/workspace/home', '/workspace/repos'];
  const runtimeFolders: string[] = [];
  for (const service of project.services) {
    for (const [index, {folder}] of service.mounts.entries()) {
      if (folder === null) {
        runtimeFolders.push(`/runtime/${service.name}/${index}`);
      } else {
        folders.push(`/workspace/${folder}`);
      }
    }
  }

  return {
    name,
    image: runtime.image,
    imagePullPolicy: 'Always',
    command: [
      ...['node', '/opt/sofa/init-workspace.js', '--mode', mode],
      ...(preparedRunId === null ? [] : ['--prepared', PREPARED_PATH]),
      ...folders.flatMap(folder => ['--dir', folder]),
      ...runtimeFolders.flatMap(folder => ['--runtime-dir', folder]),
    ].map(argument => escapeExpansions(argument)),
    volumeMounts: [
      {name: 'workspace', mountPath: '/workspace'},
      ...(preparedRunId === null
        ? []
        : [{name: 'prepared', mountPath: PREPARED_PATH, readOnly: true as const}]),
      {name: 'runtime', mountPath: '/runtime'},
    ],
    securityContext: CONTAINER_SECURITY,
  };
}

/** Returns a container for each of a project's services. None gets a token or a secret. */
function buildServiceContainers(project: Project): Container[] {
  return project.services.map(({name, image, variables, mounts}) => ({
    name,
    image,
    env: buildEnv(variables),
    volumeMounts: [
      {name: 'dshm', mountPath: '/dev/shm'},
      ...mounts.map(({path, folder}, index) =>
        folder === null
          ? {name: 'runtime', mountPath: path, subPath: `${name}/${index}`}
          : {name: 'workspace', mountPath: path, subPath: folder},
      ),
    ],
    securityContext: CONTAINER_SECURITY,
  }));
}

/**
 * Returns the containers of a project's services as sidecars, for a pod that ends by itself: they
 * restart whatever the pod's policy is, and Kubernetes stops them once the main container is done.
 */
function buildServiceSidecars(project: Project): Container[] {
  return buildServiceContainers(project).map(service => ({...service, restartPolicy: 'Always'}));
}

function buildMetadata(
  {id, name, project}: Workspace,
  labels: Record<string, string> = {},
): Metadata {
  return {
    name: resourceName(id),
    labels: {
      [MANAGED_BY_LABEL]: 'sofa',
      [WORKSPACE_ID_LABEL]: id,
      'sofa.k-labs.io/workspace-name': name,
      'sofa.k-labs.io/project': project,
      ...labels,
    },
  };
}

function buildPrepareMetadata({name}: Project, runId: string): Metadata {
  return {
    name: prepareResourceName(runId),
    labels: {
      [MANAGED_BY_LABEL]: 'sofa',
      [PREPARE_RUN_ID_LABEL]: runId,
      'sofa.k-labs.io/project': name,
    },
  };
}

/** Returns the variables of the project's secret, for the container that runs its commands. */
function buildSecretEnv({secretName}: Project): SecretEnv {
  return secretName ? {envFrom: [{secretRef: {name: secretName}}]} : {};
}

function buildEnv(variables: Record<string, string>): EnvironmentVariable[] {
  return Object.entries(variables).map(([name, value]) => ({name, value: escapeExpansions(value)}));
}

/**
 * Escapes text for Kubernetes, which replaces `$(NAME)` in variables and commands: a text could
 * otherwise contain the workspace's token.
 */
function escapeExpansions(text: string): string {
  return text.replaceAll('$', '$$$$');
}
