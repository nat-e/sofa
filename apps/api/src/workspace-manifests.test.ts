import {
  type BootConfig,
  BootConfigSchema,
  PrepareConfigSchema,
  type Project,
  type Resources,
  type Workspace,
} from '@sofa/contract';
import {describe, expect, it} from 'vitest';
import {PREVIEW_TOKEN, PROJECT, PUBLIC_KEY, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {
  BootConfigTooLargeError,
  buildPod,
  buildPreparePod,
  buildPreparePvc,
  buildPvc,
  TriageToolsNotConfiguredError,
} from './workspace-manifests.ts';

const START = {version: 2, token: 'token', previewToken: PREVIEW_TOKEN, preparedRunId: null};
const RUN_ID = '0197f3a0-0000-7000-8000-000000000003';
const PREVIOUS_RUN_ID = '0197f3a0-0000-7000-8000-000000000004';
const LABELS = {
  'app.kubernetes.io/managed-by': 'sofa',
  'sofa.k-labs.io/workspace-id': WORKSPACE.id,
  'sofa.k-labs.io/workspace-name': 'fix-login',
  'sofa.k-labs.io/kind': 'task',
  'sofa.k-labs.io/project': 'watch_club',
};
const SECURITY = {allowPrivilegeEscalation: false, capabilities: {drop: ['ALL']}};

/** The words of text that a shell or Kubernetes could expand. */
const TRICKY = 'a "b" \'c\' `d` $(SOFA_WORKSPACE_TOKEN) $HOME $$ ; rm -rf / $';

function build(project: Partial<Project> = {}, workspace: Partial<Workspace> = {}) {
  return buildPod({...WORKSPACE, ...workspace}, {...PROJECT, ...project}, START, RUNTIME).spec;
}

/** Returns the pod of a prepare that starts from a previous copy, unless `preparedRunId` is null. */
function buildPrepare(
  project: Partial<Project> = {},
  preparedRunId: string | null = PREVIOUS_RUN_ID,
) {
  const start = {runId: RUN_ID, token: 'prepare-token', preparedRunId};
  return buildPreparePod({...PROJECT, ...project}, start, RUNTIME);
}

/** Returns the variables of the pod's main container, as Kubernetes would set them. */
function workspaceEnv(spec: ReturnType<typeof build>): Record<string, string> {
  const env = spec.containers[0]?.env ?? [];
  return Object.fromEntries(env.map(({name, value}) => [name, expand(value)]));
}

function bootConfig(spec: ReturnType<typeof build>): BootConfig {
  return BootConfigSchema.parse(JSON.parse(workspaceEnv(spec).SOFA_BOOT_CONFIG ?? ''));
}

/** Expands text like Kubernetes: `$$` is a dollar, and `$(NAME)` a variable. */
function expand(text: string): string {
  return text.replaceAll(/\$(?:\$|\((\w+)\))/g, (_match, name?: string) =>
    name === undefined ? '$' : `<${name}>`,
  );
}

describe('buildPvc', () => {
  it("has the storage of the workspace's project", () => {
    expect(buildPvc(WORKSPACE, PROJECT, RUNTIME)).toEqual({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: `ws-${WORKSPACE.id}`,
        labels: LABELS,
      },
      spec: {
        storageClassName: 'sofa-workspace',
        accessModes: ['ReadWriteOnce'],
        resources: {requests: {storage: '25Gi'}},
      },
    });
  });
});

describe('the resources of the whole pod', () => {
  const resources: Resources = {
    requests: {cpu: '0.5', memory: '3Gi'},
    limits: {cpu: null, memory: '8Gi'},
    storage: '25Gi',
  };
  const builders: Array<[string, (project: Partial<Project>) => ReturnType<typeof build>]> = [
    ['a workspace', project => build(project)],
    ['a job', project => build(project, {kind: 'job'})],
    ['a prepare', project => buildPrepare(project).spec],
  ];

  it.each(builders)(
    'are those of the project of %s, without a limit of CPU by default',
    (_name, buildSpec) => {
      const limited = {...resources, limits: {cpu: '4', memory: '8Gi'}};

      // `toStrictEqual`, as Kubernetes must get no field for a limit that is missing
      expect(buildSpec({resources}).resources).toStrictEqual({
        requests: {cpu: '0.5', memory: '3Gi'},
        limits: {memory: '8Gi'},
      });
      expect(buildSpec({resources: limited}).resources).toStrictEqual({
        requests: {cpu: '0.5', memory: '3Gi'},
        limits: {cpu: '4', memory: '8Gi'},
      });
    },
  );
});

