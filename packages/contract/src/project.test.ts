import {describe, expect, it} from 'vitest';
import {
  isAllowedPreviewPort,
  type Project,
  ProjectConfigSchema,
  ProjectSchema,
  parseProjectConfig,
} from './project.ts';
import type {Resources} from './resources.ts';

const DIGEST = `sha256:${'0123456789abcdef'.repeat(4)}`;

const RESOURCES: Resources = {
  requests: {cpu: '250m', memory: '3Gi'},
  limits: {cpu: null, memory: '8Gi'},
  storage: '25Gi',
};

/** Returns the paths of the invalid fields of a project with these fields. */
function invalidPaths(fields: Record<string, unknown>): string[] {
  const result = parseProjectConfig({name: 'life', resources: RESOURCES, ...fields});
  return result.ok ? [] : result.errors.map(({path}) => path);
}

function repo(fields: Record<string, unknown> = {}) {
  return {name: 'app', url: 'https://github.com/nat-e/app.git', ...fields};
}

function service(fields: Record<string, unknown> = {}) {
  return {name: 'db', image: 'postgres:18.3', ...fields};
}

it('fills in the defaults of a project with only a name and resources', () => {
  expect(ProjectConfigSchema.parse({name: 'life', resources: RESOURCES})).toEqual({
    name: 'life',
    resources: RESOURCES,
    setupCommand: null,
    devCommand: null,
    instructions: null,
    secretName: null,
    readToolsUrl: null,
    writeToolsUrl: null,
    deskToolsUrl: null,
    maxWorkspaces: null,
    paused: false,
    repos: [],
    services: [],
    previews: [],
  });
});

it('fills in the defaults of repos and services', () => {
  const config = ProjectConfigSchema.parse({
    name: 'app',
    resources: RESOURCES,
    repos: [repo()],
    services: [service()],
  });

  expect(config.repos).toEqual([{...repo(), defaultBranch: 'main', access: 'write'}]);
  expect(config.services).toEqual([{...service(), variables: {}, mounts: []}]);
});

describe('project fields', () => {
  it.each([
    {name: 'watch_club'},
    {name: 'watch-club'},
    {name: '1'},
    {name: 'a'.repeat(63)},
    {setupCommand: null},
    {secretName: 'sofa-project-life'},
    {secretName: 'a.b-c.d'},
    {
      readToolsUrl: 'https://metorial.example/read?key=1',
      writeToolsUrl: 'https://metorial.example',
      deskToolsUrl: 'https://metorial.example/desk',
    },
    {maxWorkspaces: 1},
    {paused: true},
  ])('accepts %j', fields => {
    expect(invalidPaths(fields)).toEqual([]);
  });

  it.each([
    [
      'name',
      ['', 'Life', '-life', 'life-', '_life', 'li fe', 'life\n', '../life', 'a'.repeat(64), 1],
    ],
    ['size', ['small', 'large']],
    ['resources', [undefined, null, '8Gi']],
    ['setupCommand', ['', ' \n', 'a\0b', 1]],
    ['devCommand', ['', '\t']],
    ['instructions', ['', '\n']],
    [
      'secretName',
      ['', 'Secret', 'a_b', '-a', 'a-', 'a..b', '.a', 'a.', 'a'.repeat(64), 'a.'.repeat(127)],
    ],
    [
      'readToolsUrl',
      ['', 'example.com', 'http://example.com', 'https://', 'https://user:pass@example.com'],
    ],
    ['writeToolsUrl', ['https://user@example.com', 'https://:pass@example.com', ' https://a.com']],
    ['deskToolsUrl', ['http://example.com', 'https://user@example.com', '']],
    ['maxWorkspaces', [0, -1, 1.5, 2 ** 31, '1']],
    ['paused', ['yes', null]],
  ])('rejects invalid values of %s', (field, values) => {
    for (const value of values) {
      expect(invalidPaths({[field]: value}), JSON.stringify(value)).toContain(field);
    }
  });

  it('reports each unknown field, at any depth', () => {
    const fields = {
      setup_command: 'make',
      servcies: [],
      repos: [repo({branch: 'main'})],
      services: [service({mounts: [{path: '/data', folder: 'data', readOnly: true}]})],
      previews: [{name: 'web', port: 5173, id: 1}],
    };

    expect(invalidPaths(fields).toSorted()).toEqual([
      'previews.0.id',
      'repos.0.branch',
      'servcies',
      'services.0.mounts.0.readOnly',
      'setup_command',
    ]);
  });
});

