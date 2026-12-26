import {describe, expect, it} from 'vitest';
import {type Project, type ProjectConfig, ProjectConfigSchema} from './project.ts';
import {formatProjectYaml, parseProjectYaml, renderProjectTemplate} from './project-yaml.ts';

/** The project of INF-61's spec, without the quotes that YAML does not need. */
const WATCH_CLUB_YAML = `name: watch_club
resources:
  requests:
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi
  storage: 25Gi
setupCommand: ./scripts/workspace/setup.sh
devCommand: mise exec -- process-compose up --use-uds
secretName: sofa-project-watch-club
repos:
  - name: watch_club
    url: https://github.com/nat-e/watch_club.git
    defaultBranch: rust
    access: branches
services:
  - name: db
    image: postgres:18.3-trixie
    variables:
      POSTGRES_PASSWORD: postgres
      POSTGRES_INITDB_ARGS: -c max_connections=500
    mounts:
      - path: /var/lib/postgresql/18/docker
        folder: services/db
      - path: /var/run/postgresql
  - name: radarr
    image: lscr.io/linuxserver/radarr:6.2.1
    variables:
      RADARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/radarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
      - path: /run
  - name: sonarr
    image: lscr.io/linuxserver/sonarr:4.0.19
    variables:
      SONARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/sonarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
      - path: /run
  - name: sportarr
    image: sportarr/sportarr:4.1.12.1122
    mounts:
      - path: /config
        folder: services/sportarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
  - name: chaptarr
    image: chaptarr/chaptarr:0.9.1000
    variables:
      CHAPTARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/chaptarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
previews:
  - name: web
    port: 4101
  - name: expo
    port: 4102
`;

const LIFE_YAML = `name: life
resources:
  requests:
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi
  storage: 25Gi
instructions: |
  Personal assistant and accounting workspace.
`;

const TOOLS_YAML = `${LIFE_YAML}readToolsUrl: https://api.metorial.com/connect/magic/read
writeToolsUrl: https://api.metorial.com/connect/magic/write
deskToolsUrl: https://api.metorial.com/connect/magic/desk
`;

/** The resources of the projects above, as YAML on one line. */
const RESOURCES_YAML =
  'resources: {requests: {cpu: 250m, memory: 3Gi}, limits: {memory: 8Gi}, storage: 25Gi}';

/** Returns the config of a valid YAML file. */
function parse(yaml: string): ProjectConfig {
  const result = parseProjectYaml(yaml);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result.config;
}

function parseErrors(yaml: string) {
  const result = parseProjectYaml(yaml);
  return result.ok ? [] : result.errors;
}

describe('round trip', () => {
  it.each([
    ['Watch Club', WATCH_CLUB_YAML],
    ['a life project', LIFE_YAML],
    ['a project with tools', TOOLS_YAML],
  ])('writes %s as it was read', (_name, yaml) => {
    expect(formatProjectYaml(parse(yaml))).toBe(yaml);
  });

  it.each([
    'One line',
    'Two\nlines',
    'Two\nlines\n',
    'Empty lines at the end\n\n\n',
    '\n  Indented\n\n\ttext: "quoted" # not a comment\n',
    'Windows\r\nlines\r\n',
    'true',
    '12',
    `Long ${'text '.repeat(100)}`,
  ])('keeps the text %j', text => {
    const config: ProjectConfig = {
      ...parse(LIFE_YAML),
      name: '123',
      instructions: text,
      maxWorkspaces: 2,
      paused: true,
    };
    const withVariables: ProjectConfig = {
      ...config,
      services: [
        {name: 'a', image: 'a:1', variables: {TEXT: text, BLANK: ' \n', NO: 'no'}, mounts: []},
      ],
    };

    for (const project of [config, withVariables]) {
      const yaml = formatProjectYaml(project);
      expect(parse(yaml)).toEqual(project);
      expect(yaml).toMatch(/[^\n]\n$/);
    }
  });

  it('only quotes the text that a block could not keep', () => {
    const config: ProjectConfig = {
      ...parse(LIFE_YAML),
      instructions: 'Write YAML like this:\n\ntext: |\n\n  Hello\n\nBe brief.\n',
      services: [{name: 'a', image: 'a:1', variables: {BLANK: ' \n', PADDED: 'a\n\n'}, mounts: []}],
    };

    const yaml = formatProjectYaml(config);

    expect(yaml).toBe(`name: life
resources:
  requests:
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi
  storage: 25Gi
instructions: |
  Write YAML like this:

  text: |

    Hello

  Be brief.
services:
  - name: a
    image: a:1
    variables:
      BLANK: "\\ \\n"
      PADDED: "a\\n\\n"
`);
    expect(parse(yaml)).toEqual(config);
  });
});