describe('buildPod', () => {
  it('isolates the pod', () => {
    const {metadata, spec} = buildPod(WORKSPACE, PROJECT, START, RUNTIME);

    expect(metadata).toEqual({
      name: `ws-${WORKSPACE.id}`,
      labels: {...LABELS, 'sofa.k-labs.io/start-version': '2'},
    });
    expect(spec).toMatchObject({
      nodeSelector: {nodepool: 'kflix'},
      tolerations: [{key: 'dedicated', operator: 'Equal', value: 'kflix', effect: 'NoSchedule'}],
      priorityClassName: 'sofa-workspace',
      restartPolicy: 'Always',
      terminationGracePeriodSeconds: 30,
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
    });
    for (const {securityContext} of [...spec.initContainers, ...spec.containers]) {
      expect(securityContext).toEqual(SECURITY);
    }
  });

  it('runs the services next to the workspace, with their mounts', () => {
    const {containers, volumes} = build();

    expect(containers.map(({name}) => name)).toEqual(['workspace', 'db', 'radarr']);
    expect(containers[1]).toEqual({
      name: 'db',
      image: 'postgres:18.3-trixie',
      env: [{name: 'POSTGRES_PASSWORD', value: 'postgres'}],
      volumeMounts: [
        {name: 'dshm', mountPath: '/dev/shm'},
        {name: 'workspace', mountPath: '/var/lib/postgresql/18/docker', subPath: 'services/db'},
        {name: 'runtime', mountPath: '/var/run/postgresql', subPath: 'db/1'},
      ],
      securityContext: SECURITY,
    });
    expect(containers[2]?.volumeMounts).toEqual([
      {name: 'dshm', mountPath: '/dev/shm'},
      {name: 'workspace', mountPath: '/media', subPath: 'repos/watch_club/tmp/catalog'},
      {name: 'runtime', mountPath: '/run', subPath: 'radarr/1'},
    ]);
    expect(volumes).toEqual([
      {name: 'workspace', persistentVolumeClaim: {claimName: `ws-${WORKSPACE.id}`}},
      {name: 'runtime', emptyDir: {medium: 'Memory', sizeLimit: '64Mi'}},
      {name: 'dshm', emptyDir: {medium: 'Memory', sizeLimit: '512Mi'}},
    ]);
  });

  it('always asks for the latest image of the workspace, and never of the services', () => {
    const {initContainers, containers} = build();

    expect(
      [...initContainers, ...containers].map(({name, imagePullPolicy}) => [name, imagePullPolicy]),
    ).toEqual([
      ['init-workspace', 'Always'],
      ['workspace', 'Always'],
      ['db', undefined],
      ['radarr', undefined],
    ]);
  });

  it('gives the token and the secret to the workspace only', () => {
    const [workspace, ...services] = build().containers;

    expect(workspace?.envFrom).toEqual([{secretRef: {name: 'sofa-project-watch-club'}}]);
    expect(JSON.stringify(workspace)).toContain('SOFA_WORKSPACE_TOKEN');
    for (const service of services) {
      expect(service.envFrom).toBeUndefined();
      expect(JSON.stringify(service)).not.toContain('SOFA_WORKSPACE_TOKEN');
    }
    expect(build({secretName: null}).containers[0]).not.toHaveProperty('envFrom');
  });

  it('describes the workspace to its own container', () => {
    const spec = build();

    expect(workspaceEnv(spec)).toEqual({
      HOME: '/workspace/home',
      GIT_TERMINAL_PROMPT: '0',
      SOFA_WORKSPACE: '1',
      SOFA_WORKSPACE_ID: WORKSPACE.id,
      SOFA_WORKSPACE_NAME: 'fix-login',
      SOFA_WORKSPACE_KIND: 'task',
      SOFA_PROJECT_NAME: 'watch_club',
      SOFA_API_INTERNAL_URL: RUNTIME.internalApiUrl,
      SOFA_WORKSPACE_TOKEN: 'token',
      SOFA_BOOT_CONFIG: expect.any(String),
    });
    expect(bootConfig(spec)).toEqual({
      kind: 'task',
      repos: [
        {
          name: 'watch_club',
          url: 'https://github.com/nat-e/watch_club.git',
          defaultBranch: 'rust',
          branch: 'sofa/fix-login',
          access: 'branches',
        },
        {
          name: 'docs',
          url: 'https://github.com/nat-e/docs.git',
          defaultBranch: 'main',
          branch: 'main',
          access: 'read',
        },
      ],
      setupCommand: './setup.sh',
      devCommand: 'pnpm dev',
      instructions: 'Be brief.\n',
      prompt: 'Fix the login',
    });
  });

  it('passes the dotfiles repo when there is one', () => {
    const runtime = {...RUNTIME, chezmoiRepo: 'https://github.com/nat-e/dotfiles.git'};
    const {spec} = buildPod(WORKSPACE, PROJECT, START, runtime);

    expect(workspaceEnv(spec).SOFA_CHEZMOI_REPO).toBe('https://github.com/nat-e/dotfiles.git');
  });

  it('opens the port of SSH, and passes the key of the gateway when there is one', () => {
    const runtime = {...RUNTIME, gatewaySshPublicKey: PUBLIC_KEY};
    const {spec} = buildPod(WORKSPACE, PROJECT, START, runtime);
    const [workspace, ...services] = spec.containers;

    expect(workspace?.ports).toEqual([{name: 'ssh', containerPort: 2222}]);
    expect(workspaceEnv(spec).SOFA_GATEWAY_SSH_PUBLIC_KEY).toBe(PUBLIC_KEY);
    for (const service of services) {
      expect(service).not.toHaveProperty('ports');
    }
  });

  it('gives the URLs of the previews to the workspace only, when there is a domain', () => {
    const previews = [
      {name: 'web', port: 5173},
      {name: 'admin-api', port: 8080},
    ];
    const project = {...PROJECT, previews};
    const runtime = {...RUNTIME, previewDomain: 'preview.example'};
    const {spec} = buildPod(WORKSPACE, project, START, runtime);

    expect(workspaceEnv(spec)).toMatchObject({
      SOFA_PREVIEW_URL_WEB: `https://web-${PREVIEW_TOKEN}.preview.example`,
      SOFA_PREVIEW_URL_ADMIN_API: `https://admin-api-${PREVIEW_TOKEN}.preview.example`,
    });
    expect(JSON.stringify([spec.initContainers, spec.containers.slice(1)])).not.toContain(
      PREVIEW_TOKEN,
    );
    expect(JSON.stringify(build({previews}))).not.toContain('SOFA_PREVIEW_URL');
  });

  it('has the tools of Metorial only if there are any for its kind, and never their URL', () => {
    const readToolsUrl = 'https://metorial.example/connect/magic/read';
    const writeToolsUrl = 'https://metorial.example/connect/magic/write';
    const deskToolsUrl = 'https://metorial.example/connect/magic/desk';
    const isEnabled = (
      project: Partial<Project>,
      kind: Workspace['kind'] = 'task',
      outpostEnabled = true,
    ) => {
      const runtime = {...RUNTIME, outpostEnabled};
      const {spec} = buildPod({...WORKSPACE, kind}, {...PROJECT, ...project}, START, runtime);
      expect(JSON.stringify(spec)).not.toContain('metorial');
      return workspaceEnv(spec).SOFA_MCP_ENABLED === '1';
    };

    expect(isEnabled({readToolsUrl})).toBe(true);
    expect(isEnabled({writeToolsUrl})).toBe(true);
    expect(isEnabled({readToolsUrl}, 'triage')).toBe(true);
    expect(isEnabled({deskToolsUrl}, 'desk')).toBe(true);
    expect(isEnabled({deskToolsUrl}, 'task')).toBe(false);
    expect(isEnabled({})).toBe(false);
    expect(isEnabled({writeToolsUrl}, 'task', /* outpostEnabled= */ false)).toBe(false);
  });

  it('keeps texts as they are, whatever Kubernetes could expand in them', () => {
    const services = [{name: 'a', image: 'a:1', variables: {TEXT: TRICKY}, mounts: []}];
    const spec = build({services, instructions: TRICKY}, {prompt: TRICKY});

    expect(bootConfig(spec)).toMatchObject({instructions: TRICKY, prompt: TRICKY});
    expect(expand(spec.containers[1]?.env?.[0]?.value ?? '')).toBe(TRICKY);
  });

  it('needs neither repos nor services', () => {
    const spec = build({repos: [], services: []}, {branches: [], prompt: null});

    expect(spec.containers).toHaveLength(1);
    expect(bootConfig(spec)).toMatchObject({repos: [], prompt: null});
  });

  it('refuses more than 64 KiB of repos, commands and texts', () => {
    // 3 bytes each
    const prompt = '€'.repeat(20_000);

    expect(bootConfig(build({}, {prompt})).prompt).toBe(prompt);
    expect(() => {
      build({instructions: 'a'.repeat(10_000)}, {prompt});
    }).toThrow(BootConfigTooLargeError);
  });

  it('creates the folders of the volume and of the mounts first', () => {
    const mounts = [
      {path: '/run', folder: null},
      {path: '/data', folder: `services/${TRICKY.replaceAll('/', '')}`},
    ];
    const spec = build({services: [{name: 'a', image: 'a:1', variables: {}, mounts}]});
    const [init] = spec.initContainers;

    expect(init?.volumeMounts).toEqual([
      {name: 'workspace', mountPath: '/workspace'},
      {name: 'runtime', mountPath: '/runtime'},
    ]);
    expect(init?.command?.map(word => expand(word))).toEqual([
      ...['node', '/opt/sofa/init-workspace.js', '--mode', 'workspace'],
      ...['--dir', '/workspace/home'],
      ...['--dir', '/workspace/repos'],
      ...['--dir', `/workspace/${mounts[1]?.folder}`],
      ...['--runtime-dir', '/runtime/a/0'],
    ]);
  });

  it('shows the prepared copy to the init container only, and never to write to it', () => {
    const start = {...START, preparedRunId: RUN_ID};
    const {spec} = buildPod(WORKSPACE, PROJECT, start, RUNTIME);
    const [init] = spec.initContainers;

    expect(spec.volumes).toContainEqual({
      name: 'prepared',
      persistentVolumeClaim: {claimName: `prep-${RUN_ID}`, readOnly: true},
    });
    expect(init?.command?.slice(0, 6)).toEqual([
      ...['node', '/opt/sofa/init-workspace.js', '--mode', 'workspace'],
      ...['--prepared', '/prepared'],
    ]);
    expect(init?.volumeMounts).toContainEqual({
      name: 'prepared',
      mountPath: '/prepared',
      readOnly: true,
    });
    for (const {volumeMounts} of spec.containers) {
      expect(volumeMounts.map(({name}) => name)).not.toContain('prepared');
    }
  });
});

