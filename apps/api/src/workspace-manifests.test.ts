import {execFileSync} from 'node:child_process';
import {type BootConfig, BootConfigSchema, type Project, type Workspace} from '@sofa/contract';
import {describe, expect, it} from 'vitest';
import {PREVIEW_TOKEN, PROJECT, PUBLIC_KEY, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {BootConfigTooLargeError, buildPod, buildPvc} from './workspace-manifests.ts';

const START = {version: 2, token: 'token', previewToken: PREVIEW_TOKEN};
const LABELS = {
  'app.kubernetes.io/managed-by': 'sofa',
  'sofa.k-labs.io/workspace-id': WORKSPACE.id,
  'sofa.k-labs.io/workspace-name': 'fix-login',
  'sofa.k-labs.io/project': 'watch_club',
  'sofa.k-labs.io/size': 'large',
};
const SECURITY = {allowPrivilegeEscalation: false, capabilities: {drop: ['ALL']}};

/** The words of text that a shell or Kubernetes could expand. */
const TRICKY = 'a "b" \'c\' `d` $(SOFA_WORKSPACE_TOKEN) $HOME $$ ; rm -rf / $';

function build(project: Partial<Project> = {}, workspace: Partial<Workspace> = {}) {
  return buildPod({...WORKSPACE, ...workspace}, {...PROJECT, ...project}, START, RUNTIME).spec;
}

/** Returns the variables of the workspace's container, as Kubernetes would set them. */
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
  it.each([
    ['small', '5Gi'],
    ['large', '25Gi'],
  ] as const)('gives a %s workspace %s', (size, storage) => {
    expect(buildPvc({...WORKSPACE, size}, RUNTIME)).toEqual({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: `ws-${WORKSPACE.id}`,
        labels: {...LABELS, 'sofa.k-labs.io/size': size},
      },
      spec: {
        storageClassName: 'sofa-workspace',
        accessModes: ['ReadWriteOnce'],
        resources: {requests: {storage}},
      },
    });
  });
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

  it('limits the memory of the whole pod by size', () => {
    expect(build().resources).toEqual({
      requests: {cpu: '250m', memory: '256Mi'},
      limits: {memory: '8Gi'},
    });
    expect(build({}, {size: 'small'}).resources).toEqual({
      requests: {cpu: '100m', memory: '128Mi'},
      limits: {memory: '1Gi'},
    });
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
      SOFA_PROJECT_NAME: 'watch_club',
      SOFA_API_INTERNAL_URL: RUNTIME.internalApiUrl,
      SOFA_WORKSPACE_TOKEN: 'token',
      SOFA_BOOT_CONFIG: expect.any(String),
    });
    expect(bootConfig(spec)).toEqual({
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

    const [shell, options, script, ...folders] = (init?.command ?? []).map(word => expand(word));

    expect(init?.volumeMounts).toEqual([
      {name: 'workspace', mountPath: '/workspace'},
      {name: 'runtime', mountPath: '/runtime'},
    ]);
    expect([shell, options]).toEqual(['/bin/sh', '-ec']);
    expect(folders).toEqual([
      'init-workspace',
      '/workspace/home',
      '/workspace/repos',
      '/runtime/a/0',
      `/workspace/${mounts[1]?.folder}`,
    ]);
    // The folders are arguments of the script, and never part of it
    expect(script).toBe(
      'mkdir -p -- "$@"\nfind /runtime -mindepth 1 -type d -exec chmod 00755 -- {} +',
    );
    execFileSync('/bin/sh', ['-n', '-c', script ?? '']);
  });
});