it('leaves out what only a stored project has', () => {
  const project: Project = {
    ...parse(WATCH_CLUB_YAML),
    id: '0197f3a0-0000-7000-8000-000000000000',
    preparedAt: '2026-12-25T10:00:00.000Z',
    prepareError: 'Failed',
    prepareState: 'running',
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
  };

  expect(formatProjectYaml(project)).toBe(WATCH_CLUB_YAML);
});

describe('parseProjectYaml', () => {
  it('reports where the YAML is invalid', () => {
    expect(parseErrors('name: life\nname: work')).toEqual([
      {path: '', message: 'Map keys must be unique (line 2, column 1)'},
    ]);
  });

  it.each([
    ['name: [life', /line 1/],
    ['name: life\n---\nname: work', /multiple documents/],
    ['name: !custom life', /Unresolved tag/],
    ['name: *missing', /Unresolved alias/],
    ['', /expected object/],
    ['life', /expected object/],
  ])('rejects %j', (yaml, message) => {
    expect(parseErrors(yaml)[0]?.message).toMatch(message);
  });

  it('reports every invalid field', () => {
    const yaml = `name: Life\nservcies: []\nservices: [{name: db, image: postgres}]\n${RESOURCES_YAML}`;

    expect(parseErrors(yaml).map(({path}) => path)).toEqual([
      'name',
      'services.0.image',
      'servcies',
    ]);
  });

  it('does not turn numbers into text', () => {
    const yaml = `name: life\n${RESOURCES_YAML}
services: [{name: db, image: "postgres:18", variables: {PORT: 80}}]`;

    expect(parseErrors(yaml).map(({path}) => path)).toEqual(['services.0.variables.PORT']);
  });

  it('names a project that has no name', () => {
    const named = `name: life\n${RESOURCES_YAML}`;
    expect(parseProjectYaml(RESOURCES_YAML, 'work')).toMatchObject({config: {name: 'work'}});
    expect(parseProjectYaml(named, 'work')).toMatchObject({config: {name: 'life'}});
    expect(parseErrors(RESOURCES_YAML).map(({path}) => path)).toEqual(['name']);
  });

  it('reads CPU without quotes, and leaves out a limit that is missing', () => {
    const yaml = `name: life
resources:
  requests: {cpu: 0.5, memory: 512Mi}
  limits: {cpu: 4, memory: 1Gi}
  storage: 5Gi`;

    const config = parse(yaml);
    expect(config.resources).toEqual({
      requests: {cpu: '0.5', memory: '512Mi'},
      limits: {cpu: '4', memory: '1Gi'},
      storage: '5Gi',
    });
    expect(parse(formatProjectYaml(config))).toEqual(config);
    expect(formatProjectYaml(parse(LIFE_YAML))).not.toContain('null');
  });

  it('reads YAML 1.2, in which "no" is text', () => {
    expect(parse(`name: no\n${RESOURCES_YAML}`).name).toBe('no');
  });
});

describe('renderProjectTemplate', () => {
  it.each([undefined, 'watch_club', '123', 'null'])('is a valid project named %s', name => {
    expect(parse(renderProjectTemplate(name))).toEqual(
      ProjectConfigSchema.parse({
        name: name ?? 'my-project',
        resources: {
          requests: {cpu: '100m', memory: '128Mi'},
          limits: {memory: '1Gi'},
          storage: '5Gi',
        },
      }),
    );
  });

  it('has valid examples', () => {
    const yaml = renderProjectTemplate().replaceAll(
      /^( *)# (?=\s*(?:- )?[a-zA-Z_]+:| {2}Answer)/gm,
      '$1',
    );

    const config = parse(yaml);
    expect(config).toMatchObject({instructions: 'Answer in French.\n', paused: true});
    expect(config.resources.limits).toEqual({cpu: '4', memory: '1Gi'});
    expect(config.repos).toHaveLength(1);
    expect(config.services[0]?.mounts).toHaveLength(2);
    expect(config.previews).toHaveLength(1);
  });
});