const READ_TOOLS = {readToolsUrl: 'https://metorial.example/connect/magic/read'};

describe.each(['job', 'triage'] as const)('a %s', kind => {
  const project = {...PROJECT, ...READ_TOOLS};
  const runtime = {...RUNTIME, outpostEnabled: true, gatewaySshPublicKey: PUBLIC_KEY};
  const {spec} = buildPod({...WORKSPACE, kind}, project, START, runtime);

  it('runs once, for a limited time', () => {
    expect(spec).toMatchObject({
      restartPolicy: 'Never',
      activeDeadlineSeconds: 7_200,
      terminationGracePeriodSeconds: 30,
    });
    expect(bootConfig(spec)).toMatchObject({kind, prompt: 'Fix the login'});

    const short = {...runtime, jobTimeoutMs: 1_500};
    expect(buildPod({...WORKSPACE, kind}, project, START, short).spec).toMatchObject({
      activeDeadlineSeconds: 2,
    });
  });

  it('accepts no connection', () => {
    expect(spec.containers[0]).not.toHaveProperty('ports');
    expect(workspaceEnv(spec)).not.toHaveProperty('SOFA_GATEWAY_SSH_PUBLIC_KEY');
    expect(JSON.stringify(spec)).not.toContain('2222');
  });
});