describe('repos', () => {
  it.each([
    {name: 'watch_club.rs'},
    {name: 'A-1'},
    {url: 'https://git.example:8443/group/app'},
    {defaultBranch: 'release/1.x'},
    {defaultBranch: 'user@feature-é'},
    {defaultBranch: 'a.lock.b'},
    {access: 'read'},
    {access: 'write'},
  ])('accepts %j', fields => {
    expect(invalidPaths({repos: [repo(fields)]})).toEqual([]);
  });

  it.each([
    ['name', ['', '.', '..', '.git', 'a/b', '../a', 'a\\b', 'a b', 'a\n', 'a'.repeat(64)]],
    [
      'url',
      [
        'http://github.com/nat-e/app',
        'git@github.com:nat-e/app.git',
        'ssh://git@github.com/nat-e/app',
        'https://user:pass@github.com/nat-e/app',
        'https://token@github.com/nat-e/app',
        'https://github.com',
        'https://github.com/',
        'https://github.com//',
        'https://github.com/?a=b',
        'https://github.com/nat-e/app#main',
        'https://github.com/nat-e/app#',
        'https://github.com/nat-e/a pp',
        'https://github.com\\nat-e',
        'https://github.com/nat-e/app\n',
        'https:github.com/nat-e/app',
      ],
    ],
    [
      'defaultBranch',
      [
        '',
        'a b',
        'a\tb',
        'a\x7f',
        ...['~', '^', ':', '?', '*', '[', '\\'].map(character => `a${character}b`),
        '-a',
        '/a',
        'a/',
        'a.',
        'a//b',
        'a..b',
        'a@{b',
        '@',
        '.a',
        'a/.b',
        'a.lock',
        'a.lock/b',
        'a'.repeat(256),
      ],
    ],
    ['access', ['branches', 'direct', '']],
  ])('rejects invalid values of %s', (field, values) => {
    for (const value of values) {
      expect(invalidPaths({repos: [repo({[field]: value})]}), JSON.stringify(value)).toContain(
        `repos.0.${field}`,
      );
    }
  });
});