it('runs the services of a job as sidecars, which restart and do not keep the pod from ending', () => {
  const spec = build({}, {kind: 'job'});
  const {containers, initContainers} = build();
  const [workspace, ...services] = containers;

  expect(spec.containers.map(({name}) => name)).toEqual([workspace?.name]);
  expect(spec.initContainers).toEqual([
    ...initContainers,
    ...services.map(service => ({...service, restartPolicy: 'Always'})),
  ]);
});

describe('a triage', () => {
  const triage: Workspace = {...WORKSPACE, kind: 'triage'};
  const project: Project = {
    ...PROJECT,
    ...READ_TOOLS,
    repos: PROJECT.repos.map(repo => ({...repo, access: 'direct'})),
    previews: [{name: 'web', port: 5173}],
  };
  const runtime = {...RUNTIME, outpostEnabled: true, previewDomain: 'preview.example'};
  const {spec} = buildPod(triage, project, {...START, preparedRunId: RUN_ID}, runtime);

  it('has the tools that read, but neither secrets, services, previews nor the prepared copy', () => {
    const [workspace, ...others] = spec.containers;

    expect(others).toEqual([]);
    expect(workspace).not.toHaveProperty('envFrom');
    expect(workspaceEnv(spec)).toMatchObject({
      SOFA_MCP_ENABLED: '1',
      SOFA_WORKSPACE_KIND: 'triage',
      SOFA_PROJECT_NAME: 'watch_club',
    });
    expect(spec.initContainers.map(({name, command}) => [name, command])).toEqual([
      [
        'init-workspace',
        [
          ...['node', '/opt/sofa/init-workspace.js', '--mode', 'workspace'],
          ...['--dir', '/workspace/home', '--dir', '/workspace/repos'],
        ],
      ],
    ]);
    expect(spec.volumes.map(({name}) => name)).not.toContain('prepared');
    for (const text of ['SOFA_PREVIEW_URL', 'sofa-project-watch-club', 'postgres']) {
      expect(JSON.stringify(spec)).not.toContain(text);
    }
  });

  it('runs no command of the project, and can only read its repos', () => {
    expect(bootConfig(spec)).toMatchObject({
      kind: 'triage',
      setupCommand: null,
      devCommand: null,
      instructions: 'Be brief.\n',
      repos: [{access: 'read'}, {access: 'read'}],
    });
  });

  it('has the resources of its project', () => {
    expect(spec.resources.limits.memory).toBe('8Gi');
    expect(buildPvc(triage, project, runtime).spec.resources.requests.storage).toBe('25Gi');
  });

  it('is refused without the tools that read, as it could not propose anything', () => {
    const writeToolsUrl = 'https://metorial.example/connect/magic/write';
    const withoutTools = {...project, readToolsUrl: null, writeToolsUrl};

    expect(() => buildPod(triage, withoutTools, START, runtime)).toThrow(
      TriageToolsNotConfiguredError,
    );
    expect(() => buildPod(triage, project, START, {...runtime, outpostEnabled: false})).toThrow(
      TriageToolsNotConfiguredError,
    );
  });
});

it.each(['task', 'desk'] as const)('a %s runs until something stops it', kind => {
  const spec = build({}, {kind});

  expect(spec.restartPolicy).toBe('Always');
  expect(spec).not.toHaveProperty('activeDeadlineSeconds');
  expect(bootConfig(spec).kind).toBe(kind);
});

describe('a desk', () => {
  const desk: Workspace = {...WORKSPACE, kind: 'desk'};
  const runtime = {...RUNTIME, previewDomain: 'preview.example'};
  const small: Resources = {
    requests: {cpu: '1', memory: '512Mi'},
    limits: {cpu: '2', memory: '1024Mi'},
    storage: '5Gi',
  };
  const project: Project = {...PROJECT, previews: [{name: 'web', port: 5173}]};

  it('is small, whatever its project needs', () => {
    const {metadata, spec} = buildPod(desk, project, START, runtime);
    const pvc = buildPvc(desk, project, runtime);

    expect(spec.resources).toStrictEqual({
      requests: {cpu: '100m', memory: '128Mi'},
      limits: {memory: '1Gi'},
    });
    expect(pvc.spec.resources.requests.storage).toBe('5Gi');
    expect(metadata.labels['sofa.k-labs.io/kind']).toBe('desk');
    expect(pvc.metadata.labels['sofa.k-labs.io/kind']).toBe('desk');
  });

  it('runs only Pi, on an empty volume', () => {
    const {spec} = buildPod(desk, project, {...START, preparedRunId: RUN_ID}, runtime);

    expect(spec.containers.map(({name}) => name)).toEqual(['workspace']);
    expect(spec.initContainers.map(({command}) => command)).toEqual([
      [
        ...['node', '/opt/sofa/init-workspace.js', '--mode', 'workspace'],
        ...['--dir', '/workspace/home', '--dir', '/workspace/repos'],
      ],
    ]);
    expect(spec.volumes.map(({name}) => name)).not.toContain('prepared');
    expect(JSON.stringify(spec)).not.toContain('SOFA_PREVIEW_URL');
    expect(workspaceEnv(spec).SOFA_WORKSPACE_KIND).toBe('desk');
    expect(bootConfig(spec)).toMatchObject({kind: 'desk', devCommand: null});
  });

  it("keeps the project's secret, SSH and instructions", () => {
    const withSsh = {...runtime, gatewaySshPublicKey: PUBLIC_KEY};
    const {spec} = buildPod(desk, project, START, withSsh);

    expect(spec.containers[0]).toMatchObject({
      envFrom: [{secretRef: {name: 'sofa-project-watch-club'}}],
      ports: [{name: 'ssh', containerPort: 2222}],
    });
    expect(workspaceEnv(spec).SOFA_GATEWAY_SSH_PUBLIC_KEY).toBe(PUBLIC_KEY);
    expect(bootConfig(spec).instructions).toBe(PROJECT.instructions);
  });

  it.each<[string, Resources, string | null]>([
    ['fits in it', small, './setup.sh'],
    ['needs more memory', {...small, limits: {cpu: null, memory: '2Gi'}}, null],
    ['needs more disk', {...small, storage: '6Gi'}, null],
  ])('runs the setup command only if the project %s', (_name, resources, setupCommand) => {
    const {spec} = buildPod(desk, {...project, resources}, START, runtime);

    expect(bootConfig(spec).setupCommand).toBe(setupCommand);
  });
});