describe('services', () => {
  it.each([
    'postgres:18.3-trixie',
    'lscr.io/linuxserver/radarr:6.2.1',
    'registry:5000/img:1',
    'localhost/img:1',
    'localhost:5000/a/b:1',
    'ghcr.io/nat-e/sofa-api:sha-1234567',
    `postgres@${DIGEST}`,
    `registry:5000/img:1.2@${DIGEST}`,
    'postgres:latest-18',
    `postgres:${'a'.repeat(128)}`,
  ])('accepts the image %s', image => {
    expect(invalidPaths({services: [service({image})]})).toEqual([]);
  });

  it.each([
    '',
    'postgres',
    'nat-e/postgres',
    'registry:5000/img',
    'postgres:latest',
    'postgres:LATEST',
    `postgres:latest@${DIGEST}`,
    `postgres@${DIGEST.toUpperCase()}`,
    `postgres@sha256:${'A'.repeat(64)}`,
    `postgres@sha256:${'a'.repeat(63)}`,
    `postgres@sha256:${'a'.repeat(65)}`,
    'postgres@sha512:abc',
    'postgres:',
    'postgres:-1',
    'postgres:1:2',
    `postgres:${'a'.repeat(129)}`,
    'Postgres:18',
    'nat-e//postgres:18',
    '/postgres:18',
    'https://ghcr.io/postgres:18',
    'registry:port/img:1',
    '-registry.io/img:1',
    ' postgres:18',
    'postgres:18\n',
    'post gres:18',
  ])('rejects the image %j', image => {
    expect(invalidPaths({services: [service({image})]})).toEqual(['services.0.image']);
  });

  it('checks a long image quickly', () => {
    const startedAt = performance.now();

    expect(invalidPaths({services: [service({image: 'a'.repeat(100_000)})]})).toHaveLength(1);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it.each(['db', '1', 'sofa', 'init', 'my-workspace', 'a'.repeat(63)])(
    'accepts the name %s',
    name => {
      expect(invalidPaths({services: [service({name})]})).toEqual([]);
    },
  );

  it.each(['', 'DB', 'a_b', 'a.b', '-a', 'a-', 'a'.repeat(64), 'workspace', 'sofa-x', 'init-x'])(
    'rejects the name "%s"',
    name => {
      expect(invalidPaths({services: [service({name})]})).toContain('services.0.name');
    },
  );

  it('rejects invalid variables', () => {
    const variables = {OK_1: '', '1A': 'a', 'A-B': 'a', NUMBER: 1, BOOLEAN: true, NULL: null};

    expect(invalidPaths({services: [service({variables})]}).toSorted()).toEqual([
      'services.0.variables.1A',
      'services.0.variables.A-B',
      'services.0.variables.BOOLEAN',
      'services.0.variables.NULL',
      'services.0.variables.NUMBER',
    ]);
  });

  it('says which names variables can have', () => {
    const services = [service({variables: {'A-B': ''}})];

    expect(parseProjectConfig({name: 'life', resources: RESOURCES, services})).toMatchObject({
      errors: [{message: expect.stringMatching(/^A variable name/)}],
    });
  });

  it.each([
    {path: '/config', folder: 'services/radarr'},
    {path: '/var/lib/postgresql/18/docker', folder: 'db'},
    {path: '/process/..data', folder: '.cache/...'},
    {path: '/devices', folder: 'repos/watch_club/tmp/my catalog'},
    {path: '/run', folder: null},
    {path: '/run'},
  ])('accepts the mount %j', mount => {
    expect(invalidPaths({services: [service({mounts: [mount]})]})).toEqual([]);
  });

  it('has no folder in the workspace when it is left out', () => {
    const services = [service({mounts: [{path: '/run'}]})];

    expect(parseProjectConfig({name: 'life', resources: RESOURCES, services})).toMatchObject({
      config: {services: [{mounts: [{path: '/run', folder: null}]}]},
    });
  });

  it.each([
    [
      'path',
      [
        '',
        '/',
        'config',
        './config',
        '/config/',
        '//config',
        '/a//b',
        '/a/../b',
        '/..',
        '/a/./b',
        '/a\\b',
        '/a\nb',
        '/a\0',
        '/a\x7f',
        '/proc',
        '/proc/1',
        '/sys',
        '/sys/fs',
        '/dev',
        '/dev/shm',
      ],
    ],
    [
      'folder',
      [
        '',
        '/',
        '/etc',
        '.',
        '..',
        '../a',
        'a/..',
        'a/../b',
        './a',
        'a/',
        'a//b',
        'a\\..\\b',
        'a\n',
      ],
    ],
  ])('rejects invalid values of a mount %s', (field, values) => {
    for (const value of values) {
      const mounts = [{path: '/data', folder: 'data', [field]: value}];
      expect(invalidPaths({services: [service({mounts})]}), JSON.stringify(value)).toEqual([
        `services.0.mounts.0.${field}`,
      ]);
    }
  });
});

describe('isAllowedPreviewPort', () => {
  it.each([1024, 2221, 2223, 65_535])('accepts %i', port => {
    expect(isAllowedPreviewPort(port)).toBe(true);
  });

  it.each([-1, 0, 80, 1023, 2222, 65_536, 5173.5, Number.NaN])('rejects %d', port => {
    expect(isAllowedPreviewPort(port)).toBe(false);
  });
});

describe('previews', () => {
  it.each([
    {name: 'web', port: 1024},
    {name: 'web', port: 2221},
    {name: 'web', port: 2223},
    {name: 'a', port: 65_535},
    {name: `a${'1'.repeat(29)}`, port: 5173},
  ])('accepts %j', preview => {
    expect(invalidPaths({previews: [preview]})).toEqual([]);
  });

  it.each([
    ['name', ['', '1a', 'Web', 'a_b', 'a-', '-a', 'a'.repeat(31)]],
    ['port', [0, -1, 80, 1023, 2222, 65_536, 80.5, '80', null]],
  ])('rejects invalid values of %s', (field, values) => {
    for (const value of values) {
      const preview = {name: 'web', port: 5173, [field]: value};
      expect(invalidPaths({previews: [preview]}), JSON.stringify(value)).toContain(
        `previews.0.${field}`,
      );
    }
  });
});

it('reports the path of every duplicate', () => {
  const mount = {path: '/data', folder: 'data'};
  const fields = {
    repos: [repo(), repo({name: 'other'}), repo()],
    services: [service(), service({mounts: [mount, {...mount, folder: 'other'}]})],
    previews: [
      {name: 'web', port: 8080},
      {name: 'web', port: 8081},
      {name: 'api', port: 8080},
    ],
  };

  expect(invalidPaths(fields).toSorted()).toEqual([
    'previews.1.name',
    'previews.2.port',
    'repos.2.name',
    'services.1.mounts.1.path',
    'services.1.name',
  ]);
});

/** A stored project. */
const PROJECT: Project = {
  ...ProjectConfigSchema.parse({name: 'life', resources: RESOURCES, repos: [repo()]}),
  id: '0197f3a0-0000-7000-8000-000000000000',
  preparedAt: null,
  prepareError: null,
  prepareState: 'idle',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

it('drops unknown fields from responses, so older CLIs accept newer ones', () => {
  expect(ProjectSchema.parse({...PROJECT, addedLater: true})).toEqual(PROJECT);
});

it('reads a project of an API without desk tools', () => {
  expect(ProjectSchema.parse({...PROJECT, deskToolsUrl: undefined})).toEqual(PROJECT);
});