describe('a prepare', () => {
  const labels = {
    'app.kubernetes.io/managed-by': 'sofa',
    'sofa.k-labs.io/prepare-run-id': RUN_ID,
    'sofa.k-labs.io/project': 'watch_club',
  };

  it('gets a volume like those of the workspaces that clone it', () => {
    const pvc = buildPreparePvc(PROJECT, RUN_ID, RUNTIME);

    expect(pvc.metadata).toEqual({name: `prep-${RUN_ID}`, labels});
    expect(pvc.spec).toEqual(buildPvc(WORKSPACE, PROJECT, RUNTIME).spec);
  });

  it('runs once, isolated like a workspace, with the time to stop its services', () => {
    const {metadata, spec} = buildPrepare();
    const workspaceSpec = build();

    expect(metadata).toEqual({name: `prep-${RUN_ID}`, labels});
    expect(spec).toMatchObject({
      restartPolicy: 'Never',
      activeDeadlineSeconds: 1_800,
      terminationGracePeriodSeconds: 120,
    });
    for (const field of [
      'nodeSelector',
      'tolerations',
      'priorityClassName',
      'hostUsers',
      'shareProcessNamespace',
      'automountServiceAccountToken',
      'enableServiceLinks',
      'securityContext',
      'resources',
    ] as const) {
      expect(spec[field], field).toEqual(workspaceSpec[field]);
    }
    for (const {securityContext} of [...spec.initContainers, ...spec.containers]) {
      expect(securityContext).toEqual(SECURITY);
    }
  });

  it('runs the services as sidecars, which start before the setup and stop after it', () => {
    const {spec} = buildPrepare();
    const [init, ...sidecars] = spec.initContainers;

    expect(init).toMatchObject({name: 'init-prepare', imagePullPolicy: 'Always'});
    expect(init).not.toHaveProperty('restartPolicy');
    expect(sidecars).toEqual(
      build()
        .containers.slice(1)
        .map(service => ({...service, restartPolicy: 'Always'})),
    );
    expect(sidecars.map(({name}) => name)).toEqual(['db', 'radarr']);
    expect(spec.containers.map(({name}) => name)).toEqual(['sofa-prepare']);
  });

  it('prepares the default branches of the repos, in their order', () => {
    const {spec} = buildPrepare({setupCommand: TRICKY});
    const [main] = spec.containers;

    expect(main).toMatchObject({
      image: RUNTIME.image,
      imagePullPolicy: 'Always',
      command: ['tini', '--', 'node', '/opt/sofa/prepare.js'],
      volumeMounts: [
        {name: 'workspace', mountPath: '/workspace'},
        {name: 'dshm', mountPath: '/dev/shm'},
      ],
    });
    const env = workspaceEnv(spec);
    expect(env).toEqual({
      HOME: '/workspace/home',
      GIT_TERMINAL_PROMPT: '0',
      SOFA_WORKSPACE: '1',
      SOFA_PREPARE: '1',
      SOFA_API_INTERNAL_URL: RUNTIME.internalApiUrl,
      SOFA_PREPARE_TOKEN: 'prepare-token',
      SOFA_PREPARE_CONFIG: expect.any(String),
    });
    expect(PrepareConfigSchema.strict().parse(JSON.parse(env.SOFA_PREPARE_CONFIG ?? ''))).toEqual({
      repos: [
        {
          name: 'watch_club',
          url: 'https://github.com/nat-e/watch_club.git',
          defaultBranch: 'rust',
        },
        {name: 'docs', url: 'https://github.com/nat-e/docs.git', defaultBranch: 'main'},
      ],
      setupCommand: TRICKY,
    });
  });

  it('gives the token and the secret to the setup only', () => {
    const {spec} = buildPrepare();

    expect(spec.containers[0]?.envFrom).toEqual([{secretRef: {name: 'sofa-project-watch-club'}}]);
    for (const container of spec.initContainers) {
      expect(container.envFrom).toBeUndefined();
      expect(JSON.stringify(container)).not.toContain('prepare-token');
    }
    expect(buildPrepare({secretName: null}).spec.containers[0]).not.toHaveProperty('envFrom');
  });

  it('starts from the previous copy, or from nothing', () => {
    const {spec} = buildPrepare();
    const fresh = buildPrepare({}, null).spec;

    expect(spec.volumes).toEqual([
      {name: 'workspace', persistentVolumeClaim: {claimName: `prep-${RUN_ID}`}},
      {
        name: 'prepared',
        persistentVolumeClaim: {claimName: `prep-${PREVIOUS_RUN_ID}`, readOnly: true},
      },
      {name: 'runtime', emptyDir: {medium: 'Memory', sizeLimit: '64Mi'}},
      {name: 'dshm', emptyDir: {medium: 'Memory', sizeLimit: '512Mi'}},
    ]);
    expect(spec.initContainers[0]?.command).toEqual([
      ...['node', '/opt/sofa/init-workspace.js', '--mode', 'prepare'],
      ...['--prepared', '/prepared'],
      ...['--dir', '/workspace/home'],
      ...['--dir', '/workspace/repos'],
      ...['--dir', '/workspace/services/db'],
      ...['--dir', '/workspace/repos/watch_club/tmp/catalog'],
      ...['--runtime-dir', '/runtime/db/1'],
      ...['--runtime-dir', '/runtime/radarr/1'],
    ]);
    expect(fresh.volumes.map(({name}) => name)).toEqual(['workspace', 'runtime', 'dshm']);
    expect(fresh.initContainers[0]?.command).not.toContain('--prepared');
    expect(JSON.stringify(fresh)).not.toContain(PREVIOUS_RUN_ID);
  });

  it('refuses more than 64 KiB of repos and commands', () => {
    expect(() => {
      buildPrepare({setupCommand: 'a'.repeat(65_536)});
    }).toThrow(BootConfigTooLargeError);
  });
});
